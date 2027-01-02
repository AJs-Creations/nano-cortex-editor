// Nano Cortex Editor — pro UI layer.
// Sits on top of core.js (generated from the upstream editor). Core owns the
// BLE protocol and the `state` object; this file owns everything you see.
// Core calls render(), renderPresetSelect(), renderCaptureIR(),
// renderCaptureIRExtraParams(), log(), setStatus(), setCaptureVolumeUI();
// all of those are (re)defined here on window.

(() => {
  'use strict';

  // ------------------------------------------------------------------ helpers
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'style') n.style.cssText = v;
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'text') n.textContent = v;
      else if (v === true) n.setAttribute(k, '');
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return n;
  };
  const svgNS = 'http://www.w3.org/2000/svg';
  const graphic9LastPress = new WeakMap();
  const sv = (tag, attrs = {}) => {
    const n = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  // The platform: the shell's process.platform (src/editor-preload.js) when there is one, else the browser's.
  // Key handlers always follow the real platform (modKey: ⌘ on macOS, Ctrl elsewhere). Shortcut labels follow
  // `isMac`, which a test can override with ?platform=mac|win|linux to check the other platforms' labels.
  const realMac = window.nanoShell && window.nanoShell.platform ? window.nanoShell.platform === 'darwin'
    : /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const platformParam = (/[?&]platform=(mac|darwin|win|win32|linux)\b/.exec(location.search) || [])[1];
  const isMac = platformParam ? /^(mac|darwin)$/.test(platformParam) : realMac;
  const modKey = (e) => (realMac ? e.metaKey : e.ctrlKey);
  // Shortcut labels are written the Mac way (⌘S, ⇧⌘S, ⌥⌘I) and shown as Ctrl+S, Ctrl+Shift+S, Ctrl+Alt+I on
  // Windows and Linux. Works on a single shortcut or on any text containing them ("Save (⌘S)").
  const keyLabel = (text) => isMac ? String(text) : String(text).replace(/[\u2325\u21e7\u2318]+(.)/gu, (_m, k) => {
    const mods = _m.slice(0, -k.length);
    return [mods.includes('\u2318') && 'Ctrl', mods.includes('\u2325') && 'Alt', mods.includes('\u21e7') && 'Shift'].filter(Boolean).join('+') + '+' + k;
  });
  window.__keyLabel = keyLabel;   // for the UX test
  const typingTarget = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  // The firmware the effect tables (upstream's, in core.js) were verified against on hardware. A pedal reporting a
  // newer one gets a one-time notice; see "After a firmware update" in CLAUDE.md before raising it.
  const COMPAT = Object.freeze({ testedFirmware: '2.3.0' });

  // ------------------------------------------------------------------ capture kinds
  // A library capture's `type` (protobuf field 6; Cloud metadata `deviceType`) and `instrument` (field 10;
  // `instrumentType`) shown as small icons in the library picker. Our own line drawings (16×16, 1.5 px stroke,
  // currentColor); the native app reuses these strings verbatim. `default` / `instrument_not_set` mean
  // "unknown" and get no icon; words missing from the table get none either but stay in the row's tooltip.
  const KIND_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">';
  const KIND_ICONS = {
    ampHead: KIND_SVG + '<rect x="1.5" y="5.5" width="13" height="7" rx="1"/><path d="M6 5.5V3.5h4v2M4.5 8h0M8 8h0M11.5 8h0"/></svg>',
    combo: KIND_SVG + '<rect x="1.5" y="1.5" width="13" height="13" rx="1"/><path d="M1.5 5.5h13M4.5 3.5h0M7 3.5h0"/><circle cx="8" cy="10" r="2.5"/></svg>',
    pedal: KIND_SVG + '<rect x="4" y="1.5" width="8" height="13" rx="1.5"/><path d="M8 4.5h0"/><circle cx="8" cy="10.5" r="1.75"/></svg>',
    rack: KIND_SVG + '<rect x="1.5" y="5.5" width="13" height="5" rx=".5"/><path d="M3.5 5.5v5M12.5 5.5v5M6.5 8h0M9.5 8h0"/></svg>',
    powerAmp: KIND_SVG + '<rect x="1.5" y="3.5" width="13" height="9" rx="1"/><circle cx="10.5" cy="8" r="2"/><path d="M5.5 5.5 4 8h2.5L5 10.5"/></svg>',
    fullRig: KIND_SVG + '<rect x="3.5" y="1.5" width="9" height="4" rx=".5"/><path d="M6 3.5h0M8 3.5h0M10 3.5h0"/><rect x="2.5" y="7.5" width="11" height="7" rx=".5"/><circle cx="8" cy="11" r="2"/></svg>',
    cab: KIND_SVG + '<rect x="2.5" y="2.5" width="11" height="11" rx="1"/><circle cx="8" cy="8" r="3"/></svg>',
    guitar: KIND_SVG + '<path d="M9.5 6.5 14 2"/><path d="M8.2 5.3c-.9-.4-2 0-2.4 1-.2.5-.8.6-1.4.6-1.6 0-2.9 1.3-2.9 2.9 0 2.4 1.9 4.1 4.1 4.1 1.6 0 2.9-1.3 2.9-2.9 0-.6.1-1.2.6-1.4 1-.4 1.4-1.5 1-2.4z"/><path d="M5 11h0"/></svg>',
    bass: KIND_SVG + '<path d="M9.5 6.5 14.5 1.5"/><path d="M8.2 5.3c-.9-.4-2 0-2.4 1-.2.5-.8.6-1.4.6-1.6 0-2.9 1.3-2.9 2.9 0 2.4 1.9 4.1 4.1 4.1 1.6 0 2.9-1.3 2.9-2.9 0-.6.1-1.2.6-1.4 1-.4 1.4-1.5 1-2.4z"/><path d="M5 11h0M12 2.5l1.5 1.5"/></svg>',
  };
  const CAPTURE_KINDS = {
    type: {
      amp_head: { icon: KIND_ICONS.ampHead, label: 'Amp head' },
      amp: { icon: KIND_ICONS.ampHead, label: 'Amp head' },
      combo: { icon: KIND_ICONS.combo, label: 'Combo' },
      amp_combo: { icon: KIND_ICONS.combo, label: 'Combo' },   // the word a real pedal reports for combos
      pedal: { icon: KIND_ICONS.pedal, label: 'Pedal' },
      preamp: { icon: KIND_ICONS.rack, label: 'Preamp' },
      rack: { icon: KIND_ICONS.rack, label: 'Rack' },
      power_amp: { icon: KIND_ICONS.powerAmp, label: 'Power amp' },
      full_rig: { icon: KIND_ICONS.fullRig, label: 'Full rig' },
      rig: { icon: KIND_ICONS.fullRig, label: 'Full rig' },
      cab: { icon: KIND_ICONS.cab, label: 'Cab' },
      default: null,
    },
    instrument: {
      guitar: { icon: KIND_ICONS.guitar, label: 'Guitar' },
      bass: { icon: KIND_ICONS.bass, label: 'Bass' },
      instrument_not_set: null,
    },
  };
  window.__CAPTURE_KINDS = CAPTURE_KINDS;
  const unknownKinds = new Set();
  // One icon node for a type/instrument word, or null (unknown, or deliberately iconless).
  function kindIcon(table, word) {
    if (!word) return null;
    const key = String(word).toLowerCase();
    if (!(key in CAPTURE_KINDS[table])) {
      if (!unknownKinds.has(key)) { unknownKinds.add(key); console.debug('[library] unknown capture kind', word); }
      return null;
    }
    const k = CAPTURE_KINDS[table][key];
    if (!k) return null;
    const n = el('span', { class: 'kind', title: k.label, 'aria-label': k.label, role: 'img', dataset: { kind: table, word: key } });
    n.innerHTML = k.icon;
    return n;
  }
  // The library picker row's subtitle: [type icon] [instrument icon] Author.
  const captureSub = (it) => {
    const kids = [kindIcon('type', it.type), kindIcon('instrument', it.instrument), it.author ? el('span', { class: 'author', text: it.author }) : null].filter(Boolean);
    return kids.length ? kids : null;
  };

  // ------------------------------------------------------------------ UI state
  const ui = {
    selected: 'capture',
    demo: false,
    clearOverridesOnRead: true,   // the next state dump replaces local edits of expression targets
    expressionLocalOverrides: new Map(),
    pendingBypassTargets: new Map(),
    bypassWriteChain: Promise.resolve(),
    bypassWriteGeneration: 0,
    stagePointerClicks: new Map(),
    bypassPointerClicks: new Map(),
    stageContextNativePending: false,
    connText: 'Not connected',
    slotsLost: false,   // an assignment was not confirmed, or a preset moved: which presets the footswitches load is unknown until the state was read
    links: 0,   // how often the link ended: a question asked on one link doesn't count on the next
    connecting: false,
    connectError: '',
    connectHelp: false,   // the error has a Troubleshooting link (pedal not found, Bluetooth off)
    filter: '',
    drawerOpen: false,
    editing: false,       // an inline value editor is open
    renderQueued: false,
    knobDragging: false,  // defer full renders while a pointer drag owns a knob
    renderAfterKnob: false,
    sideSig: '',
    presetReorderBusy: false,
    presetIOBusy: false,
    backupBusy: false,
    restoreBusy: false,
    restoreRecoveryBusy: false,
    interruptedBackup: null,
    activeRestoreJournal: null,
    restoreJournalError: '',
    restoreJournalStale: false,
    presetUnknown: false,   // a preset moved: which number the loaded one has is unknown until the state was read
    lastAction: '',
    logs: [],
    logSeq: 0,   // lines ever logged; each entry carries its number, so readers can index past the trim below
    usage: null,          // last slot usage scan: { captures, cabs, library, cabLibrary, date, complete, scanned, total }
    scanning: false,
    scanStop: false,
    previewing: false,
    previewBusy: false,
    previewName: '',
    cabIRLoadActive: null,
    cabIRLoadQueue: [],
    cabIRLoadPaused: false,
    cabIRLoadTimedOut: null,
    captureSlotPreselect: 0,
    pendingIRSlotTarget: null,
  };
  window.__ui = ui; // handy for poking at from DevTools
  let presetMoveProtocolPending = false;
  let suppressPresetClickUntil = 0;

  // ------------------------------------------------------------------ settings storage + accent colour
  // Small per-machine preferences in localStorage under "settings.*". The metronome keeps its own "metronome" key.
  const pref = {
    get(k, dflt) { try { const v = localStorage.getItem('settings.' + k); return v === null ? dflt : JSON.parse(v); } catch { return dflt; } },
    set(k, v) { try { localStorage.setItem('settings.' + k, JSON.stringify(v)); } catch { /* fine */ } },
  };
  let devTools = !!pref.get('devTools', false);   // Settings → Developer tools (see applyDevTools)
  // Cortex Control's palette. `hi` is the hover shade; when absent it is derived.
  const ACCENTS = [
    { id: 'purple', name: 'Purple', hex: '#6954ff', hi: '#7b68ff', focus: '#9d8dff' },
    { id: 'teal', name: 'Teal', hex: '#00ffdd' },
    { id: 'green', name: 'Green', hex: '#45f862' },
    { id: 'orange', name: 'Orange', hex: '#ff7000' },
    { id: 'yellow', name: 'Yellow', hex: '#ffd236' },
    { id: 'red', name: 'Red', hex: '#e44a5d' },
    { id: 'blue', name: 'Blue', hex: '#4a9eff' },
  ];
  const rgbOf = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const hexOf = (c) => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const tint = (hex, t) => hexOf(rgbOf(hex).map(v => v + (255 - v) * t));   // toward white
  const luminance = (hex) => {
    const [r, g, b] = rgbOf(hex).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const accentOf = (hex) => ACCENTS.find(a => a.hex === String(hex || '').toLowerCase()) || ACCENTS[0];
  // Sets --accent, --accent-hi (~8 % lighter), --focus (lighter still) and --on-accent (text on accent
  // fills: white or near-black, whichever reads better). Everything purple in ui.css derives from these.
  function applyAccent(hex) {
    const a = accentOf(hex);
    const root = document.documentElement.style;
    root.setProperty('--accent', a.hex);
    root.setProperty('--accent-hi', a.hi || tint(a.hex, 0.12));
    root.setProperty('--focus', a.focus || tint(a.hex, 0.35));
    const L = luminance(a.hex);
    root.setProperty('--on-accent', 1.05 / (L + 0.05) >= (L + 0.05) / 0.05 ? '#ffffff' : '#121212');
    return a;
  }
  const shellBridge = window.nanoShell || null;   // the desktop shell (src/editor-preload.js); absent in tests and the web preview
  function setAccent(hex) {
    const a = applyAccent(hex);
    pref.set('accent', a.hex);
    if (shellBridge) shellBridge.setAccent(a.hex, pref.get('dockFollowsAccent', true)).catch(() => {});
    return a;
  }
  applyAccent(pref.get('accent', ACCENTS[0].hex));
  window.__accent = { ACCENTS, set: setAccent };

  // Outside links (pro/links.js) always open in the default browser: through the shell when there is one,
  // otherwise as a new window, which the desktop shell (and the UX test) hand to the system instead.
  const LINKS = window.NANO_LINKS || {};
  function openLink(url) {
    if (!/^https:\/\//.test(url || '')) return;
    if (shellBridge && shellBridge.openExternal) shellBridge.openExternal(url).catch(() => {});
    else window.open(url, '_blank', 'noopener');
  }
  // A quiet text link: real href (so it reads as a link), opened by openLink.
  const linkEl = (url, label, fk, extra = {}) => el('a', { class: 'ext-link', href: url, dataset: { fk }, ...extra,
    onclick: (e) => { e.preventDefault(); openLink(url); } }, label);
  window.__openLink = openLink;

  // ------------------------------------------------------------------ chain model
  const STAGES = [
    { key: 'gate',    title: 'Gate' },
    { key: 'pre1',    title: 'Pre FX 1' },
    { key: 'pre2',    title: 'Pre FX 2' },
    { key: 'capture', title: 'Capture' },
    { key: 'cab',     title: 'Cab / IR' },
    { key: 'post1',   title: 'Post FX 1' },
    { key: 'post2',   title: 'Post FX 2' },
    { key: 'post3',   title: 'Post FX 3' },
  ];
  const stage = (key) => STAGES.find(s => s.key === key);
  // Colours follow Cortex Control's block scheme: fixed hues for gate, capture
  // and cab; an effect slot takes the colour of the effect category loaded in
  // it (FX_COLORS from upstream, the Quad Cortex category palette).
  const CATEGORY_KEY = { 'Overdrive': 'overdrive', 'Compressor': 'compressor', 'Utility/EQ': 'equalizer', 'Wah/Filter': 'filter', 'Modulation': 'modulation', 'Delay': 'delay', 'Reverb': 'reverb', 'Pitch': 'pitch', 'Utility': 'utility' };
  function stageColor(key) {
    if (key === 'gate') return 'var(--c-gate)';
    if (key === 'capture') return 'var(--c-capture)';
    if (key === 'cab') return 'var(--c-cab)';
    const b = state.blocks[key];
    const def = b && b.models.find(m => m.name === b.model);
    if (!def || b.model === 'None') return FX_COLORS.none;
    const cat = CATEGORY_KEY[def.category] || 'utility';
    return READABLE[cat] || FX_COLORS[cat] || FX_COLORS.utility;
  }
  // Two Quad Cortex hues are too dark on a near-black panel; same family, more light. Upstream gives Reverb the
  // same #00FFDD as Delay, so a delay next to a reverb looked identical: Reverb is soft pink here (both editions).
  // Every category colour goes through stageColor(), so this map is the one place for them.
  const READABLE = { modulation: '#8f78ff', equalizer: '#4a9eff', reverb: '#f570d6' };
  STAGES.forEach(s => Object.defineProperty(s, 'color', { get: () => stageColor(s.key) }));
  window.__stageColor = stageColor;   // the UX test checks every category's colour

  const presetName = (n) => state.presetNames.get(n) || ('Preset ' + n);
  // Names, free presets, footswitches and the current preset are known only once the pedal's lists and its state were read on
  // this connection (a disconnect forgets them: forgetPedal in the core). Until then nothing that uses them starts or goes out,
  // and no question asked before a reconnect counts after it (`link`, ui.links when it was asked). Returns why, or ''.
  const LISTS_UNREAD = 'The preset list has not been read from the pedal yet. Wait a moment, or click Refresh to read it again.';
  // … and not from a move, a rename, a delete or a Save as on, until the list was read after it (NanoLive).
  const POSITIONS_UNKNOWN = 'The preset list is being read again after a change. Wait a moment, or click Refresh.';
  const MOVING = 'A preset is being moved. Try again when that is done.';
  function pedalUnread(link = ui.links) {
    if (!state.connected) return 'Connect your Nano Cortex first';
    if (link !== ui.links) return 'The pedal was connected again meanwhile, so nothing was sent.';
    if (!state.protocol.metadataLoaded) return LISTS_UNREAD;
    if (!NanoLive.positionsKnown()) return POSITIONS_UNKNOWN;
    if (ui.presetUnknown) return presetUnknownWhy();
    return NanoLive.presetToken() === null ? presetUnread() : '';
  }
  // The footswitches' presets, for whoever shows or answers with them.
  const FOOTSWITCHES_UNKNOWN = 'Which presets the footswitches load is not known until the pedal was read again. Wait a moment, or click Refresh.';
  const footswitchesUnread = () => pedalUnread() || (ui.slotsLost ? FOOTSWITCHES_UNKNOWN : '');
  function refuseUnread(link) {
    const why = pedalUnread(link);
    if (why) { toast(why); render(); }
    return why;
  }
  // Before anything that uses the positions starts: a list that is read again after a change is waited for, which takes about
  // a second. Returns why it can't start, or ''. `ask`: it opens a dialog, so none may have been opened meanwhile.
  async function refuseStart({ ask = true } = {}) {
    if (ui.presetReorderBusy) { toast(MOVING); render(); return MOVING; }
    if (state.connected && state.protocol.metadataLoaded && !NanoLive.positionsKnown() && NanoLive.readingList) {
      const link = ui.links;
      await waitUntil(() => link !== ui.links || NanoLive.positionsKnown() || !NanoLive.readingList, 8000);
      if (ui.presetReorderBusy) { toast(MOVING); render(); return MOVING; }
      if (ask && document.querySelector('.modal-bg')) return 'Another question was open.';
      return refuseUnread(link);
    }
    return refuseUnread();
  }
  // Preset n as it was shown when it was chosen (the list on screen can be out of date), and whether n is still that one: a
  // change of the presets is waited for. '' when it is, else why not (and the user is told).
  const seenPreset = (n) => ({ n, name: presetName(n), placed: NanoLive.placed, link: ui.links });
  // `over`: true once it is no longer wanted; then it ends without a word.
  async function otherPreset(seen, undone, over = () => false) {
    let why = '';
    if (state.connected && !NanoLive.positionsKnown()) {
      if (NanoLive.readingList && !ui.presetReorderBusy) await waitUntil(() => over() || seen.link !== ui.links || NanoLive.positionsKnown() || !NanoLive.readingList || ui.presetReorderBusy, 8000);
      if (seen.link === ui.links && !NanoLive.positionsKnown()) why = ui.presetReorderBusy ? MOVING : POSITIONS_UNKNOWN;
    }
    if (over()) return 'Something else was chosen.';
    const now = seenPreset(seen.n);
    if (!why && seen.link !== now.link) why = (state.connected ? 'The pedal was connected again meanwhile' : 'The connection to the pedal was lost') + ', so ' + undone + '.';
    if (!why && ['name', 'placed'].some(k => now[k] !== seen[k])) why = 'Preset ' + seen.n + ' is another one now, so ' + undone + '. Choose it again.';
    if (why) { toast(why); ui.sideSig = ''; render(); }
    return why;
  }
  NanoLive.hooks.positions = () => { ui.sideSig = ''; render(); };
  NanoLive.hooks.moving = () => ui.presetReorderBusy;
  NanoLive.hooks.moved = () => { dropTempoEdits(); beginExpressionBoundary(); ui.presetUnknown = ui.slotsLost = true; ui.sideSig = ''; render(); };
  NanoLive.hooks.listMissing = () => toast('The preset list could not be read again. Click Refresh to try again.');
  const presetEmpty = (n) => state.emptyPresets.has(n);   // by the pedal's own list, never by the name: a preset can be called "Empty"
  const storedName = (n) => (presetEmpty(n) ? null : state.presetNames.get(n));   // the pedal's own: a free one has none, it is only shown as "Empty"
  const captureSlotCount = () => Math.max(25, ...state.captureNames.keys());
  const irSlotCount = () => Math.max(5, ...state.irNames.keys());
  const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  // A preset can play a capture or IR straight from the pedal's library rather than from a slot: the state
  // dump then reports capture position 6 / cab slot 6, one past the range (PROTOCOL-NOTES §8 in the native repo).
  // state.capture.fromLibrary / state.cabIR.fromLibrary are set from the dump (and by demo mode).
  function activeCaptureSlot() {
    if (!state.capture.on) return 0;
    if (state.capture.fromLibrary) return null;
    const sel = state.capture.selectedSlot;   // two slots can hold the same capture: trust the selected one when it fits
    if (sel && sameName(state.captureNames.get(sel), state.currentCapture.name)) return sel;
    for (let i = 1; i <= captureSlotCount(); i++) {
      if (state.currentCapture.name && sameName(state.captureNames.get(i), state.currentCapture.name)) return i;
    }
    return state.capture.selectedSlot || null;
  }
  function activeIRSlot() {
    const pending = ui.pendingIRSlotTarget;
    if (pending && pending.preset === Number(state.selectedPreset)) return pending.slot;
    if (!state.cabIR.on) return 0;
    if (state.cabIR.fromLibrary) return null;
    const sel = state.cabIR.selectedSlot;
    if (Number.isInteger(sel) && sel >= 1 && sel <= 5) return sel;
    for (let i = 1; i <= irSlotCount(); i++) {
      if (state.currentIR.shortName && sameName(state.irNames.get(i), state.currentIR.shortName)) return i;
    }
    return state.cabIR.selectedSlot || null;
  }

  function selectedIRIsFactory() {
    const slot = activeIRSlot();
    const name = slot && state.irNames.get(slot);
    const factoryIRs = state.library.irFactory || [];
    if (slot && slot >= 1 && slot <= 5 && state.library.loaded) {
      // With the pedal library loaded, a pedal slot is factory only when its
      // actual contents match a factory entry. Missing or user names must not
      // inherit the microphone from an IR that was only being previewed.
      return Boolean(name && factoryIRs.some(item => sameName(item.name, name)));
    }
    if (name) {
      // The selected pedal slot is authoritative when preview state leaves the
      // current IR name stale. Unknown slot names are non-factory once the
      // pedal library has been read, rather than inheriting the preview's mic.
      if (factoryIRs.some(item => sameName(item.name, name))) return true;
      if ((state.library.irUser || []).some(item => sameName(item.name, name)) || state.library.loaded) return false;
    }
    return isFactoryCabIR();
  }

  const CAB_MICS = Object.freeze(['Condenser 184', 'Condenser 414', 'Dynamic 421', 'Dynamic 57', 'Ribbon 160']);   // the factory cabs' mics
  const shortMic = (m) => String(m || '').replace('Condenser', 'Cond').replace('Dynamic', 'Dyn').replace('Ribbon', 'Rib');

  const actualStageEnabled = (key) => key === 'gate' ? Boolean(state.gate.on)
    : key === 'capture' ? Boolean(state.capture.on)
      : key === 'cab' ? Boolean(state.cabIR.on) : Boolean(state.blocks[key] && state.blocks[key].on);
  const stageEnabled = (key) => {
    const pending = ui.pendingBypassTargets.get(key);
    return pending && pending.token === NanoLive.presetToken() ? pending.on : actualStageEnabled(key);
  };

  function stageInfo(key) {
    if (key === 'gate') {
      const pct = NanoLive.gate.percent;
      return { on: stageEnabled(key), model: 'Noise gate', sub: 'Reduction ' + (pct === null ? '?' : Math.round(pct) + '%'), canToggle: true };
    }
    if (key === 'capture') {
      const slot = activeCaptureSlot();
      const name = state.currentCapture.name || (slot ? state.captureNames.get(slot) : '') || '';
      const on = stageEnabled(key);
      return {
        on,
        model: name || 'Capture',
        sub: !on ? 'Bypassed' : state.capture.fromLibrary ? 'From the library: ' + (name || 'capture')
          : (state.currentCapture.inBank === false ? 'Library capture' : (slot ? 'Slot ' + slot : '')),
        canToggle: true,
      };
    }
    if (key === 'cab') {
      const name = state.currentIR.shortName || '';
      const on = stageEnabled(key);
      return {
        on,
        model: name || 'Cab / IR',
        sub: !on ? 'Bypassed' : state.cabIR.fromLibrary ? 'From the library: ' + (name || 'cab') : (selectedIRIsFactory() ? shortMic(state.cabIR.mic) + ', pos ' + state.cabIR.position : (state.currentIR.inBank === false ? 'Library IR' : 'User IR')),
        canToggle: true,
      };
    }
    const b = state.blocks[key];
    if (b.unknownId) return { on: stageEnabled(key), none: false, unknown: true, model: 'Unknown effect', sub: 'Newer firmware?', canToggle: true };
    const def = b.models.find(m => m.name === b.model);
    const none = b.model === 'None';
    return {
      on: stageEnabled(key), none,
      model: none ? 'Empty' : b.model,
      sub: none ? 'Add effect' : (def ? def.category : ''),
      canToggle: !(none && !stageEnabled(key)),
    };
  }

  // ------------------------------------------------------------------ actions
  function pedalDirtyForUI() {
    return Boolean(state.presetDirty);
  }

  function setStageEnabled(key, on) {
    if (key === 'gate') state.gate.on = on;
    else if (key === 'capture') state.capture.on = on;
    else if (key === 'cab') state.cabIR.on = on;
    else if (state.blocks[key]) state.blocks[key].on = on;
  }
  function writeStageEnabled(key, on) {
    if (key === 'gate') return setGateEnabled(on);
    if (key === 'capture') return on ? setCapture(state.capture.lastActiveSlot || 1) : selectCaptureSlot(0);
    if (key === 'cab') return selectCabIRSlot(on ? (state.cabIR.lastActiveSlot || 1) : 0);
    return setFXBlockEnabled(key, on);
  }
  const BYPASS_TARGET_GRACE_MS = 300;
  function applyPendingBypassTargets() {
    let changed = false;
    for (const [key, target] of ui.pendingBypassTargets) {
      if (target.token === NanoLive.presetToken() && actualStageEnabled(key) !== target.on) {
        setStageEnabled(key, target.on);
        changed = true;
      }
    }
    return changed;
  }
  function refreshAfterBypassWrites(job) {
    if (job.generation !== ui.bypassWriteGeneration || job.token !== NanoLive.presetToken()) return Promise.resolve();
    if (!state.connected || ui.demo) {
      if (job.generation === ui.bypassWriteGeneration) {
        setTimeout(() => {
          if (job.generation === ui.bypassWriteGeneration) ui.pendingBypassTargets.clear();
        }, BYPASS_TARGET_GRACE_MS);
      }
      return Promise.resolve();
    }
    const checked = waitForPresetState(job.preset, 1800);
    return Promise.resolve(requestCurrentPresetState()).then(() => checked).then(() => {
      if (job.generation === ui.bypassWriteGeneration) ui.pendingBypassTargets.clear();
    });
  }
  function queueStageEnabled(key, on) {
    // Bound to this load of the preset, not to its number: the pedal may go away and come back before the write's turn.
    const job = { key, on: Boolean(on), preset: Number(state.selectedPreset), token: NanoLive.presetToken(), generation: ++ui.bypassWriteGeneration };
    ui.pendingBypassTargets.set(key, job);
    const edit = NanoLive.edits.begin('stage:' + key);   // on screen; its write may wait for the read-back of the one before
    ui.bypassWriteChain = ui.bypassWriteChain
      .catch(() => {})
      .then(() => job.token === NanoLive.presetToken() ? writeStageEnabled(key, job.on) : false)
      .finally(() => NanoLive.edits.done('stage:' + key, edit))
      .then(() => refreshAfterBypassWrites(job))
      .catch(err => log('ERROR: bypass write: ' + err.message));
  }

  // Until a new preset has been read the screen shows the last one: a switch or a pick would act on the wrong sound.
  const PRESET_MISSING = 'The pedal has not sent this preset. Press Refresh to read it again.';
  const presetUnread = () => NanoLive.readLate ? PRESET_MISSING : 'This preset is still being read from the pedal.';
  NanoLive.hooks.readMissing = () => { toast(PRESET_MISSING); };
  NanoLive.hooks.unread = () => { toast(presetUnread()); ui.sideSig = ''; render(); };
  NanoLive.hooks.presetRefused = (text) => { toast(text); ui.sideSig = ''; render(); };
  NanoLive.hooks.presetHeld = NanoLive.hooks.presetRefused;
  // True from the first sign of unsaved edits after this call on, whatever a later read says: for runs that switch presets.
  // reports: false for a run that edits presets itself (a restore), where the pedal's mark is its own until the save.
  function unsavedLatch({ reports = true } = {}) {
    const marks = NanoLive.dirtyReports, switches = NanoLive.unsafeSwitches;
    let seen = false;
    return () => seen || (seen = Boolean(isDirtyNow()) || NanoLive.unsafeSwitches > switches || (reports && NanoLive.dirtyReports > marks));
  }
  // Sends a preset change and waits for its own answer: 'taken' | 'refused' | 'unanswered' | 'unsent'.
  async function switchResult(call) {
    await call;
    return call.change ? call.change.result : 'unsent';
  }
  // Loads preset n for a caller that goes on with it. { refused: text } once the pedal has refused the change,
  // { unconfirmed: true } without an answer; else { ok }, whether its state came within timeoutMs (demo mode: true, the
  // caller fills the preset in with demo.load). dirty: unsaved edits may be on the pedal, so nothing may follow.
  async function changePreset(n, timeoutMs) {
    const settled = ui.demo ? null : waitForPresetState(n, timeoutMs);
    const call = selectPreset(n), change = call.change;
    const result = await switchResult(call);
    if (result === 'refused') {
      const refused = await change.why;
      return { ok: false, refused, dirty: change.unsafe };
    }
    if (result !== 'taken') return { ok: false, unconfirmed: true, dirty: true };
    const ok = ui.demo || await settled;
    NanoLive.checkDirty(change);
    return { ok, dirty: change.unsafe };
  }
  function presetUnreadRefuses() {
    if (!state.connected || NanoLive.presetSettled()) return false;
    toast(presetUnread());
    render();
    return true;
  }

  function toggleStage(key) {
    if (!state.connected || presetUnreadRefuses()) return;
    if (key !== 'gate' && key !== 'capture' && key !== 'cab') {
      const b = state.blocks[key];
      if (!b) return;
      if (!b.on && b.model === 'None' && !b.unknownId) { toast('Choose an effect for ' + b.title + ' first'); return; }
    }
    const on = !stageEnabled(key);
    setStageEnabled(key, on);
    noteExpressionLocalOverride(key, 'bypass', on);
    queueStageEnabled(key, on);
    render();
  }

  function chooseModel(key, name) {
    const b = state.blocks[key];
    if (!b || (name === b.model && !b.unknownId) || presetUnreadRefuses()) return;
    if (name === 'None') {
      delete b.unknownId;   // like any effect: bypassed, and the slot shows empty until the pedal reports it again
      b.model = 'None';
      b.params = [];
      if (b.on) { b.on = false; setFXBlockEnabled(key, false); }
    } else {
      setFXModel(key, name);
    }
    render();
  }

  // What a save (or a switch, an assignment, a reorder that asks about unsaved edits) is for: the preset as it was loaded
  // when the user asked. Taken before any question or preview stop and checked after each one, because the pedal can go to
  // another preset meanwhile, or away and back, which drops the edits too.
  const currentSound = () => ({ n: state.selectedPreset, token: NanoLive.presetToken(), failures: NanoLive.edits.failures, at: Date.now() });
  const stillOn = (sound) => NanoLive.presetToken() === sound.token && state.selectedPreset === sound.n;
  // True (and the user is told) when it did, so what was asked for must stop: `what` did not happen.
  function movedAway(sound, what) {
    if (stillOn(sound)) return false;
    const failed = ui.lastSave && ui.lastSave.at >= sound.at && ui.lastSave.kind === 'error' ? ui.lastSave.text : '';
    toast(failed ? failed + ' ' + what[0].toUpperCase() + what.slice(1) + '.' : 'The pedal went to another preset, so ' + what + '.');
    ui.sideSig = '';
    render();
    return true;
  }

  // Something went out and the connection was lost before its answer: the pedal may have taken it or not.
  const lostBeforeAnswer = (what) => 'The connection to the pedal was lost, so the editor could not confirm ' + what + '. Check it after connecting again.';

  // What is on screen is what gets saved, so every edit has to be on the pedal first (NanoLive.edits), also one made while
  // this waits. '' when they are, else why nothing can be saved.
  const EDITS_MS = 10000;
  async function editsDone(sound) {
    const edits = NanoLive.edits, until = Date.now() + EDITS_MS;
    if (stillOn(sound)) void flushTempo();   // also closes the pedal's tempo screen
    for (;;) {
      if (!state.connected) return 'The connection to the pedal was lost, so nothing was saved.';
      if (!stillOn(sound)) return 'The pedal went to another preset, so preset ' + sound.n + ' was not saved.';
      if (edits.failures !== sound.failures || edits.failed().length) {
        recoverEdits();
        return 'An edit did not reach the pedal, so nothing was saved. The editor reads the pedal again: check the sound, then save.';
      }
      edits.flush();
      if (!edits.pending()) return '';
      if (Date.now() > until) return 'An edit is still on its way to the pedal, so nothing was saved. Try again in a moment.';
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  NanoLive.hooks.beforeSave = editsDone;
  let refused = null;   // the edits the pedal did not take since "Connect again" was clicked: a read in between closes their records
  NanoLive.hooks.editFailed = (key) => {
    if (refused) refused.add(key);
    const [what, slot] = key.split(':');
    const part = { captureSlot: 'capture', cabSlot: 'cab' }[what] || (what !== 'switch' ? null
      : FX_BLOCK_KEYS.find(k => blockSlotConfig[k].enableSlot === Number(slot)) || 'gate');
    if (part) ui.pendingBypassTargets.delete(part);
    if (part === 'cab') clearPendingIRSlotTarget();
    if (what === 'switch') delete fxSwitch.switched[part];
    if (what === 'cab') cabTone.values.delete(slot);
    if (what === 'tempo') scr.pedalBpm = null;
    ui.expressionLocalOverrides.clear();
    render();
  };
  // After a failed edit the screen shows what the pedal doesn't have: read it again. The records close when the replies are
  // in (NanoLive.edits.seen), so until then nothing is saved; every further try asks again. What the pedal can't report (a
  // parameter of a bypassed effect, the tone of a cab that is off or from the library) is shown as not read instead.
  let recovering = null;   // the preset (its token) that is being read again
  function recoverEdits() {
    const edits = NanoLive.edits, failed = edits.failed();
    const unreadable = new Set();
    for (const key of failed) {
      const slot = /^param:(\d+):/.exec(key), block = slot && FX_BLOCK_KEYS.find(k => blockSlotConfig[k].modelSlot === Number(slot[1]));
      const b = block && state.blocks[block];
      if (b && (!b.on || b.model === 'None' || b.unknownId)) { b.paramsFromCache = true; unreadable.add(key); }
      if (/^cab:/.test(key) && (!state.cabIR.on || state.cabIR.fromLibrary)) unreadable.add(key);   // (shows "?" since it failed)
    }
    const token = NanoLive.presetToken();
    if (!failed.length || recovering === token) return;
    if (failed.some(key => /^(model|mic)/.test(key))) state.protocol.skipFXModelApply = false;
    recovering = token;
    if (failed.includes('expression')) requestExpAssignments();
    void NanoLive.readCurrentState().then((read) => {
      if (recovering === token) recovering = null;
      if (read) edits.seen(key => unreadable.has(key));
      render();
    });
  }

  // Resolves { ok, text }: ok only when the pedal has confirmed this very save, text says why not.
  let saveRunning = false;   // Save or Save as, from the click (or the dialog's) to the result
  window.__saving = () => saveRunning;   // for the test
  const SAVE_RUNNING = 'A save is already running. Try again when it is done.';
  async function doSave(sound = currentSound()) {
    const no = (text) => { toast(text); render(); return { ok: false, text }; };
    if (!state.connected) return no('Connect your Nano Cortex to save');
    if (ui.presetUnknown) return no(presetUnknownWhy());
    if (pedalUnread() === POSITIONS_UNKNOWN && !ui.presetReorderBusy) await refuseStart({ ask: false });
    if (pedalUnread()) return no(pedalUnread());   // the save carries the preset's name
    if (!NanoLive.presetSettled()) return no(presetUnread());
    if (saveRunning || state.saveBusy) return no(SAVE_RUNNING);
    saveRunning = true;
    try {
      if (!(await stopAnyAudition('Save'))) return { ok: false, text: 'The pedal did not confirm stopping the preview, so nothing was saved.' };
      const open = await editsDone(sound);
      if (open) { window.showSaveResult('Not saved', 'error', open); return { ok: false, text: open }; }
      ui.lastSave = null;
      const link = ui.links;
      const { sent, why, covers } = await NanoLive.saveFor(sound, savePreset); // the outcome arrives through showSaveResult()
      const told = ui.lastSave;
      if (told && told.kind === 'ok' && told.token === sound.token) return { ok: true, text: told.text, covers };
      const text = why ? why : link !== ui.links ? 'The connection to the pedal was lost, so the editor could not confirm the save of preset ' + sound.n + '.'
        : !stillOn(sound) ? 'The pedal went to another preset, so ' + (sent ? 'the editor could not confirm the save of preset ' + sound.n + '.' : 'preset ' + sound.n + ' was not saved.')
          : told && told.kind === 'error' ? told.text : 'The pedal did not confirm the save.';
      if (!told || told.text !== text) window.showSaveResult(sent ? 'Not confirmed' : 'Not saved', 'error', text);
      return { ok: false, text };
    } finally { saveRunning = false; }
  }
  // "Save and …": when the save was confirmed, a function that says whether what follows may still drop the live sound (no
  // edit was made since). Otherwise false. In both cases the user is told that `what` did not happen, and the sound stays.
  async function savedFirst(sound, what) {
    const saved = await doSave(sound);
    if (movedAway(sound, what)) return false;
    const stopped = (why) => {
      toast(why + ' ' + what[0].toUpperCase() + what.slice(1) + '; your edits are still there.');
      ui.sideSig = '';
      render();
      return false;
    };
    if (!saved.ok) return stopped(saved.text.replace(/[^.]$/, '$&.'));
    const covered = () => saved.covers() || stopped('Preset ' + sound.n + ' is saved, but without what you changed after that.');
    return covered() && covered;
  }

  // Throw away the live edits: re-selecting the current slot makes the pedal reload the preset as saved
  // (the same reload doDelete() uses for the current preset).
  async function doDiscard() {
    if (!state.connected) { toast('Connect your Nano Cortex first'); return; }
    if (presetUnknownRefuses()) return;
    const n = state.selectedPreset;
    const choice = await modal({
      title: 'Discard edits to ' + presetName(n) + '?',
      body: 'The preset reloads as it was last saved on the pedal. The unsaved edits are lost.',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Discard', primary: true }],
    });
    if (choice !== 'ok') { render(); return; }
    await discardNow();
  }
  // The reload itself (also the assistants' discard_edits, which the user asked for in the chat): true when done.
  async function discardNow() {
    if (presetUnknownRefuses()) return false;
    if (!(await stopAnyAudition('Discard'))) return false;
    const n = state.selectedPreset;
    ui.lastAction = 'Discarding edits\u2026'; renderStatus();
    state.exp.loaded = false;   // the pedal reloads the saved set too; read it again
    const call = selectPreset(n), result = await switchResult(call);
    if (result !== 'taken') {   // (a refusal says so itself)
      ui.lastAction = '';
      if (call.change && result !== 'refused') toast('The pedal did not confirm reloading preset ' + n + ', so the edits may still be there.');
      render();
      return false;
    }
    if (ui.demo) demo.load(n);
    ui.lastAction = '';
    toast('Edits discarded; preset ' + n + ' reloaded');
    render();
    return true;
  }

  // Save the live sound into another slot under a new name, then switch to it. The source preset keeps
  // its saved state (the pedal drops unsaved edits on the switch). Same type-3 write as savePreset(),
  // with the chosen slot and name; verified on the pedal 2026-10-08 from the native app.
  // opts (AI assistants, pro/agent.js): name prefills the name, asked is the dialog's "Asked by …" line. Resolves
  // { number, name } when saved, { cancelled: true } or { error }.
  async function doSaveAs(preselect, opts = {}) {
    if (!state.connected) { toast('Connect your Nano Cortex to save'); return { error: 'Not connected.' }; }
    if (presetUnknownRefuses()) return { error: presetUnknownWhy() };
    { const error = await refuseStart(); if (error) return { error }; }
    if (presetUnreadRefuses()) return { error: presetUnread() };
    const sound = currentSound(), from = sound.n;
    let target = Number.isInteger(preselect) && preselect !== from ? preselect : 0;
    for (let i = 1; !target && i <= 64; i++) if (i !== from && presetEmpty(i)) { target = i; break; }
    if (!target) target = from % 64 + 1;
    const input = el('input', { class: 'search', type: 'text', value: opts.name != null ? String(opts.name) : (presetEmpty(from) ? 'Preset ' + from : presetName(from)) + ' copy', maxlength: '64', 'aria-label': 'New preset name', spellcheck: 'false', dataset: { fk: 'saveas-name' } });
    const warn = el('p', { class: 'warn' });
    let shown = '';   // what the dialog says about the target: it must still be so when the save goes out
    const list = el('div', { class: 'slots presets', role: 'listbox', 'aria-label': 'Destination preset' });
    const draw = () => {
      list.replaceChildren(...Array.from({ length: 64 }, (_, i) => i + 1).map(i => el('button', {
        class: 'slot' + (i === target ? ' on' : '') + (i === from ? ' current' : ''), role: 'option', 'aria-selected': String(i === target), disabled: i === from ? 'true' : null,
        dataset: { fk: 'saveas-' + i }, onclick: () => { target = i; draw(); },
      }, el('span', { class: 'n', text: i }), el('span', { class: 't' + (presetEmpty(i) ? ' empty' : ''), text: presetName(i) }))));
      shown = [target, presetName(target), presetEmpty(target)].join();
      warn.textContent = presetEmpty(target) ? '' : 'Preset ' + target + ' \u201c' + presetName(target) + '\u201d will be overwritten.';
    };
    draw();
    const choice = await modal({
      title: 'Save as a new preset', wide: true, focus: input, asked: opts.asked,
      body: 'Writes the current sound, including unsaved edits, into the slot you pick. Preset ' + from + ' keeps what it had.',
      content: el('div', {}, el('label', { class: 'field' }, el('span', { text: 'Name' }), input), list, warn),
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Save to the chosen slot', primary: true }],
    });
    if (choice !== 'ok') { render(); return { cancelled: true }; }
    const name = input.value.trim();
    if (name.length < 4) { toast('Preset name must have at least 4 characters.'); return { error: 'Preset name must have at least 4 characters.' }; }
    if (new TextEncoder().encode(name).length > 64) { toast('Preset name is too long.'); return { error: 'Preset name is too long.' }; }
    const no = (error) => { toast(error); render(); return { error }; };
    if (saveRunning || state.saveBusy) return no(SAVE_RUNNING);
    saveRunning = true;
    try {
      if (!(await stopAnyAudition('Save as'))) return { error: 'The pedal did not confirm stopping the preview, so nothing was saved.' };
      // "The current sound" is the one the dialog was opened for.
      if (pedalUnread()) return no(pedalUnread().replace(/[^.]$/, '$&.') + ' Nothing was saved.');
      if (!stillOn(sound) || !NanoLive.presetSettled()) return no('The pedal went to another preset, so nothing was saved.');
      if (shown !== [target, presetName(target), presetEmpty(target)].join()) return no('Preset ' + target + ' changed on the pedal meanwhile, so nothing was saved.');
      const error = await savePresetAs(target, name, sound);
      return error ? no(error) : { number: target, name };
    } finally { saveRunning = false; }
  }
  // '' when the pedal has confirmed it, else why not.
  let SAVE_AS_MS = 10000;
  window.__saveAsMs = (ms) => { SAVE_AS_MS = ms; };   // (also a rename's) the UX test shortens it
  async function savePresetAs(n, name, sound) {
    const nameBytes = new TextEncoder().encode(name);
    const packet = new Uint8Array(12 + nameBytes.length);
    let i = 0;
    packet[i++] = nameBytes.length + 10; packet[i++] = 0xC0; packet[i++] = 0x08; packet[i++] = 0x01; packet[i++] = 0x18; packet[i++] = n - 1;
    packet[i++] = 0x2A; packet[i++] = nameBytes.length; packet.set(nameBytes, i); i += nameBytes.length;
    packet[i++] = 0x03; packet[i++] = 0x00; packet[i++] = 0x00; packet[i++] = 0x00;
    ui.lastAction = 'Saving as preset ' + n + '\u2026'; renderStatus();
    // The pedal answers with type 4 { 3: index, 4: 1 } (docs/TRACE-2026-10-09.md §2.5). An answer for another preset is not for this one.
    // While an earlier save there is unanswered, this one is confirmed only once every answer is in, all of them good, or by the
    // list that is read after it on this connection: the pedal has the new name there, and had not before. (By the name in the
    // list, not by the one shown: one that can't be read shows as "Preset 7". The positions are known again only from a whole
    // list that was asked for after the save went out.) The list also decides about an answer that names no preset.
    let answer = null;
    const mine = ownAnswer(n - 1, saves, packet);
    const link = ui.links, before = storedName(n), earlier = () => saves.earlier.get(packet) || 0;
    const listed = async (over) => {
      while (!over() && !((earlier() || mine.unsure) && link === ui.links && before !== name && NanoLive.positionsKnown() && storedName(n) === name)) await new Promise(r => setTimeout(r, 50));
      return over() ? null : { 4: [{ value: 1 }] };
    };
    const { sent, why, covers } = await NanoLive.saveFor(sound, async () => {
      let over = false;
      const answered = writeAndAwait('save preset ' + n, packet, 4, SAVE_AS_MS, undefined, mine).then((f) => { over = true; return f; });
      answer = await Promise.race([answered, listed(() => over).then((f) => f || answered)]);
    });
    ui.lastAction = '';
    if (why) return why;   // (held back: no answer can be for it)
    if (!answer && link !== ui.links) return 'The connection to the pedal was lost, so the editor could not confirm the save as preset ' + n + '.';
    if (!sent && !answer) return 'Save failed: the Bluetooth write did not go through.';
    if (answer && fieldValue(answer, 4) !== 1) return 'The pedal refused to save preset ' + n + ', so nothing was saved there.';
    if (!answer && earlier()) return 'The editor can\u2019t tell whether the pedal saved this as preset ' + n + ': an earlier save there was not answered either. Nothing was sent again. Use another name or another preset.';
    if (!answer) return 'The pedal did not confirm the save as preset ' + n + '. Nothing was sent again: look at preset ' + n + ' once the list was read again.';
    if (link === ui.links) { state.presetNames.set(n, name); state.emptyPresets.delete(n); }
    if (ui.demo) demo.store(n);
    ui.sideSig = '';
    const told = 'Saved as preset ' + n + ', ' + name;
    const stay = !stillOn(sound) ? 'The pedal went to another preset meanwhile, so the editor stays there.'
      : !covers() ? 'What changed after that may not be in it, so the editor stays on preset ' + sound.n + '.' : '';
    if (stay) { toast(told + '. ' + stay); render(); return ''; }
    const call = selectPreset(n);
    await call;
    if (ui.demo && !(call.change && call.change.held)) demo.load(n);
    toast(await switchResult(call) === 'taken' ? told : told + '. The pedal did not confirm switching to it.');
    render();
    scrollPresetIntoView();
    return '';
  }

  // Delete a preset: type 50 {1: 2, 3: index}, acked by type 51 {1: 6, 3: index, 4: 1}; decoded from the phone app
  // (docs/INVESTIGATION.md §7). Confirmed in a dialog; the slot comes back empty.
  async function doDelete(n) {
    if (!state.connected) { toast('Connect your Nano Cortex first'); return; }
    if (await refuseStart()) return;
    const link = ui.links;
    if (presetEmpty(n)) { toast('Preset ' + n + ' is already empty'); return; }
    const name = presetName(n);
    const choice = await modal({
      title: 'Delete preset ' + n + ', \u201c' + presetName(n) + '\u201d?',
      body: 'The slot on the pedal becomes empty. There is no undo; if you might want it back, use Save as\u2026 to copy it to a free slot first.',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Delete', primary: true }],
    });
    if (choice !== 'ok') { render(); return; }
    if (!(await stopAnyAudition('Delete'))) return;
    if (n === state.selectedPreset && !(await settleTempo('nothing was deleted'))) return;   // (the pedal can refuse: then it plays and has the same tempo)
    if (refuseUnread(link)) return;
    if (presetName(n) !== name) { toast('Preset ' + n + ' changed on the pedal meanwhile, so nothing was deleted.'); render(); return; }
    const loaded = n === state.selectedPreset;
    if (loaded) soundGoes();
    const ok = await deletePresetOnPedal(n);
    if (!ok) { toast(ok === false ? 'The pedal refused to delete preset ' + n : 'The pedal did not confirm deleting preset ' + n + '. The list shows it as it is once it was read again.'); if (loaded && state.connected) requestCurrentPresetState(); render(); return; }
    if (link === ui.links) state.presetNames.set(n, 'Empty');   // (free again only once the pedal lists it as empty)
    if (ui.demo) demo.erase(n);
    ui.sideSig = '';
    toast('Preset ' + n + ' deleted');
    if (n === state.selectedPreset) {
      state.exp.loaded = false;
      const call = selectPreset(n);
      await call;
      if (ui.demo && !(call.change && call.change.held)) demo.load(n);
      if (await switchResult(call) !== 'taken') toast('Preset ' + n + ' deleted, but the pedal did not confirm reloading it.');
    }
    render();
  }
  // The pedal is about to drop the sound on screen without a preset change (its preset is deleted, or its edits go with a
  // footswitch assignment): nothing here is known until a state asked for after this was read.
  function soundGoes() {
    dropTempoEdits(); beginExpressionBoundary(); NanoLive.loadStarts();
    state.exp.loaded = false;
    render();
  }
  async function deletePresetOnPedal(n) {
    const link = ui.links, mine = ownAnswer(n - 1);
    let over = false;
    const answered = writeAndAwait('Delete preset ' + n, new Uint8Array([0x08, 0xC0, 0x08, 0x02, 0x18, n - 1, 0x32, 0x00, 0x00, 0x00]), 51, undefined, undefined, mine)
      .then((f) => { over = true; return f ? fieldValue(f, 4) === 1 : null; });   // null: no answer
    // (One that names no preset: the list that is read after it decides.)
    const listed = await Promise.race([answered.then(() => false), waitUntil(() => over || (mine.unsure && link === ui.links && NanoLive.positionsKnown()), 20000 + EDITS_MS)]);
    return listed && !over ? presetEmpty(n) || null : answered;
  }

  // Footswitch assignment (docs/INVESTIGATION.md §8): the four 4-Preset-mode slots IA, IB, IIA, IIB live in the
  // state dump as fields 14, 15, 38, 39 (core: state.presetSlots a1, b1, a2, b2). Assigning is the preset-change
  // message (type 29) with field 4 = -1 (no change), the slot's field (5-8) = the preset index, the others -1 and
  // field 9 = 0; the pedal acks with type 30 {1: 1, 4: 1}. Decoded from the phone app, 2026-10-09.
  const FOOTSWITCHES = [
    { key: 'a1', label: 'IA', field: 5 },
    { key: 'b1', label: 'IB', field: 6 },
    { key: 'a2', label: 'IIA', field: 7 },
    { key: 'b2', label: 'IIB', field: 8 },
  ];
  function footswitchFrame(slotKey, presetIndex) {
    const body = [0x18, 0x00, 0x20, ...encodeInt32(-1)];
    for (const f of FOOTSWITCHES) body.push(f.field << 3, ...encodeInt32(f.key === slotKey ? presetIndex : -1));
    body.push(0x48, 0x00);
    return buildFrame(body, MSG.SetPresetSlotsRequest);
  }
  // opts.onCancel: called when the user cancels the unsaved-edits question (AI assistants report it as cancelled).
  async function assignFootswitch(slotKey, presetIndex, opts = {}) {
    const fs = FOOTSWITCHES.find(f => f.key === slotKey);
    const link = opts.link === undefined ? ui.links : opts.link;   // (the assistants' own question came first)
    const problem = (text) => { toast(text); render(); if (opts.onProblem) opts.onProblem(text); return false; };
    const unread = () => { const why = pedalUnread(link); if (why) problem(why); return why; };
    if (state.connected && (ui.presetReorderBusy || pedalUnread(link) === POSITIONS_UNKNOWN)) { const why = await refuseStart(); if (why) return problem(why); }
    if (unread() || !fs || !(presetIndex >= 0 && presetIndex < 64)) return false;
    if (opts.seen) { const why = await otherPreset(opts.seen, 'nothing was assigned'); if (why) return false; }
    // The pedal drops the current preset's unsaved edits on an assignment (seen in the trace, INVESTIGATION §8),
    // so ask first, like a preset switch does.
    const dirty = isDirtyNow(), sound = currentSound(), n = presetIndex + 1;
    const undone = 'preset ' + n + ' was not assigned to footswitch ' + fs.label;
    let choice = null;
    if (dirty) {
      choice = await modal({
        title: 'Save changes to ' + presetName(state.selectedPreset) + '?',
        body: 'Assigning a footswitch discards edits that haven\u2019t been saved to the pedal.',
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'discard', label: 'Don\u2019t save' },
          { id: 'save', label: 'Save and assign', primary: true },
        ],
      });
      if (choice === 'cancel' || !choice) { if (opts.onCancel) opts.onCancel(); render(); return false; }
      if (movedAway(sound, undone)) return false;
    }
    if (!(await stopAnyAudition('the footswitch assignment'))) return false;
    if (dirty && movedAway(sound, undone)) return false;
    const covered = dirty && choice === 'save' ? await savedFirst(sound, undone) : () => true;
    const drops = dirty && choice === 'discard';   // the pedal goes back to the stored preset
    if (covered && drops) {
      if (!(await settleTempo(undone))) { if (opts.onProblem) opts.onProblem('The tempo did not reach the pedal, so ' + undone + '.'); return false; }
      if (movedAway(sound, undone)) return false;
    }
    if (!covered || unread()) return false;
    if (drops) soundGoes();
    let went = false;
    const lostBefore = ui.slotsLost;
    ui.slotsLost = true;
    const f = await writeAndAwait('Assign preset ' + n + ' to footswitch ' + fs.label, footswitchFrame(slotKey, presetIndex), MSG.SetPresetSlotsResponse, REORDER_TIMEOUTS.assign, () => { went = true; });
    if (!f && link !== ui.links) return problem(lostBeforeAnswer('the assignment of footswitch ' + fs.label));
    if ((f || !went) && link === ui.links) ui.slotsLost = ui.slotsLost && lostBefore;   // (a state read meanwhile settled it)
    if (fieldValue(f, 4) !== 1) {
      window.log('Footswitch assignment FAILED: ' + (f ? 'the pedal refused it' : went ? 'no reply' : 'not sent'));
      if (drops && !went && state.connected && link === ui.links) requestCurrentPresetState();   // (one that went out: the core asks)
      if (f) return problem('The pedal refused the assignment of footswitch ' + fs.label + '.');
      if (!went) return problem('The assignment of footswitch ' + fs.label + ' did not reach the pedal.');
      // No answer: it may have been taken or not. The state tells, asked for now; it is never sent again by itself.
      if (dirty && ui.demo) demo.load(state.selectedPreset);
      const told = 'The pedal did not confirm the assignment of footswitch ' + fs.label + '. ', reads = NanoLive.stateReads;
      const here = () => state.connected && link === ui.links;
      if (here()) { ui.slotsLost = true; render(); requestCurrentPresetState(); }
      const fresh = await waitUntil(() => !here() || (NanoLive.stateReads > reads && fxReads.settled === fxReads.change), REORDER_TIMEOUTS.assignRead);
      if (!fresh || !here()) {
        if (here()) state.presetSlots = { a1: -1, b1: -1, a2: -1, b2: -1 };
        return problem(told + 'It could not be read again either, so it is not known which presets the footswitches load.');
      }
      const now = state.presetSlots[slotKey] + 1;
      return problem(told + 'Read again, the footswitch loads preset ' + now + ', ' + presetName(now) + '. Nothing was sent again.');
    }
    if (link === ui.links) state.presetSlots = { ...state.presetSlots, [slotKey]: presetIndex };
    if (dirty && ui.demo) demo.load(state.selectedPreset);   // the pedal is back on the stored preset
    window.log('Assigned preset ' + n + ' to footswitch ' + fs.label);
    toast('Preset ' + n + ' on footswitch ' + fs.label);
    render();
    return true;
  }
  window.__assignFootswitch = assignFootswitch;
  window.__footswitchFrame = footswitchFrame;

  // opts (AI assistants): name prefills the field, asked is the "Asked by …" line. Resolves { number, name },
  // { cancelled: true } or { error }. (A click handler passes its event here: that is no opts.)
  async function doRename(opts) {
    if (!opts || opts instanceof Event) opts = {};
    if (!state.connected) { toast('Connect your Nano Cortex to rename presets'); return { error: 'Not connected.' }; }
    if (presetUnknownRefuses()) return { error: presetUnknownWhy() };
    { const error = await refuseStart(); if (error) return { error }; }
    if (presetUnreadRefuses()) return { error: presetUnread() };
    const sound = currentSound(), n = sound.n;
    const input = el('input', { class: 'search', type: 'text', value: opts.name != null ? String(opts.name) : presetName(n), maxlength: '64', 'aria-label': 'Preset name', spellcheck: 'false', dataset: { fk: 'rename-name' } });
    const choice = await modal({
      title: 'Rename preset ' + n, content: input, focus: input, asked: opts.asked,
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Rename', primary: true }],
    });
    if (choice !== 'ok') { render(); return { cancelled: true }; }
    if (!(await stopAnyAudition('Rename'))) return { error: 'The pedal did not confirm stopping the preview, so the preset was not renamed.' };
    { const error = refuseUnread(); if (error) return { error }; }
    if (!stillOn(sound)) { const error = 'The pedal went to another preset, so nothing was renamed.'; toast(error); render(); return { error }; }
    const name = input.value.trim(), error = await renamePresetTo(n, name);
    ui.sideSig = '';
    toast(error || 'Renamed preset ' + n + ' to ' + name);
    render();
    return error ? { error } : { number: n, name };
  }
  // '' once the pedal has confirmed it, else why not. (The core's own takes the write for the answer.) The pedal answers with
  // type 112 { 3: index, 4: 1 } (docs/INVESTIGATION.md §4), or the list that is read after it has the new name. That list decides
  // as well when an answer names no preset.
  let renameRunning = false;
  window.renamePresetTo = async function (n, entered) {
    const name = String(entered).trim(), bytes = Array.from(new TextEncoder().encode(name));
    if (name.length < 4) return 'Preset name must have at least 4 characters.';
    if ([...state.presetNames].some(([i, other]) => i !== n && String(other).trim().toLowerCase() === name.toLowerCase())) return 'This preset name already exists.';
    if (bytes.length > 64) return 'Preset name is too long.';
    if (renameRunning) return 'A rename is already running. Try again when it is done.';
    renameRunning = true;
    ui.lastAction = 'Renaming preset ' + n + '\u2026'; renderStatus();
    try {
      const frame = buildFrame([0x08, 0x01, 0x18, ...encodeVarint(n - 1), 0x22, bytes.length, ...bytes], MSG.RenamePresetRequest);
      const link = ui.links, placed = NanoLive.placed, went = () => renames.earlier.has(frame);
      const samePlace = () => link === ui.links && NanoLive.placed === placed && !NanoLive.shifted;   // (no preset was moved since)
      const listed = () => went() && samePlace() && NanoLive.positionsKnown();   // a whole list that was asked for after it
      const inList = () => listed() && storedName(n) === name;
      const mine = ownAnswer(n - 1, renames, frame);
      let over = false;
      const answered = writeAndAwait('Rename preset ' + n + ' to "' + name + '"', frame, MSG.RenamePresetResponse, SAVE_AS_MS, undefined, mine).then((f) => { over = true; return f; });
      const answer = await Promise.race([answered, waitUntil(() => over || inList() || (mine.unsure && listed()), 2 * SAVE_AS_MS + EDITS_MS).then((decided) => (decided && !over ? null : answered))]);
      if (!answer && link === ui.links) {
        if (!went()) return 'Rename failed: the Bluetooth write did not go through.';
        await waitUntil(() => link !== ui.links || NanoLive.positionsKnown() || !NanoLive.readingList, SAVE_AS_MS);
      }
      if (!answer && link !== ui.links) return lostBeforeAnswer('the new name of preset ' + n);
      if (answer ? fieldValue(answer, 4) !== 1 : !inList()) {
        log('Rename FAILED: ' + (answer ? 'the pedal refused it' : 'no reply'));
        if (answer) return 'The pedal refused the new name, so preset ' + n + ' was not renamed.';
        const now = listed() && (presetEmpty(n) ? 'empty' : storedName(n) && 'called ' + storedName(n));
        return 'The pedal did not confirm the new name of preset ' + n + '. ' + (now ? 'Read again, the preset is ' + now + '.' : 'It could not be read again either: look at it once the list was read again.') + ' Nothing was sent again.';
      }
      log('Rename confirmed');
      if (samePlace()) {
        if (levelStore.marks[n]) { levelStore.marks[n].name = name; saveLevelStore(); }   // the levelled mark goes with the name
        state.presetNames.set(n, name);
        state.emptyPresets.delete(n);
      }
      return '';
    } finally { renameRunning = false; ui.lastAction = ''; }
  };

  // ------------------------------------------------------------------ tuner
  const TUNER_MIN_HZ = 400, TUNER_MAX_HZ = 480;
  const clampTunerHz = (hz) => Math.max(TUNER_MIN_HZ, Math.min(TUNER_MAX_HZ, Math.round(hz)));
  function toggleTuner() {
    if (!state.connected) { toast('Connect your Nano Cortex to use the tuner'); return; }
    if (state.tuner.open) closeTuner(); else openTuner(false);
    renderTuner();
  }
  function renderTuner() {
    $('tunerOverlay').hidden = !state.tuner.open;
    $('tunerBtn').classList.toggle('on', state.tuner.open);
    const mute = $('tunerMute');
    mute.classList.toggle('on', state.tuner.muted);
    mute.setAttribute('aria-pressed', String(state.tuner.muted));
    const f = $('tunerFreq');
    if (document.activeElement !== f) f.value = String(state.tuner.baseFrequency);
    $('tunerFreqDown').disabled = state.tuner.baseFrequency <= TUNER_MIN_HZ;
    $('tunerFreqUp').disabled = state.tuner.baseFrequency >= TUNER_MAX_HZ;
  }
  function setTunerFreq(hz) {
    const next = clampTunerHz(hz);
    if (next !== state.tuner.baseFrequency) setTunerOption({ baseFrequency: next });
    $('tunerFreq').value = String(state.tuner.baseFrequency);
    renderTuner();
  }
  function commitTunerFreq() {
    const f = $('tunerFreq');
    if (!state.tuner.open) { f.value = String(state.tuner.baseFrequency); return; }
    const raw = f.value.trim();
    const num = Number(raw);
    if (!raw || !Number.isFinite(num) || num <= 0 || f.validity?.badInput) {
      f.value = String(state.tuner.baseFrequency);
      renderTuner();
      return;
    }
    setTunerFreq(num);
  }
  $('tunerClose').addEventListener('click', () => { closeTuner(); renderTuner(); });
  $('tunerOverlay').addEventListener('click', (e) => { if (e.target === e.currentTarget) { closeTuner(); renderTuner(); } }); // backdrop click closes
  $('tunerMute').addEventListener('click', () => { setTunerOption({ muted: !state.tuner.muted }); renderTuner(); });
  $('tunerFreqDown').addEventListener('click', () => setTunerFreq(state.tuner.baseFrequency - 1));
  $('tunerFreqUp').addEventListener('click', () => setTunerFreq(state.tuner.baseFrequency + 1));
  $('tunerFreq').addEventListener('change', commitTunerFreq);
  $('tunerFreq').addEventListener('blur', commitTunerFreq);
  $('tunerFreq').addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commitTunerFreq(); e.target.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.target.value = String(state.tuner.baseFrequency); e.target.blur(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const raw = e.target.value.trim();
      const typed = Number(raw);
      const base = raw && Number.isFinite(typed) && typed > 0 && !e.target.validity?.badInput
        ? clampTunerHz(typed)
        : state.tuner.baseFrequency;
      setTunerFreq(base + (e.key === 'ArrowUp' ? 1 : -1));
    }
  });

  // ------------------------------------------------------------------ metronome
  // A click track through the Mac's audio output (Web Audio, scheduled ahead so
  // the timing doesn't depend on the UI thread). Simple mode: N beats, beat one
  // accented (the original overlay). Advanced mode: time signature, an accent
  // pattern, subdivisions with swing, count-in, tempo and gap trainers.
  //
  // Pipeline: setup → metroBarEvents(setup, bar) (pure: [{ offsetBeats, role }])
  // → metroTick (lookahead scheduler; trainers only change inputs between bars)
  // → soundFor(role).play(at, gain). Roles are a fixed set of names; each has a
  // gain (Levels) and a sound source, so a sample-based source can replace the
  // synth one later without touching the scheduler. The scheduler takes a list
  // of patterns (layers) so a second, concurrent pattern (polyrhythm) can slot in.
  const ROLE = Object.freeze({ ACCENT: 'accent', NORMAL: 'normal', SOFT: 'soft', SUB: 'sub', MUTE: 'mute' });
  const CELL_CYCLE = [ROLE.ACCENT, ROLE.NORMAL, ROLE.SOFT, ROLE.MUTE];   // what a click on a pattern cell steps through
  const CELL_NAME = { accent: 'Accent', normal: 'Normal', soft: 'Soft', mute: 'Mute' };
  // Pattern presets. Group starts: the first is the accent, later ones normal, the rest soft.
  const METRO_PATTERNS = [
    { id: '4/4', name: '4/4', beats: 4, note: 4, groups: null },
    { id: '3/4', name: '3/4', beats: 3, note: 4, groups: null },
    { id: '6/8', name: '6/8 (3+3)', beats: 6, note: 8, groups: [3, 3] },
    { id: '5/4', name: '5/4 (3+2)', beats: 5, note: 4, groups: [3, 2] },
    { id: '7/8', name: '7/8 (2+2+3)', beats: 7, note: 8, groups: [2, 2, 3] },
    { id: '12/8', name: '12/8 (4×3)', beats: 12, note: 8, groups: [3, 3, 3, 3] },
  ];
  const patternCells = (p) => p.groups
    ? p.groups.flatMap((g, gi) => Array.from({ length: g }, (_, i) => (i ? ROLE.SOFT : gi ? ROLE.NORMAL : ROLE.ACCENT)))
    : Array.from({ length: p.beats }, (_, i) => (i ? ROLE.NORMAL : ROLE.ACCENT));
  const plainCells = (n) => Array.from({ length: n }, (_, i) => (i ? ROLE.NORMAL : ROLE.ACCENT));
  // The preset an advanced setup currently matches, or null ("Custom").
  const patternOf = (adv) => METRO_PATTERNS.find(p => p.beats === adv.beats && p.note === adv.note && patternCells(p).join() === adv.pattern.join()) || null;
  const SUBDIVS = [{ n: 1, name: 'None' }, { n: 2, name: '2 (eighths)' }, { n: 3, name: '3 (triplets)' }, { n: 4, name: '4 (sixteenths)' }];
  const advDefaults = () => ({
    beats: 4, note: 4, pattern: plainCells(4), sub: 1, swing: 0, countIn: 0,
    ramp: { on: false, target: 140, step: 2, every: 4 },
    gap: { on: false, play: 3, mute: 1 },
  });
  const levelDefaults = () => ({ accent: 1, main: 1, sub: 1 });
  // The click sounds per role (Settings → Metronome → Sounds): a built-in voice each, and optionally the user's own
  // sample, which replaces it (metro.samples[role] = { name }; the copy lives in the shell, src/metro-samples.js).
  const SOUND_ROLES = [['accent', 'Accent'], ['main', 'Main beat'], ['sub', 'Subdivision']];
  const soundDefaults = (v = 'click') => ({ accent: v, main: v, sub: v });
  const VOICE_IDS = ['click', 'woodblock', 'lowWoodblock', 'warmClick', 'tick', 'beep', 'cowbell'];   // the built-in voices (VOICES below), in menu order

  // Off-beat position inside a beat. Swing 0 % is straight; 100 % moves the off-beat to the
  // triplet position (2/3 for eighths; each sixteenth pair likewise inside its half beat).
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  function subOffsets(sub, swing) {
    const s = (sub === 2 || sub === 4) ? clamp(Number(swing) || 0, 0, 100) / 100 : 0;
    if (sub === 2) return [0.5 + s / 6];
    if (sub === 4) return [0.25 + s / 12, 0.5, 0.75 + s / 12];
    if (sub === 3) return [1 / 3, 2 / 3];
    return [];
  }
  // Normalise anything (stored JSON, a test's literal) into a full advanced setup.
  function normSetup(x) {
    const d = advDefaults(); x = x || {};
    const beats = clamp(Math.round(Number(x.beats) || d.beats), 1, 16);
    const pattern = Array.from({ length: beats }, (_, i) => (CELL_CYCLE.includes((x.pattern || [])[i]) ? x.pattern[i] : (i ? ROLE.NORMAL : ROLE.ACCENT)));
    const num = (v, lo, hi, dflt) => clamp(Math.round(Number(v) || dflt), lo, hi);
    return {
      beats, pattern,
      note: [4, 8, 16].includes(Number(x.note)) ? Number(x.note) : 4,
      sub: [1, 2, 3, 4].includes(Number(x.sub)) ? Number(x.sub) : 1,
      swing: clamp(Math.round(Number(x.swing) || 0), 0, 100),
      countIn: [0, 1, 2].includes(Number(x.countIn)) ? Number(x.countIn) : 0,
      ramp: { on: !!(x.ramp && x.ramp.on), target: num(x.ramp && x.ramp.target, 30, 300, d.ramp.target), step: num(x.ramp && x.ramp.step, 1, 50, d.ramp.step), every: num(x.ramp && x.ramp.every, 1, 64, d.ramp.every) },
      gap: { on: !!(x.gap && x.gap.on), play: num(x.gap && x.gap.play, 1, 64, d.gap.play), mute: num(x.gap && x.gap.mute, 1, 64, d.gap.mute) },
    };
  }
  // Pure: the events of one bar. `bar` counts from 0 at Start, count-in bars included.
  // Count-in bars are plain clicks (beat one accented, no subdivisions). The gap trainer
  // turns every event of a resting bar into a mute (the indicator still runs).
  function metroBarEvents(setup, bar = 0) {
    const s = normSetup(setup);
    if (bar < s.countIn) return plainCells(s.beats).map((role, i) => ({ offsetBeats: i, role }));
    const subs = subOffsets(s.sub, s.swing);
    const out = [];
    s.pattern.forEach((role, i) => {
      out.push({ offsetBeats: i, role });
      for (const o of subs) out.push({ offsetBeats: r6(i + o), role: ROLE.SUB });
    });
    const m = bar - s.countIn;
    if (s.gap.on && m % (s.gap.play + s.gap.mute) >= s.gap.play) out.forEach(e => { e.role = ROLE.MUTE; });
    return out;
  }
  // Pure: the tempo of main bar `m` under the tempo trainer, starting from `from`.
  function metroRampBpm(setup, from, m) {
    const s = normSetup(setup);
    if (!s.ramp.on || m <= 0) return from;
    const steps = Math.floor(m / s.ramp.every) * s.ramp.step;
    return s.ramp.target >= from ? Math.min(s.ramp.target, from + steps) : Math.max(s.ramp.target, from - steps);
  }

  const metro = {
    open: false, running: false, mode: 'simple', opensIn: 'simple', tab: 'computer',
    bpm: 100, beats: 4, volume: 0.6, output: '', sounds: soundDefaults(), samples: {},
    adv: advDefaults(), levels: levelDefaults(),
    // Tempo source. Later: follow the preset's tempo (two-way) once the pedal's tempo message is decoded.
    tempoFollowsPreset: false, presetTempo: null,
    onTempoChange: null,   // hook (bpm, source) for a user tempo change; the app can write it to the pedal later
    outputs: [], beat: -1, sub: -1, count: 0, bar: 0, countingIn: 0, gapRest: false, rampFrom: 0,
    taps: [], lastVoice: '', scheduled: [],
  };
  const TRANSIENT = () => ({ open: false, running: false, outputs: [], beat: -1, sub: -1, count: 0, bar: 0, countingIn: 0, gapRest: false, rampFrom: 0, taps: [], lastVoice: '', scheduled: [], onTempoChange: null, presetTempo: null, tempoFollowsPreset: false });
  try { Object.assign(metro, JSON.parse(localStorage.getItem('metronome') || '{}'), TRANSIENT()); } catch { /* defaults */ }
  metro.adv = normSetup(metro.adv);
  metro.levels = Object.assign(levelDefaults(), metro.levels);
  for (const k of Object.keys(levelDefaults())) { const v = Number(metro.levels[k]); metro.levels[k] = Number.isFinite(v) ? clamp(v, 0, 1) : 1; }
  // One "sound" for every role before per-role sounds: it becomes each role's sound.
  metro.sounds = Object.assign(soundDefaults(typeof metro.sound === 'string' ? metro.sound : 'click'), metro.sounds);
  delete metro.sound;
  metro.samples = metro.samples && typeof metro.samples === 'object' ? metro.samples : {};
  for (const [k] of SOUND_ROLES) {
    if (!VOICE_IDS.includes(metro.sounds[k])) metro.sounds[k] = 'click';
    if (metro.samples[k] && typeof metro.samples[k].name !== 'string') delete metro.samples[k];
  }
  for (const k of Object.keys(metro.samples)) if (!SOUND_ROLES.some(([r]) => r === k)) delete metro.samples[k];
  if (metro.opensIn !== 'advanced') metro.opensIn = 'simple';
  metro.mode = metro.opensIn;
  const saveMetro = () => { try { localStorage.setItem('metronome', JSON.stringify({ bpm: metro.bpm, beats: metro.beats, volume: metro.volume, output: metro.output, sounds: metro.sounds, samples: metro.samples, opensIn: metro.opensIn, adv: metro.adv, levels: metro.levels })); } catch { /* fine */ } };
  // The one tempo the scheduler reads.
  const effectiveBpm = () => (metro.tempoFollowsPreset && Number(metro.presetTempo) > 0 ? clamp(Number(metro.presetTempo), 30, 300) : metro.bpm);
  // What the scheduler plays: one pattern per layer. Today a single layer; a polyrhythm adds a
  // second, spread over the same bar.
  const simpleSetup = () => normSetup({ beats: metro.beats, pattern: plainCells(metro.beats) });
  const metroLayers = () => [metro.mode === 'advanced' ? metro.adv : simpleSetup()];

  // Audio outputs. Chromium only reveals output names after microphone access
  // was granted once, so the first listing asks for it (and releases it at once).
  async function listOutputs(askPermission) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    let devices = await navigator.mediaDevices.enumerateDevices();
    let outs = devices.filter(d => d.kind === 'audiooutput');
    if (askPermission && outs.some(d => !d.label)) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach(t => t.stop());
        devices = await navigator.mediaDevices.enumerateDevices();
        outs = devices.filter(d => d.kind === 'audiooutput');
      } catch (err) { log('Audio outputs: microphone permission not granted (' + err.message + '), names stay hidden.'); }
    }
    metro.outputs = outs.filter(d => d.deviceId && d.deviceId !== 'default').map((d, i) => ({ id: d.deviceId, label: d.label || ('Output ' + (i + 1)) }));
    return metro.outputs;
  }
  async function applyOutput() {
    if (!audio || typeof audio.setSinkId !== 'function') return;
    try { await audio.setSinkId(metro.output || ''); }
    catch (err) { log('Metronome output: could not switch (' + err.message + '), using the system default.'); metro.output = ''; saveMetro(); }
  }
  // Per-voice soft-clipping bus for built-in synth voices: gain boost + tanh curve targeting ~-0.5 dBFS (~0.944).
  // Applied BEFORE role/volume gain so accent vs normal, soft vs normal, and Levels sliders keep full dynamic contrast.
  // oversample='none' avoids Chromium's 2x downsampling filter overshoot (> 1.0) on saturated square edges.
  // Custom samples bypass this drive completely so user recordings stay transparent.
  const METRO_VOICE_DRIVE = 2.4;
  const METRO_NORMAL_SCALE = 0.72;   // ~2.85 dB accent vs normal contrast at every volume
  const METRO_MASTER_LIMIT = Math.pow(10, -0.5 / 20);   // ~0.944 (-0.5 dBFS)
  function softClipCurve(limit = METRO_MASTER_LIMIT, n = 4097) {
    const curve = new Float32Array(n);
    const mid = (n - 1) / 2;
    for (let i = 0; i < n; i++) {
      const x = ((i - mid) / mid) * 4;
      curve[i] = limit * Math.tanh((x * METRO_VOICE_DRIVE) / limit);
    }
    return curve;
  }
  const SOFT_CLIP_CURVE = softClipCurve(METRO_MASTER_LIMIT);
  function createVoiceBus(ctx) {
    // Web Audio WaveShaperNode clamps its input to [-1, 1] before looking up the curve, so scale the input into
    // [-1, 1] with a headroom factor (1 / 4) and multiply the drive inside the curve so peaks up to 4.0 soft-clip smoothly.
    const gain = ctx.createGain();
    gain.gain.value = 0.25;
    const shaper = ctx.createWaveShaper();
    shaper.curve = SOFT_CLIP_CURVE;
    shaper.oversample = 'none';
    gain.connect(shaper);
    return { input: gain, output: shaper, gain, shaper };
  }
  let audio = null, metroTimer = null, noiseBuf = null;
  function ensureAudio() {
    if (!audio) { audio = new (window.AudioContext || window.webkitAudioContext)(); applyOutput(); }
    if (audio.state === 'suspended') audio.resume();
    return audio;
  }
  // Click sounds, synthesized from Web Audio nodes (no sample files). `p` scales the pitch
  // (subdivision ticks use a higher variant of the same sound). Each click's nodes end in `voiceOut`, the click's own
  // gain node (see click()), so the next click can cut it.
  let voiceOut = null;
  const envelope = (at, peak, attack, decay, hold = 0.004) => {
    const g = audio.createGain();
    const top = Math.max(0.0002, peak);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.linearRampToValueAtTime(top, at + attack);
    if (hold > 0) g.gain.setValueAtTime(top, at + attack + hold);
    g.gain.exponentialRampToValueAtTime(0.001, at + attack + hold + decay);
    g.connect(voiceOut || audio.destination);
    return g;
  };
  const tone = (at, type, freq, dest, len) => {
    const o = audio.createOscillator();
    o.type = type; o.frequency.setValueAtTime(freq, at);
    o.connect(dest); o.start(at); o.stop(at + len);
    return o;
  };
  function noise() {
    if (!noiseBuf || noiseBuf.sampleRate !== audio.sampleRate) {
      noiseBuf = audio.createBuffer(1, Math.round(audio.sampleRate * 0.05), audio.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const src = audio.createBufferSource(); src.buffer = noiseBuf;
    return src;
  }
  const VOICES = {
    click: { name: 'Click', play(at, accent, vol, p = 1) {   // classic square blip
      tone(at, 'square', (accent ? 1200 : 800) * p, envelope(at, vol, 0.0015, 0.075, 0.008), 0.095);
    } },
    woodblock: { name: 'Woodblock', play(at, accent, vol, p = 1) {   // resonant 800 Hz (accent 1.2 kHz), sharp attack, ~55 ms decay
      const f = (accent ? 1200 : 800) * p;
      const g = envelope(at, vol, 0.0015, 0.055, 0.006);
      const o = tone(at, 'sine', f * 1.08, g, 0.075);
      o.frequency.exponentialRampToValueAtTime(f, at + 0.01);
      const bp = audio.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = f; bp.Q.value = 10;
      const n = noise(); n.connect(bp).connect(envelope(at, vol * 0.6, 0.0005, 0.012, 0.001)); n.start(at); n.stop(at + 0.025);
    } },
    lowWoodblock: { name: 'Low Woodblock', play(at, accent, vol, p = 1) {   // warm woody body: 440->380 Hz (accent 640->560 Hz) + knock
      const f0 = (accent ? 640 : 440) * p;
      const f1 = (accent ? 560 : 380) * p;
      const g = envelope(at, vol, 0.0015, 0.06, 0.006);
      const o = tone(at, 'sine', f0, g, 0.08);
      o.frequency.exponentialRampToValueAtTime(f1, at + 0.01);
      const bp = audio.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = f1 * 1.4; bp.Q.value = 5;
      const n = noise(); n.connect(bp).connect(envelope(at, vol * 0.6, 0.0005, 0.01, 0.001)); n.start(at); n.stop(at + 0.025);
    } },
    warmClick: { name: 'Warm Click', play(at, accent, vol, p = 1) {   // warm pitched triangle (587 / 880 Hz), lowpass-smoothed
      const f = (accent ? 880 : 587) * p;
      const lp = audio.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = f * 3.2; lp.Q.value = 0.7;
      lp.connect(envelope(at, vol, 0.0015, 0.06, 0.006));
      tone(at, 'triangle', f, lp, 0.08);
    } },
    tick: { name: 'Tick', play(at, accent, vol, p = 1) {   // short band-passed noise burst around 4 kHz
      const bp = audio.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = (accent ? 5000 : 4000) * p; bp.Q.value = 2.5;
      const n = noise(); n.connect(bp).connect(envelope(at, vol * 1.8, 0.0005, 0.026, 0.004)); n.start(at); n.stop(at + 0.04);
    } },
    beep: { name: 'Beep', play(at, accent, vol, p = 1) {   // longer 880 Hz sine, accent an octave up
      const g = audio.createGain();
      const top = Math.max(0.0002, vol * 0.9);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.linearRampToValueAtTime(top, at + 0.004);
      g.gain.setValueAtTime(top, at + 0.09);
      g.gain.exponentialRampToValueAtTime(0.001, at + 0.135);
      g.connect(voiceOut || audio.destination);
      tone(at, 'sine', (accent ? 1760 : 880) * p, g, 0.15);
    } },
    cowbell: { name: 'Cowbell', play(at, accent, vol, p = 1) {   // two detuned square partials ~560/845 Hz through a band-pass, short
      const k = (accent ? 1.19 : 1) * p;
      const bp = audio.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 800 * k; bp.Q.value = 3;
      bp.connect(envelope(at, vol * 1.35, 0.001, 0.09, 0.005));
      tone(at, 'square', 560 * k, bp, 0.115); tone(at, 'square', 845 * k, bp, 0.115);
    } },
  };
  // Per role: which Levels slider scales it, a fixed trim, which sound plays it (Settings → Metronome → Sounds), and how
  // a built-in voice renders it. Soft beats play the main sound, quieter.
  const ROLE_MIX = {
    accent: { level: 'accent', sound: 'accent', trim: 1, accent: true, pitch: 1 },
    normal: { level: 'main', sound: 'main', trim: 1, accent: false, pitch: 1 },
    soft: { level: 'main', sound: 'main', trim: 0.45, accent: false, pitch: 1 },
    sub: { level: 'sub', sound: 'sub', trim: 0.5, accent: false, pitch: 1.25 },
  };
  const roleGain = (role) => { const m = ROLE_MIX[role]; return m ? metro.volume * metro.levels[m.level] * m.trim : 0; };

  // Custom samples. The shell does the file dialog, the checks, the copy into its data folder and the reads
  // (src/metro-samples.js, IPC 'metro-sample'); this page names only the operation and the role, decodes the bytes
  // once into an AudioBuffer (the first 2 s) and plays it through the same graph as the built-ins. The UX test swaps
  // the bridge for its own (__metro.samples.setBridge), which also runs the launch-time load again.
  const SAMPLE_MAX_S = 2;
  const sampleBufs = {};   // role (accent | main | sub) → AudioBuffer
  const samples = { bridge: shellBridge && shellBridge.metroSample ? (op, role) => shellBridge.metroSample(op, role) : null };
  // Chromium decodes WAV, MP3, AAC/M4A, FLAC and Ogg (Vorbis, Opus) on every platform, but not AIFF: uncompressed
  // AIFF and AIFF-C (what Logic and GarageBand export) are read here. Big-endian PCM unless AIFF-C says 'sowt'
  // (little-endian) or 'fl32'/'fl64' (float); the sample rate is an 80-bit float. Returns null for anything else.
  function readAiff(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (o) => (o + 4 <= bytes.length ? String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]) : '');
    if (tag(0) !== 'FORM' || (tag(8) !== 'AIFF' && tag(8) !== 'AIFC')) return null;
    let ch = 0, frames = 0, bits = 0, rate = 0, comp = 'NONE', data = -1;
    for (let o = 12; o + 8 <= bytes.length;) {
      const id = tag(o), size = v.getUint32(o + 4), body = o + 8;
      if (id === 'COMM' && body + 18 <= bytes.length) {
        ch = v.getUint16(body); frames = v.getUint32(body + 2); bits = v.getUint16(body + 6);
        const exp = v.getUint16(body + 8) & 0x7fff;
        rate = (v.getUint32(body + 10) * 2 ** 32 + v.getUint32(body + 14)) * 2 ** (exp - 16383 - 63);
        if (tag(8) === 'AIFC' && size >= 22) comp = tag(body + 18);
      } else if (id === 'SSND' && body + 8 <= bytes.length) data = body + 8 + v.getUint32(body);
      o = body + size + (size & 1);
    }
    const float = comp === 'fl32' || comp === 'FL32' || comp === 'fl64' || comp === 'FL64';
    if (!['NONE', 'twos', 'sowt'].includes(comp) && !float) return null;
    const bps = float ? (comp.endsWith('64') ? 8 : 4) : Math.ceil(bits / 8);
    if (!ch || !rate || data < 0 || bps < 1 || bps > 8 || (!float && bps > 4)) return null;
    frames = Math.min(frames, Math.floor((bytes.length - data) / (bps * ch)), Math.ceil(rate * SAMPLE_MAX_S) + 1);
    if (frames < 1) return null;
    const buf = new AudioBuffer({ numberOfChannels: ch, length: frames, sampleRate: rate });
    const le = comp === 'sowt', scale = 2 ** (bps * 8 - 1);
    for (let c = 0; c < ch; c++) {
      const out = buf.getChannelData(c);
      for (let i = 0, o = data + c * bps; i < frames; i++, o += bps * ch) {
        if (float) { out[i] = bps === 8 ? v.getFloat64(o) : v.getFloat32(o); continue; }
        let x = 0;
        for (let b = 0; b < bps; b++) x = x * 256 + bytes[le ? o + bps - 1 - b : o + b];
        out[i] = (x >= scale ? x - 2 * scale : x) / scale;
      }
    }
    return buf;
  }
  // Bytes → AudioBuffer (throws when it isn't audio). An offline context: no output device needed at launch.
  async function decodeSample(bytes) {
    bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let buf = null;
    try { buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(bytes.slice().buffer); }
    catch { try { buf = readAiff(bytes); } catch { buf = null; } }
    if (!buf || !buf.length) throw new Error('not audio');
    return buf;
  }
  // What plays: mono (the channels averaged and peak-normalised to ~0.95, capped at +30 dB), the first 2 s, with a 5 ms fade where it was cut.
  const SAMPLE_PEAK = 0.95;
  const SAMPLE_MAX_GAIN = Math.pow(10, 30 / 20);   // +30 dB (~31.62x) so nearly silent noisy files are not over-boosted
  function prepSample(buf) {
    const max = Math.round(buf.sampleRate * SAMPLE_MAX_S), len = Math.min(buf.length, max), n = buf.numberOfChannels;
    const d = new Float32Array(len);
    for (let c = 0; c < n; c++) { const x = buf.getChannelData(c); for (let i = 0; i < len; i++) d[i] += x[i] / n; }
    let peak = 0;
    for (let i = 0; i < len; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; }
    if (peak > 1e-4) { const s = Math.min(SAMPLE_PEAK / peak, SAMPLE_MAX_GAIN); for (let i = 0; i < len; i++) d[i] *= s; }
    if (buf.length > max) { const fade = Math.min(len, Math.round(buf.sampleRate * 0.005)); for (let i = 0; i < fade; i++) d[len - 1 - i] *= i / fade; }
    const out = new AudioBuffer({ numberOfChannels: 1, length: len, sampleRate: buf.sampleRate });
    out.copyToChannel(d, 0);
    return out;
  }
  const sampleLabel = (role) => (SOUND_ROLES.find(([r]) => r === role) || [])[1] || role;
  // Settings → "Custom sample…": the shell's dialog, then decode, then the shell copies it. Resolves { ok } when set,
  // { canceled }, or { error } with the reason Settings shows under the rows (a refused file changes nothing).
  async function pickSample(role) {
    if (!samples.bridge) return { canceled: true };
    const r = await samples.bridge('pick', role).catch(() => null);
    if (!r || r.canceled) return { canceled: true };
    const refuse = (error) => { log('Metronome: ' + sampleLabel(role) + ': ' + error); return { error }; };
    if (r.error === 'size') return refuse('“' + r.name + '” is larger than 5 MB.');
    if (r.error || !r.bytes) return refuse('Couldn’t read “' + (r.name || 'the file') + '”.');
    let buf;
    try { buf = await decodeSample(r.bytes); }
    catch {
      samples.bridge('discard', role).catch(() => null);
      return refuse('“' + r.name + '” isn’t audio the metronome can play.');
    }
    const saved = await samples.bridge('save', role).catch(() => null);
    if (!saved || !saved.ok) return refuse('Couldn’t copy “' + r.name + '”.');
    sampleBufs[role] = prepSample(buf);
    metro.samples[role] = { name: r.name };
    saveMetro();
    log('Metronome: ' + sampleLabel(role) + ' plays ' + r.name + (buf.duration > SAMPLE_MAX_S ? ' (first 2 s)' : '') + '.');
    if (buf.duration > SAMPLE_MAX_S) toast('“' + r.name + '” is trimmed to its first 2 seconds.');
    return { ok: true };
  }
  // Back to the built-in sound (Reset, or a built-in picked from the menu): the shell deletes its copy.
  async function resetSample(role) {
    const had = !!metro.samples[role];
    delete metro.samples[role]; delete sampleBufs[role];
    saveMetro();
    if (had && samples.bridge) await samples.bridge('reset', role).catch(() => null);
  }
  // At launch: decode every stored sample once. A missing or unreadable one falls back to the built-in sound (the
  // setting goes back too, so the notice doesn't repeat) with one toast for all of them.
  async function loadSamples() {
    const lost = [];
    for (const [role] of SOUND_ROLES) {
      if (!metro.samples[role]) { delete sampleBufs[role]; continue; }
      try {
        const r = samples.bridge ? await samples.bridge('load', role) : null;
        if (!r || !r.bytes) throw new Error(r && r.error === 'size' ? 'too large' : 'missing');
        sampleBufs[role] = prepSample(await decodeSample(r.bytes));
      } catch (err) {
        log('Metronome: the custom ' + sampleLabel(role).toLowerCase() + ' sound (' + metro.samples[role].name + ') is ' + (err.message === 'not audio' ? 'unreadable' : err.message) + '; using ' + VOICES[metro.sounds[role]].name + '.');
        lost.push(role);
        await resetSample(role);
      }
    }
    if (lost.length) {
      const names = lost.map(sampleLabel);
      toast('Couldn\u2019t load the custom metronome sound' + (lost.length > 1 ? 's for ' + names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] + '; using the built-in ones.' : ' for ' + names[0] + '; using the built-in one.'));
    }
    return lost;
  }
  function playSample(buf, at, gain) {
    const src = audio.createBufferSource(); src.buffer = buf;
    const g = audio.createGain(); g.gain.value = gain;
    g.connect(voiceOut || audio.destination);
    src.connect(g); src.start(at);
    return src;
  }
  // The sound source for a role: { id, play(at, gain) }. The role's custom sample when there is one, otherwise its
  // built-in voice; both through the same context, so the output device and the scheduling are the same.
  function soundFor(role) {
    const m = ROLE_MIX[role];
    if (!m) return null;
    const buf = sampleBufs[m.sound];
    if (buf) return { id: 'sample', isSample: true, buffer: buf, play: (at, gain) => playSample(buf, at, gain) };
    const id = VOICES[metro.sounds[m.sound]] ? metro.sounds[m.sound] : 'click';
    return { id, isSample: false, accent: m.accent, play: (at, gain) => VOICES[id].play(at, m.accent, gain, m.pitch) };
  }
  // One click at `at`. Clicks don't overlap: the one still sounding is cut where this one starts (its own gain node
  // fades to 0 over 5 ms, a sample's source stops there), so long sounds never ring over each other. A muted or
  // silent event cuts nothing. Built-in voices saturate through createVoiceBus BEFORE role/volume gain so accent vs
  // normal, soft vs normal, and Levels sliders keep full dynamic contrast; custom samples bypass the drive cleanly.
  const CUT_S = 0.005;
  let sounding = null;   // { out, node, at, info }
  function click(at, role) {
    const src = soundFor(role), gain = roleGain(role);
    if (src) metro.lastVoice = src.id;
    if (!src || gain <= 0) return { gain, sound: src ? src.id : null, handle: null };
    if (sounding && at > sounding.at) {
      sounding.out.gain.setValueAtTime(1, at);
      sounding.out.gain.linearRampToValueAtTime(0, at + CUT_S);
      if (sounding.node) sounding.node.stop(at + CUT_S);
      if (sounding.info) sounding.info.cut = at + CUT_S;
    }
    const out = audio.createGain();
    out.connect(audio.destination);
    let node = null;
    if (src.isSample) {
      voiceOut = out;
      try { node = src.play(at, gain) || null; } finally { voiceOut = null; }
    } else {
      const bus = createVoiceBus(audio);
      const level = audio.createGain();
      level.gain.value = gain * (src.accent ? 1 : METRO_NORMAL_SCALE);
      bus.output.connect(level);
      level.connect(out);
      voiceOut = bus.input;
      try { node = src.play(at, 1) || null; } finally { voiceOut = null; }
    }
    sounding = { out, node, at, info: null };
    return { gain, sound: src.id, handle: sounding };
  }
  // Settings ▶: one click of that sound (accent | main | sub) at its level.
  function previewSound(role) { ensureAudio(); click(audio.currentTime + 0.03, role === 'accent' ? ROLE.ACCENT : role === 'sub' ? ROLE.SUB : ROLE.NORMAL); }

  // Scheduler state: the current bar's events (all layers merged, sorted) and a cursor (the time
  // and beat offset of the last scheduled point), so a tempo change applies from the next event.
  let barIdx = 0, barBeats = 4, barEvents = [], evI = 0, cursorAt = 0, cursorOff = 0;
  function planBar() {   // the start of a bar: the only place trainers change anything
    const layers = metroLayers();
    const s = normSetup(layers[0]);
    const m = barIdx - s.countIn;
    // Tempo trainer: one step toward the target at every `every`-th main bar (same rule as metroRampBpm,
    // applied to the current tempo so a hand-made change mid-ramp is respected).
    // Following the preset tempo, the steps start from it and go to the pedal live only (never into the preset).
    const cur = effectiveBpm();
    if (s.ramp.on && m > 0 && m % s.ramp.every === 0 && cur !== s.ramp.target) {
      setBpm(cur < s.ramp.target ? Math.min(s.ramp.target, cur + s.ramp.step) : Math.max(s.ramp.target, cur - s.ramp.step), 'trainer');
    }
    metro.countingIn = barIdx < s.countIn ? barIdx + 1 : 0;
    barBeats = s.beats;
    barEvents = layers.flatMap((layer, li) => {
      const k = s.beats / normSetup(layer).beats;   // a second layer spreads over the first one's bar
      return metroBarEvents(layer, barIdx).map(e => ({ ...e, offsetBeats: r6(e.offsetBeats * k), layer: li }));
    }).sort((a, b) => a.offsetBeats - b.offsetBeats || a.layer - b.layer);
    evI = 0; cursorOff = 0;
  }
  function metroTick() {
    const horizon = audio.currentTime + 0.12;
    for (let guard = 0; guard < 512; guard++) {
      const spb = 60 / effectiveBpm();
      if (evI >= barEvents.length) {
        const end = cursorAt + (barBeats - cursorOff) * spb;
        if (end >= horizon) return;
        cursorAt = end; barIdx++; planBar();
        continue;
      }
      const ev = barEvents[evI];
      const at = cursorAt + (ev.offsetBeats - cursorOff) * spb;
      if (at >= horizon) return;
      cursorAt = at; cursorOff = ev.offsetBeats; evI++;
      const { gain, sound, handle } = click(at, ev.role);
      const info = { bar: barIdx, countIn: metro.countingIn, offsetBeats: ev.offsetBeats, role: ev.role, layer: ev.layer, bpm: effectiveBpm(), gain: r6(gain), sound, at };
      if (handle) handle.info = info;
      metro.scheduled.push(info);
      if (metro.scheduled.length > 512) metro.scheduled.shift();
      if (ev.layer) continue;   // the indicator follows the first layer
      setTimeout(() => {
        if (!metro.running) return;
        const beat = Math.floor(ev.offsetBeats + 1e-9);
        if (ev.offsetBeats === beat) { metro.beat = beat; metro.sub = -1; metro.count++; }
        const s = normSetup(metroLayers()[0]);
        if (ev.offsetBeats !== beat) metro.sub = subOffsets(s.sub, s.swing).findIndex(o => Math.abs(beat + o - ev.offsetBeats) < 1e-4);
        metro.countingIn = info.countIn;
        metro.bar = info.countIn ? 0 : info.bar - s.countIn + 1;
        metro.gapRest = ev.role === ROLE.MUTE && s.gap.on && !info.countIn;
        renderMetroBeats();
      }, Math.max(0, (at - audio.currentTime) * 1000));
    }
  }
  function startMetro() {
    if (metro.running) return;
    if (typeof metro.onStart === 'function') { try { metro.onStart(); } catch { /* the hook's problem */ } }
    ensureAudio();
    metro.running = true; metro.beat = -1; metro.sub = -1; metro.count = 0; metro.bar = 0; metro.scheduled = []; sounding = null;
    metro.rampFrom = effectiveBpm();
    barIdx = 0; cursorAt = audio.currentTime + 0.05;
    planBar();
    metroTimer = setInterval(metroTick, 25);
    metroTick();
    renderMetro();
  }
  function stopMetro() {
    if (!metro.running) return;
    metro.running = false; clearInterval(metroTimer); metroTimer = null; metro.beat = -1; metro.sub = -1; metro.countingIn = 0; metro.gapRest = false;
    renderMetro();
  }
  // source: 'user' (overlay buttons, typing, slider, tap), 'settings' (the default tempo) or 'trainer'.
  // User and trainer changes go through the onTempoChange hook (the pedal write when following the preset
  // tempo); phase is 'live' while the slider moves, 'step' (−/+), 'tap' or 'commit' (typed, slider released).
  function setBpm(v, source = 'user', phase = 'commit') {
    metro.bpm = clamp(Math.round(Number(v) || metro.bpm), 30, 300);
    saveMetro(); renderMetro();
    if ((source === 'user' || source === 'trainer') && typeof metro.onTempoChange === 'function') { try { metro.onTempoChange(metro.bpm, source, phase); } catch { /* the hook's problem */ } }
  }
  function tapTempo() {
    const now = performance.now();
    if (metro.taps.length && now - metro.taps[metro.taps.length - 1] > 2500) metro.taps = [];
    metro.taps.push(now);
    if (metro.taps.length > 5) metro.taps.shift();
    if (metro.taps.length >= 2) {
      const gaps = metro.taps.slice(1).map((t, i) => t - metro.taps[i]);
      setBpm(60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length), 'user', 'tap');
    }
  }
  function toggleMetro() {
    metro.open = !metro.open;
    if (metro.open) { metro.mode = metro.opensIn; metro.tab = pedalTabAvailable() ? 'pedal' : 'computer'; }
    else { stopMetro(); if (pop && pop.classList.contains('levels-pop')) closePopover(); }
    renderMetro();
    if (metro.open) (metro.tab === 'pedal' && pedalUI ? pedalUI.tabs.querySelector('[data-v="pedal"]') : $('metroStart')).focus();
  }
  function setMetroMode(mode) {
    if (mode === metro.mode) return;
    const was = metro.running;
    if (was) stopMetro();
    metro.mode = mode === 'advanced' ? 'advanced' : 'simple';
    if (pop && pop.classList.contains('levels-pop')) closePopover();
    renderMetro();
    if (was) startMetro();
  }
  // Advanced setup edits. Live while running: the next bar picks them up.
  function updateAdv(patch) {
    metro.adv = normSetup(Object.assign({}, metro.adv, patch));
    saveMetro(); renderMetro();
  }
  function applyPattern(id) {
    const p = METRO_PATTERNS.find(x => x.id === id);
    if (p) updateAdv({ beats: p.beats, note: p.note, pattern: patternCells(p) });
  }
  function setAdvBeats(n) {
    n = clamp(Math.round(Number(n) || 4), 1, 16);
    updateAdv({ beats: n, pattern: Array.from({ length: n }, (_, i) => metro.adv.pattern[i] || (i ? ROLE.NORMAL : ROLE.ACCENT)) });
  }
  function cycleCell(i) {
    const pattern = metro.adv.pattern.slice();
    pattern[i] = CELL_CYCLE[(CELL_CYCLE.indexOf(pattern[i]) + 1) % CELL_CYCLE.length];
    updateAdv({ pattern });
  }
  function setLevel(k, v) { metro.levels[k] = clamp(Number(v), 0, 1); saveMetro(); }

  function renderMetroBeats() {
    const box = $('metroBeats');
    if (metro.mode !== 'advanced') {
      if (box.dataset.sig !== 'simple' + metro.beats) {
        box.dataset.sig = 'simple' + metro.beats;
        box.replaceChildren(...Array.from({ length: metro.beats }, (_, i) => el('span', { class: i === 0 ? 'accent' : '' })));
      }
      [...box.children].forEach((d, i) => d.classList.toggle('on', metro.running && i === metro.beat));
      return;
    }
    // Advanced: one pip per beat (styled by its role), smaller pips for the subdivisions.
    const s = metro.adv, nSub = subOffsets(s.sub, 0).length;
    const sig = 'adv' + s.pattern.join() + '|' + nSub;
    if (box.dataset.sig !== sig) {
      box.dataset.sig = sig;
      box.replaceChildren(...s.pattern.map((role) => el('span', { class: 'pipgrp' },
        el('span', { class: 'pip ' + role }), ...Array.from({ length: nSub }, () => el('span', { class: 'subpip' })))));
    }
    box.classList.toggle('resting', metro.running && metro.gapRest);
    [...box.children].forEach((g, i) => {
      const here = metro.running && i === metro.beat;
      g.firstChild.classList.toggle('on', here && metro.sub < 0);
      [...g.children].slice(1).forEach((d, j) => d.classList.toggle('on', here && metro.sub === j));
    });
    const st = $('metroStatus');
    st.textContent = !metro.running ? (s.countIn ? 'Count-in ' + s.countIn + (s.countIn > 1 ? ' bars' : ' bar') : 'Bar –')
      : metro.countingIn ? 'Count-in ' + metro.countingIn + ' / ' + s.countIn
      : 'Bar ' + Math.max(1, metro.bar) + (metro.gapRest ? ' · rest' : '');
    $('metroSig').textContent = s.beats + '/' + s.note + (s.sub > 1 ? ' · ' + SUB_WORD[s.sub] : '');
  }
  const SUB_WORD = { 2: 'eighths', 3: 'triplets', 4: 'sixteenths' };

  // The advanced controls, built once and updated by renderMetro.
  let advUI = null;
  function numInput(fk, label, min, max, onSet) {
    const i = el('input', { class: 'num', type: 'number', min: String(min), max: String(max), step: '1', 'aria-label': label, dataset: { fk } });
    i.addEventListener('change', () => onSet(clamp(Math.round(Number(i.value) || min), min, max)));
    i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); i.blur(); } e.stopPropagation(); });
    return i;
  }
  // − value + as one bordered field around a number input; the buttons step it and fire its change event.
  function stepper(input) {
    const step = (d) => {
      const v = clamp(Math.round(Number(input.value) || 0) + d, Number(input.min), Number(input.max));
      input.value = String(v); input.dispatchEvent(new Event('change'));
    };
    const name = input.getAttribute('aria-label') || '';
    return el('div', { class: 'stepper' },
      el('button', { type: 'button', tabindex: '-1', 'aria-label': 'Less: ' + name, onclick: () => step(-1) }, '−'), input,
      el('button', { type: 'button', tabindex: '-1', 'aria-label': 'More: ' + name, onclick: () => step(1) }, '+'));
  }
  function segGroup(fk, label, items, onPick) {
    return el('div', { class: 'seg', role: 'group', 'aria-label': label },
      items.map(([v, text]) => el('button', { dataset: { fk: fk + '-' + v, v: String(v) }, onclick: () => onPick(v) }, text)));
  }
  const syncSeg = (seg, v) => [...seg.children].forEach(b => { const on = b.dataset.v === String(v); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  const syncSwitch = (b, on) => { b.classList.toggle('on', !!on); b.setAttribute('aria-checked', String(!!on)); };
  function buildMetroAdv() {
    const u = {};
    u.beats = numInput('metro-adv-beats', 'Beats per bar', 1, 16, (v) => setAdvBeats(v));
    u.note = segGroup('metro-note', 'Note value', [[4, '4'], [8, '8'], [16, '16']], (v) => updateAdv({ note: v }));
    u.note.dataset.fk = 'metro-note';
    u.pattern = el('select', { class: 'select', 'aria-label': 'Pattern', dataset: { fk: 'metro-pattern' }, onchange: (e) => applyPattern(e.target.value) },
      METRO_PATTERNS.map(p => el('option', { value: p.id }, p.name)), el('option', { value: 'custom', disabled: true }, 'Custom'));
    u.cells = el('div', { class: 'metro-cells', role: 'group', 'aria-label': 'Accent pattern' });
    u.sub = segGroup('metro-sub', 'Subdivision', [[1, 'None'], [2, '2'], [3, '3'], [4, '4']], (v) => updateAdv({ sub: v }));
    u.swing = el('input', { type: 'range', min: '0', max: '100', step: '5', 'aria-label': 'Swing', dataset: { fk: 'metro-swing' } });
    u.swing.addEventListener('input', () => updateAdv({ swing: Number(u.swing.value) }));
    u.swingVal = el('span', { class: 'metro-val' });
    u.countIn = segGroup('metro-countin', 'Count-in', [[0, 'Off'], [1, '1 bar'], [2, '2 bars']], (v) => updateAdv({ countIn: v }));
    u.rampOn = toggleSwitch('metro-ramp', 'Tempo trainer', metro.adv.ramp.on, (v) => updateAdv({ ramp: { ...metro.adv.ramp, on: v } }));
    u.rampTarget = numInput('metro-ramp-target', 'Target tempo', 30, 300, (v) => updateAdv({ ramp: { ...metro.adv.ramp, target: v } }));
    u.rampStep = numInput('metro-ramp-step', 'BPM per step', 1, 50, (v) => updateAdv({ ramp: { ...metro.adv.ramp, step: v } }));
    u.rampEvery = numInput('metro-ramp-every', 'Bars per step', 1, 64, (v) => updateAdv({ ramp: { ...metro.adv.ramp, every: v } }));
    u.gapOn = toggleSwitch('metro-gap', 'Gap trainer', metro.adv.gap.on, (v) => updateAdv({ gap: { ...metro.adv.gap, on: v } }));
    u.gapPlay = numInput('metro-gap-play', 'Bars to play', 1, 64, (v) => updateAdv({ gap: { ...metro.adv.gap, play: v } }));
    u.gapMute = numInput('metro-gap-mute', 'Bars to rest', 1, 64, (v) => updateAdv({ gap: { ...metro.adv.gap, mute: v } }));
    // One 3-column grid: Beats / Note value / Pattern, the accent cells across, Subdivision / Swing / Count-in.
    // The two trainer sentences share one grid too, so their words and steppers line up.
    const field = (title, ...kids) => el('div', { class: 'metro-field' }, el('h4', {}, ...[title].flat()), ...kids);
    const word = (t, cls) => el('span', { class: 'metro-word' + (cls ? ' ' + cls : ''), text: t });
    u.rampWord = word('bars', 'last');
    u.gapWord = word('bars, repeat', 'last');
    u.rampRow = el('div', { class: 'metro-trow' }, u.rampOn, word('to'), stepper(u.rampTarget), word('BPM, +'), stepper(u.rampStep), word('every'), stepper(u.rampEvery), u.rampWord);
    u.gapRow = el('div', { class: 'metro-trow' }, u.gapOn, word('play'), stepper(u.gapPlay), word('mute'), stepper(u.gapMute), u.gapWord);
    $('metroAdv').replaceChildren(
      el('div', { class: 'metro-grid' },
        field('Beats', stepper(u.beats)),
        field('Note value', u.note),
        field('Pattern', u.pattern),
        el('div', { class: 'metro-field wide' }, el('h4', {}, 'Accents', el('span', { class: 'metro-hint', text: 'Click a beat to cycle accent, normal, soft, mute' })), u.cells),
        field('Subdivision', u.sub),
        field(['Swing', u.swingVal], u.swing),
        field('Count-in', u.countIn)),
      el('div', { class: 'metro-trainers' }, u.rampRow, u.gapRow));
    return u;
  }
  function renderMetroAdv() {
    if (!advUI) advUI = buildMetroAdv();
    const u = advUI, s = metro.adv;
    u.beats.value = String(s.beats);
    syncSeg(u.note, s.note);
    const p = patternOf(s);
    u.pattern.value = p ? p.id : 'custom';
    if (u.cells.dataset.sig !== s.pattern.join()) {
      u.cells.dataset.sig = s.pattern.join();
      const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.fk : null;
      u.cells.replaceChildren(...s.pattern.map((role, i) => el('button', {
        class: 'metro-cell ' + role, dataset: { fk: 'metro-cell-' + i }, title: 'Beat ' + (i + 1) + ': ' + CELL_NAME[role] + ' (click to change)',
        'aria-label': 'Beat ' + (i + 1) + ', ' + CELL_NAME[role], onclick: () => cycleCell(i),
      }, el('span', { class: 'n', text: String(i + 1) }), el('span', { class: 'r', text: CELL_NAME[role] }))));
      if (focused && /^metro-cell-/.test(focused)) { const f = u.cells.querySelector('[data-fk="' + focused + '"]'); if (f) f.focus(); }
    }
    syncSeg(u.sub, s.sub);
    const swingable = s.sub === 2 || s.sub === 4;
    u.swing.disabled = !swingable;
    if (document.activeElement !== u.swing) u.swing.value = String(s.swing);
    u.swingVal.textContent = swingable ? s.swing + ' %' : 'for 2 and 4';
    syncSeg(u.countIn, s.countIn);
    syncSwitch(u.rampOn, s.ramp.on);
    syncSwitch(u.gapOn, s.gap.on);
    for (const [i, v] of [[u.rampTarget, s.ramp.target], [u.rampStep, s.ramp.step], [u.rampEvery, s.ramp.every], [u.gapPlay, s.gap.play], [u.gapMute, s.gap.mute]]) {
      if (document.activeElement !== i) i.value = String(v);
    }
    u.rampRow.classList.toggle('off', !s.ramp.on);
    u.gapRow.classList.toggle('off', !s.gap.on);
    u.rampWord.textContent = s.ramp.every === 1 ? 'bar' : 'bars';
    u.gapWord.textContent = s.gap.mute === 1 ? 'bar, repeat' : 'bars, repeat';
  }
  // Range fill: the track paints the accent up to --p (set from the value; see ui.css).
  const rangeFill = (r) => { const lo = Number(r.min) || 0, hi = Number(r.max) || 100; r.style.setProperty('--p', ((Number(r.value) - lo) / (hi - lo || 1)) * 100 + '%'); };
  document.addEventListener('input', (e) => { if (e.target.matches && e.target.matches('.metro input[type=range], .lvl-row input[type=range]')) rangeFill(e.target); });
  function renderMetro() {
    const o = $('metroOverlay');
    const adv = metro.mode === 'advanced';
    o.hidden = !metro.open;
    o.classList.toggle('running', metro.running);
    o.classList.toggle('adv', adv);
    syncSeg($('metroMode'), metro.mode);
    $('metroAdv').hidden = !adv;
    $('metroStatus').hidden = !adv;
    $('metroLevels').hidden = !adv;
    $('metroBeatsLbl').hidden = adv;
    const ramp = $('metroRamp');
    ramp.hidden = !(adv && metro.adv.ramp.on);
    ramp.textContent = metro.running ? 'ramping ' + metro.rampFrom + ' → ' + metro.adv.ramp.target : 'ramps ' + effectiveBpm() + ' → ' + metro.adv.ramp.target;
    if (adv) renderMetroAdv();
    if (document.activeElement !== $('metroBpm')) $('metroBpm').value = String(effectiveBpm());
    $('metroBeatsSel').value = String(metro.beats);
    $('metroVol').value = String(metro.volume);
    $('metroVolVal').textContent = Math.round(metro.volume * 100) + ' %';
    if (document.activeElement !== $('metroTempo')) $('metroTempo').value = String(effectiveBpm());
    $('metroFollow').hidden = !(metro.tempoFollowsPreset && metro.presetTempo);
    $('metroStart').replaceChildren(metro.running ? 'Stop ' : 'Start ', el('kbd', { text: 'Space' }));
    $('metroStart').className = 'btn' + (metro.running ? '' : ' primary');
    $('metroBtn').classList.toggle('on', metro.open);
    const sel = $('metroOut');
    const want = [{ id: '', label: 'System default' }, ...metro.outputs];
    if ([...sel.options].map(o => o.value + '|' + o.textContent).join(';') !== want.map(o => o.id + '|' + o.label).join(';')) {
      sel.replaceChildren(...want.map(o => el('option', { value: o.id, text: o.label })));
    }
    sel.value = metro.outputs.some(o => o.id === metro.output) ? metro.output : '';
    $('metroOverlay').querySelectorAll('input[type=range]').forEach(rangeFill);
    renderMetroBeats();
    renderMetroTabs();
  }
  // Three independent level sliders (also in Settings → Metronome). `fkPrefix` keeps the test ids apart.
  function levelSliders(fkPrefix, after) {
    return [['accent', 'Accent'], ['main', 'Main ticks'], ['sub', 'Subdivisions']].map(([k, label]) => {
      const val = el('span', { class: 'metro-val', text: Math.round(metro.levels[k] * 100) + ' %' });
      const r = el('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(metro.levels[k]), 'aria-label': label + ' level', dataset: { fk: fkPrefix + k } });
      rangeFill(r);
      r.addEventListener('input', () => { setLevel(k, r.value); val.textContent = Math.round(metro.levels[k] * 100) + ' %'; if (after) after(); });
      return { k, label, r, val };
    });
  }
  function openLevels(anchor) {
    if (pop) { const was = pop.classList.contains('levels-pop'); closePopover(); if (was) return; }
    const rows = levelSliders('lvl-');
    pop = el('div', { class: 'pop levels-pop', role: 'dialog', 'aria-label': 'Metronome levels' },
      el('div', { class: 'pop-group', text: 'Levels' }),
      ...rows.map(x => el('label', { class: 'lvl-row' }, el('span', { text: x.label }), x.r, x.val)),
      el('p', { class: 'metro-hint', text: 'Each multiplies the overall Volume.' }));
    document.body.append(pop);
    const r = anchor.getBoundingClientRect(), h = pop.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - h.width - 8)) + 'px';
    pop.style.top = Math.max(8, r.top - h.height - 6 < 8 ? r.bottom + 6 : r.top - h.height - 6) + 'px';
    rows[0].r.focus();
  }
  $('metroBtn').addEventListener('click', toggleMetro);
  $('metroClose').addEventListener('click', toggleMetro);
  $('metroOverlay').addEventListener('click', (e) => { if (e.target === e.currentTarget) toggleMetro(); });
  $('metroMode').addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) setMetroMode(b.dataset.mode); });
  $('metroLevels').addEventListener('click', (e) => openLevels(e.currentTarget));
  $('metroStart').addEventListener('click', () => (metro.running ? stopMetro() : startMetro()));
  $('metroTap').addEventListener('click', tapTempo);
  $('metroUp').addEventListener('click', (e) => setBpm(effectiveBpm() + (e.shiftKey ? 10 : 1), 'user', 'step'));
  $('metroDown').addEventListener('click', (e) => setBpm(effectiveBpm() - (e.shiftKey ? 10 : 1), 'user', 'step'));
  $('metroBpm').addEventListener('change', (e) => setBpm(e.target.value));
  $('metroBpm').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setBpm(e.target.value); e.target.blur(); } e.stopPropagation(); });
  $('metroBeatsSel').addEventListener('change', (e) => { metro.beats = clamp(Math.round(Number(e.target.value)) || 4, 1, 7); saveMetro(); renderMetro(); });
  $('metroBeatsSel').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } e.stopPropagation(); });
  $('metroBeatsLbl').querySelectorAll('button[data-d]').forEach(b => b.addEventListener('click', () => {
    const i = $('metroBeatsSel'); i.value = String(clamp(metro.beats + Number(b.dataset.d), 1, 7)); i.dispatchEvent(new Event('change'));
  }));
  // While it follows the preset, a drag of the slider belongs to the preset it was begun on.
  let slidFor;
  const slid = (value, phase) => {
    if (slidFor === undefined) slidFor = NanoLive.presetToken();
    const mine = !metro.tempoFollowsPreset || NanoLive.presetToken() === slidFor;
    if (phase === 'commit') slidFor = undefined;
    if (mine) setBpm(value, 'user', phase); else renderMetro();
  };
  $('metroTempo').addEventListener('input', (e) => slid(e.target.value, 'live'));
  $('metroTempo').addEventListener('change', (e) => slid(e.target.value, 'commit'));
  $('metroVol').addEventListener('input', (e) => { metro.volume = Number(e.target.value); $('metroVolVal').textContent = Math.round(metro.volume * 100) + ' %'; saveMetro(); });
  $('metroOut').addEventListener('pointerdown', async () => { if (!metro.outputs.length || metro.outputs.some(o => /^Output \d+$/.test(o.label))) { await listOutputs(true); renderMetro(); } });
  $('metroOut').addEventListener('change', (e) => { metro.output = e.target.value; saveMetro(); applyOutput(); });
  listOutputs(false).then(renderMetro);
  async function renderVoiceOffline(id, { accent = false, vol = 1, pitch = 1, duration = 0.25, sampleRate = 48000, useBus = true } = {}) {
    const v = VOICES[id];
    if (!v) throw new Error('unknown voice: ' + id);
    const ctx = new OfflineAudioContext(1, Math.round(sampleRate * duration), sampleRate);
    const prevAudio = audio, prevOut = voiceOut, prevNoise = noiseBuf;
    try {
      audio = ctx; noiseBuf = null;
      if (useBus) {
        const bus = createVoiceBus(ctx);
        const level = ctx.createGain();
        level.gain.value = vol * (accent ? 1 : METRO_NORMAL_SCALE);
        bus.output.connect(level);
        level.connect(ctx.destination);
        voiceOut = bus.input;
        v.play(0, accent, 1, pitch);
      } else {
        voiceOut = ctx.destination;
        v.play(0, accent, vol, pitch);
      }
    } finally {
      audio = prevAudio; voiceOut = prevOut; noiseBuf = prevNoise;
    }
    return ctx.startRendering();
  }
  window.__metro = {
    state: metro, start: startMetro, stop: stopMetro, tap: tapTempo, setBpm, setMode: setMetroMode, listOutputs, VOICES, VOICE_IDS, ROLE_MIX,
    VOICE_DRIVE: METRO_VOICE_DRIVE, NORMAL_SCALE: METRO_NORMAL_SCALE, MASTER_LIMIT: METRO_MASTER_LIMIT, SAMPLE_PEAK, SAMPLE_MAX_GAIN,
    prepSample, createVoiceBus, softClipCurve, renderVoiceOffline,
    ROLE, PATTERNS: METRO_PATTERNS, patternCells, barEvents: metroBarEvents, rampBpm: metroRampBpm, normSetup, effectiveBpm, soundFor, roleGain,
    // Custom samples: the decoded buffers, the AIFF reader, and the test's bridge (setting it runs the launch-time load).
    samples: { buffers: sampleBufs, decode: decodeSample, readAiff, setBridge: (b) => { samples.bridge = b; return loadSamples(); } },
  };
  if (samples.bridge) loadSamples();
  ui.metroBarEvents = metroBarEvents;   // the pure event generator, for tests (window.__ui)

  // ------------------------------------------------------------------ preset tempo
  // Type 145 (phone-app trace 2026-10-09, docs/INVESTIGATION.md §9): body {3: scope, 4: 0, 5: bpm (f32), 6: 0}.
  // Scope 1 sets the running tempo (the pedal follows, the preset stays clean); scope 0 writes it into the
  // preset (the pedal answers 115 dirty, and a normal Save stores it as state-dump field 56). Like the official
  // app: scope 1 while the value moves, one scope 0 with the final value. Field 4 is always 0 (4:1 showed up
  // with the app's tap pad and is unverified); an rx with 4:1 is read like 4:0. The pedal echoes
  // {1:1 3:1 5:bpm} after a live write and sends it unsolicited when the tempo changes on the pedal.
  const TEMPO_MSG = 145;
  // NanOS 2.3+ (docs/HANDOFF-NANOS-2.3.md, "Pedal tempo and metronome"): the pedal clamps the tempo to 40–240 and
  // keeps decimals. Older firmware keeps 1.2.3's frames, timing and 30–300 range byte for byte.
  function fwAtLeast23() { const m = /^(\d+)\.(\d+)/.exec(state.firmware || ''); return Boolean(m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 3))); }
  function tempo23() { return Boolean(state.connected && fwAtLeast23()); }
  const clampTempo = (v) => (tempo23() ? Math.round(clamp(Number(v), METRO_BPM[0], METRO_BPM[1]) * 10) / 10 : clamp(Math.round(Number(v)), 30, 300));
  const fmtTempo = (v) => (Number.isInteger(Number(v)) ? String(Number(v)) : Number(v).toFixed(1));
  const f32 = (raw) => new DataView(Uint8Array.from(raw).buffer).getFloat32(0, true);
  // scope 1 = live, 0 = into the preset; no bpm = a query (the echo carries the current value).
  const tempoFrame = (scope, bpm) => buildFrame([0x18, scope, 0x20, 0x00, ...(bpm == null ? [] : [0x2D, ...float32LE(bpm)]), 0x30, 0x00], TEMPO_MSG);
  // ≥ 2.3: TempoScreenMessage. Short = fields 3–6 (screen active, tempoIsGlobal, tempo, external clock sent as 0);
  // whole = 3–11, also the metronome (volume dB f32, muted, time signature, note, sound); close = {3:0} alone.
  const tempoWholeFrame = (bpm, global, s) => buildFrame([0x18, 0x01, 0x20, global ? 1 : 0, 0x2D, ...float32LE(bpm), 0x30, 0x00,
    0x3D, ...float32LE(s.volume), 0x40, s.muted ? 1 : 0, 0x48, s.timeSig, 0x50, s.note, 0x58, s.sound], TEMPO_MSG);
  const tempoCloseFrame = () => buildFrame([0x18, 0x00], TEMPO_MSG);
  // state.presetTempo is the preset's tempo: what it has, or what was asked for while its edit (NanoLive.edits 'tempo') is
  // open. live: what the pedal only plays before 2.3 (a trainer step, a tap on the pedal), null when that is the same.
  const tempo = { lastLive: null, live: null, commitTimer: null, taps: [], ctl: null, dragging: false };
  const shownTempo = () => (tempo.live !== null ? tempo.live : state.presetTempo);

  // The pedal metronome (≥ 2.3). The pedal never reports these settings, so the editor keeps its own copy
  // (localStorage "pedalMetronome") and sends it whole when the user changes one of them.
  const PM_KEY = 'pedalMetronome';
  var pm = { muted: true, volume: 0, timeSig: 2, note: 0, sound: 0 };
  try {
    const s = JSON.parse(localStorage.getItem(PM_KEY) || '{}');
    if (typeof s.muted === 'boolean') pm.muted = s.muted;
    if (Number.isFinite(s.volume)) pm.volume = clamp(Math.round(s.volume * 2) / 2, METRO_VOL[0], METRO_VOL[1]);
    if (METRO_TIME_SIGS[s.timeSig] !== undefined) pm.timeSig = s.timeSig;
    if (METRO_NOTES[s.note] !== undefined) pm.note = s.note;
    if (METRO_SOUNDS[s.sound] !== undefined) pm.sound = s.sound;
  } catch { /* defaults */ }
  const savePm = () => { try { localStorage.setItem(PM_KEY, JSON.stringify(pm)); } catch { /* fine */ } };

  // The tempo screen on ≥ 2.3. The pedal ignores the tempo in the first 3:1 after a close (it only opens the screen
  // and answers {1:1 3:1 5:bpm}) and in a 3:0, so every change is: open (a short frame with the pedal's current
  // tempo and mode) → the answer or 300 ms → the writes (last value wins, ≥ 120 ms apart) → {3:0} once settled (or
  // when the Pedal tab closes) → a state read (edited flag, the pedal's clamped tempo).
  // state: closed | opening | open. pedalBpm / pedalGlobal: what the pedal has; global: the mode to write.
  var scr = { state: 'closed', want: null, openTimer: null, sendTimer: null, closeTimer: null, readTimer: null, lastSentAt: 0,
    held: false, later: false, closeWhenOpen: false, opened: null, openResolve: null, link: null,
    pedalBpm: null, pedalGlobal: false, global: false, extClock: false,
    closeWrite: null, closedAt: 0, readSince: 0 };   // readSince: when the state answer read now was asked for, or earlier
  const TEMPO_GAP = 120, TEMPO_OPEN_WAIT = 300, TEMPO_REREAD = 300;
  const modeName = (g) => (g ? 'global' : 'preset');
  // A new connection (or a demo restart) starts with the screen closed.
  function tempoLink() { if (scr.link !== state.c304) { resetScreen(); scr.link = state.c304; } }
  function resetScreen() {
    for (const t of ['openTimer', 'sendTimer', 'closeTimer', 'readTimer']) { clearTimeout(scr[t]); scr[t] = null; }
    scr.state = 'closed'; scr.want = null; scr.closeWhenOpen = false; scr.later = false; scr.openWrite = null;
    scr.closeWrite = null; scr.closedAt = 0;
    NanoLive.edits.done('tempo');
    const r = scr.openResolve; scr.openResolve = null; scr.opened = null; if (r) r();
  }
  function tempoSend() {
    if (!tempo23()) return;
    tempoLink();
    // Every frame carries the tempo. Until the new preset was read that is the last one's, so a metronome setting waits.
    if (!NanoLive.presetSettled()) { scr.later = true; NanoLive.edits.begin('tempo'); return; }
    scr.want = true;
    NanoLive.edits.begin('tempo', flushTempo);   // open until writeTempoNow() has written it
    clearTimeout(scr.closeTimer); scr.closeTimer = null;
    clearTimeout(scr.readTimer); scr.readTimer = null;
    if (scr.state === 'closed') openScreen();
    else if (scr.state === 'open') pumpTempo();
  }
  const metroLabel = () => 'metronome ' + (pm.muted ? 'off' : 'on ' + pm.volume.toFixed(1) + ' dB') + ', ' + METRO_TIME_SIGS[pm.timeSig] + ', ' + METRO_NOTES[pm.note] + ', ' + METRO_SOUNDS[pm.sound];
  function openScreen() {
    const bpm = Number(scr.pedalBpm) > 0 ? scr.pedalBpm : (Number(state.presetTempo) > 0 ? state.presetTempo : 120);
    scr.state = 'opening'; scr.closeWhenOpen = false;
    scr.opened = new Promise((r) => { scr.openResolve = r; });
    scr.openWrite = writeC304('Tempo screen open (' + fmtTempo(bpm) + ' BPM, ' + modeName(scr.pedalGlobal) + ', ' + metroLabel() + ')', tempoWholeFrame(bpm, scr.pedalGlobal, pm), 'tempo23-open');
    scr.openTimer = setTimeout(() => screenOpened('no answer in ' + TEMPO_OPEN_WAIT + ' ms'), TEMPO_OPEN_WAIT);
  }
  function screenOpened(why) {
    if (scr.state !== 'opening') return;
    clearTimeout(scr.openTimer); scr.openTimer = null;
    scr.state = 'open';
    if (why) log('Tempo screen: ' + why + ', writing anyway');
    const r = scr.openResolve; scr.openResolve = null; scr.opened = null;
    if (!state.connected) resetScreen();
    else if (scr.closeWhenOpen) { scr.closeWhenOpen = false; closeScreen(); }
    else pumpTempo();
    if (r) r();
  }
  function writeTempoNow() {
    const w = scr.want; scr.want = null;
    const bpm = Number(state.presetTempo) > 0 ? state.presetTempo : scr.pedalBpm;
    if (!w || !state.connected || !(Number(bpm) > 0)) { NanoLive.edits.done('tempo'); return; }
    scr.lastSentAt = Date.now();
    scr.pedalBpm = bpm; scr.pedalGlobal = scr.global;
    const opened = scr.openWrite;
    void writeC304('Tempo ' + fmtTempo(bpm) + ' BPM (' + modeName(scr.global) + '), ' + metroLabel(), tempoWholeFrame(bpm, scr.global, pm), 'tempo23')
      .then(async (ok) => { if (ok && opened && !(await opened)) NanoLive.edits.fail('tempo'); });   // the pedal took this one for the opening and ignored its tempo
  }
  function pumpTempo() {
    if (scr.state !== 'open' || !scr.want || scr.sendTimer) return;
    const wait = scr.lastSentAt + TEMPO_GAP - Date.now();
    if (wait > 0) { scr.sendTimer = setTimeout(() => { scr.sendTimer = null; pumpTempo(); }, wait); return; }
    writeTempoNow();
  }
  // Closes once the change has settled; never while the Pedal tab holds the screen open.
  function closeScreenSoon(ms) {
    if (scr.held || scr.state === 'closed') return;
    clearTimeout(scr.closeTimer);
    scr.closeTimer = setTimeout(() => { scr.closeTimer = null; closeScreen(); }, ms);
  }
  // The pending write goes out first, then {3:0}, then the state read.
  function closeScreen({ reread = true } = {}) {
    clearTimeout(scr.closeTimer); scr.closeTimer = null;
    if (scr.state === 'closed') return;
    if (scr.state === 'opening') { scr.closeWhenOpen = true; return; }
    clearTimeout(scr.sendTimer); scr.sendTimer = null;
    writeTempoNow();
    scr.state = 'closed'; scr.openWrite = null;
    if (!state.connected) return;
    // A state asked for before the pedal took this still says "open". Until then, none asked for is later.
    scr.closedAt = Infinity;
    const closing = scr.closeWrite = writeC304('Tempo screen close', tempoCloseFrame(), 'tempo23-close');
    void closing.then(() => { if (scr.closeWrite === closing) scr.closedAt = Date.now(); });
    if (reread) scr.readTimer = setTimeout(() => { scr.readTimer = null; if (state.connected && scr.state === 'closed') requestCurrentPresetState(); }, TEMPO_REREAD);
  }
  // A preset change: pending tempo writes belong to the old preset. Drop them and close the screen (no state read:
  // the preset change reads the state anyway).
  function abandonTempo() {
    if (!fwAtLeast23()) return;
    scr.want = null;
    NanoLive.edits.done('tempo');
    clearTimeout(scr.sendTimer); scr.sendTimer = null;
    clearTimeout(scr.readTimer); scr.readTimer = null;
    if (scr.state === 'open') closeScreen({ reread: false });
    else if (scr.state === 'opening') scr.closeWhenOpen = true;
  }
  // An answer doesn't say which request it is for: it may be the oldest one's that is still to come (`at`).
  const coreAnswered = fxReads.answered;
  fxReads.answered = (kind = 'state', ...rest) => { scr.readSince = fxReads.kinds[kind].at; return coreAnswered(kind, ...rest); };
  // What a preset change (here or on the pedal) ends: everything begun for the last preset's tempo.
  function dropTempoEdits() {
    cancelTempoCommit();
    tempo.lastLive = null; tempo.live = null; tempo.taps = []; tempo.dragging = false;
    abandonTempo();
  }
  // (An abandoned screen still opening only waits to be closed.)
  const tempoBusy = () => Boolean(scr.want || scr.sendTimer || scr.closeTimer || (scr.state === 'opening' && !scr.closeWhenOpen) || tempo.dragging || (scr.state !== 'closed' && Date.now() - scr.lastSentAt < 500));
  // The pedal's Global | Preset switch: a short frame with the new mode, then close and re-read.
  function setTempoMode(global) {
    if (!tempo23() || scr.extClock || Boolean(global) === scr.global || presetUnreadRefuses()) return;
    scr.global = Boolean(global);
    tempoSend();
    if (!scr.held) closeScreen();
    tempoChanged();
  }

  // Everything that shows the tempo: the inspector field and the metronome when it follows the preset.
  function tempoChanged() {
    metro.presetTempo = state.connected && Number(shownTempo()) > 0 ? shownTempo() : null;
    renderTempo();
    if (metro.open) renderMetro();
  }
  function cancelTempoCommit() { clearTimeout(tempo.commitTimer); tempo.commitTimer = null; }
  // keepCommit: a tempo-trainer step leaves a pending commit of the user's own change alone.
  // False when nothing was changed because the preset has not been read yet (a step would start from the last one's).
  function tempoLive(v, keepCommit = false) {
    if (!state.connected) return false;
    if (!NanoLive.presetSettled()) { if (!keepCommit) presetUnreadRefuses(); return false; }
    if (tempo23()) {
      const bpm = clampTempo(v);
      if (scr.extClock || !Number.isFinite(bpm)) { tempoChanged(); return; }
      state.presetTempo = bpm;
      tempoSend();
      tempoChanged();
      return true;
    }
    const bpm = clampTempo(v);
    if (!keepCommit) cancelTempoCommit();
    if (keepCommit) tempo.live = bpm === state.presetTempo ? null : bpm;   // the trainer's: played, never the preset's
    else {
      state.presetTempo = bpm; tempo.lastLive = bpm; tempo.live = null;
      NanoLive.edits.begin('tempo', flushTempo);   // open until tempoCommit() writes it into the preset
    }
    writeC304('Live tempo ' + bpm + ' BPM', tempoFrame(1, bpm), 'tempo-live');
    tempoChanged();
    return true;
  }
  // One scope-0 write with the final value. A typed value goes out live first so the pedal plays it at once.
  // ≥ 2.3: the value is written (open → answer → write) and the screen closes at once.
  // settling: the steps went out live already, and what plays since then (the trainer) goes on.
  function tempoCommit(v, settling = false) {
    if (!state.connected || presetUnreadRefuses()) return;
    if (tempo23()) {
      const bpm = clampTempo(v);
      if (scr.extClock || !Number.isFinite(bpm)) { tempoChanged(); return; }
      tempoLink();
      const pending = scr.state !== 'closed' || scr.want;
      if (bpm === state.presetTempo && !pending && !NanoLive.edits.open('tempo')) { tempoChanged(); return; }   // nothing changed
      state.presetTempo = bpm;
      if (bpm !== scr.pedalBpm || scr.want || scr.state === 'closed') tempoSend();
      if (!scr.held) closeScreen();
      tempoChanged();
      return;
    }
    const bpm = clampTempo(v);
    const pending = tempo.commitTimer !== null || tempo.lastLive !== null;
    cancelTempoCommit();
    if (bpm === state.presetTempo && !pending && tempo.live === null && !NanoLive.edits.open('tempo')) { tempoChanged(); return; }   // nothing changed
    if (!settling && (tempo.lastLive !== bpm || tempo.live !== null)) { writeC304('Live tempo ' + bpm + ' BPM', tempoFrame(1, bpm), 'tempo-live'); tempo.live = null; }
    tempo.lastLive = null;
    state.presetTempo = bpm;
    writeC304('Preset tempo ' + bpm + ' BPM', tempoFrame(0, bpm));
    tempoChanged();
  }
  function tempoCommitSoon(ms) {
    if (tempo23()) { closeScreenSoon(ms); return; }
    cancelTempoCommit(); tempo.commitTimer = setTimeout(() => { tempo.commitTimer = null; tempoCommit(state.presetTempo, true); }, ms);
  }
  // Commit delays, the same in the native editor: −/+, arrows and scrubbing settle after 0.8 s, Tap after 2.6 s
  // (time for more taps), metronome changes when following the preset tempo after 1.5 s.
  const COMMIT_STEP = 800, COMMIT_TAP = 2600, COMMIT_METRO = 1500;
  // −/+ (and arrow keys): live at once, committed when the steps settle (or at Enter / Save).
  function tempoStep(v) { if (tempoLive(v) !== false) tempoCommitSoon(COMMIT_STEP); }
  function tempoTap() {
    if (tempo23() && scr.extClock) return;
    const now = performance.now();
    if (tempo.taps.length && now - tempo.taps[tempo.taps.length - 1] > 2500) tempo.taps = [];
    tempo.taps.push(now);
    if (tempo.taps.length > 5) tempo.taps.shift();
    if (tempo.taps.length < 2) return;
    const gaps = tempo.taps.slice(1).map((t, i) => t - tempo.taps[i]);
    if (tempoLive(60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length)) !== false) tempoCommitSoon(COMMIT_TAP);
  }
  // Save right after a step: commit first so the saved preset carries the tempo (the official app does the same).
  // ≥ 2.3: the pending write goes out and the screen closes before the save frame (waiting for the open if needed).
  async function flushTempo() {
    if (!tempo23()) { if (NanoLive.edits.waiting('tempo')) tempoCommit(state.presetTempo, true); return; }
    tempoLink();
    if (scr.state === 'opening') { scr.closeWhenOpen = true; const p = scr.opened; if (p) await p; }
    else closeScreen();
  }
  // Before the pedal is told to drop the sound on screen: what is still settling is written to it first, so what the pedal
  // plays and what it has are the same, whatever it answers. False (and the user is told) when that did not work: then
  // `undone`, and the pedal is read again.
  async function settleTempo(undone) {
    const link = ui.links, until = Date.now() + 3000, token = NanoLive.presetToken();
    while (link === ui.links && state.connected && NanoLive.edits.pending('tempo') && Date.now() < until) {
      await flushTempo();
      await waitUntil(() => !NanoLive.edits.pending('tempo') || NanoLive.edits.waiting('tempo'), 1000);
    }
    if (link !== ui.links || token !== NanoLive.presetToken() || !NanoLive.edits.open('tempo')) return true;   // (what follows looks at the first two itself)
    recoverEdits();
    toast('The tempo did not reach the pedal, so ' + undone + '. The editor reads the pedal again.');
    render();
    return false;
  }
  // State dump field 56 (f32): the preset's stored tempo.
  // ≥ 2.3 also: 55 tempoIsGlobal, 61 externalMidiClockRunning (24, the firmware, is read before this).
  function tempoFromDump(fields) {
    const num = (n) => (fields[n] && fields[n][0] && fields[n][0].wire === 0 ? fields[n][0].value : 0);
    const e = fields[56] && fields[56][0];
    if (tempo23()) {
      tempoLink();
      // (A metronome setting that waited for this read is no tempo edit: it goes out with the tempo read here.)
      const busy = tempoBusy() || (!scr.later && NanoLive.edits.newerThan(state.stateAskedAt, 'tempo'));
      scr.extClock = Boolean(num(61));
      if (!busy) scr.global = scr.pedalGlobal = Boolean(num(55));
      // 60 tempoScreenActive: with no write in flight, the pedal's word on the screen wins (closed: the next write
      // opens it again first; open: the next write needs no open). An "open" from before the last close isn't believed:
      // the pedal would ignore the next tempo. Opening a screen that is open does no harm.
      if (!busy && !scr.readTimer) {
        const open = Boolean(num(60));
        if (!open && scr.state === 'open') { clearTimeout(scr.closeTimer); scr.closeTimer = null; scr.state = 'closed'; log('Tempo screen: the pedal reports it closed'); }
        else if (open && scr.state === 'closed' && scr.readSince > scr.closedAt) { scr.state = 'open'; log('Tempo screen: the pedal reports it open'); }
      }
      if (e && e.wire === 5 && !busy) {
        const v = f32(e.raw);
        if (v >= 20 && v <= 400) { state.presetTempo = clampTempo(v); scr.pedalBpm = state.presetTempo; NanoLive.edits.seen(key => key === 'tempo', state.stateAskedAt); }
      }
      tempoChanged();
      return;
    }
    scr.extClock = false; scr.global = scr.pedalGlobal = false;
    if (!e || e.wire !== 5) return;
    const v = f32(e.raw);
    if (!(v >= 20 && v <= 400)) return;
    // The stored tempo, from a read that doesn't know the step or tap still settling here: that one stays. (After a change
    // of preset the edit is gone, and this is the new one's tempo.)
    if (NanoLive.edits.newerThan(state.stateAskedAt, 'tempo')) return;
    cancelTempoCommit(); tempo.lastLive = null; tempo.live = null;
    NanoLive.edits.seen(key => key === 'tempo', state.stateAskedAt);
    state.presetTempo = clampTempo(v);
    tempoChanged();
  }
  // rx 145 {1:1 3:1 [4:1] 5:bpm}: the echo of a live write, or the tempo changed on the pedal (tap on footswitch I).
  function tempoFromReport(d) {
    const f = parseProtoFields(d.slice(2, d.length - 4));
    const e = f[5] && f[5][0];
    if (!e || e.wire !== 5) return;
    const v = f32(e.raw);
    if (!(v >= 20 && v <= 400)) return;
    if (tempo23()) {
      tempoLink();
      if (scr.state === 'opening') { screenOpened(); return; }   // the answer to the open: the tempo it had before
      if (tempoBusy()) return;   // an echo of our own writes
      const bpm = clampTempo(v);
      scr.pedalBpm = bpm;
      if (bpm === state.presetTempo) return;
      log('Pedal tempo: ' + fmtTempo(bpm) + ' BPM');
      NanoLive.edits.movedOnPedal();   // Save stores the tempo the pedal plays
      state.presetTempo = bpm;
      tempoChanged();
      return;
    }
    const bpm = clampTempo(v);
    if (bpm === shownTempo()) return;
    if (tempo.commitTimer !== null || tempo.dragging) return;   // an echo of our own writes while the user is still changing it
    log('Pedal tempo: ' + bpm + ' BPM');   // shown (and followed by the metronome), not written into the preset
    tempo.lastLive = null;
    tempo.live = bpm === state.presetTempo ? null : bpm;
    tempoChanged();
  }
  const coreOnC305ForTempo = window.onC305;
  window.onC305 = function (event, ...rest) {
    try {
      const v = event && event.target && event.target.value;
      const d = v && v.buffer ? new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength || v.buffer.byteLength) : null;
      const type = d ? frameType(d) : null;
      if (type === TEMPO_MSG) { log('RX C305: ' + hex(d)); tempoFromReport(d); return; }
      if (type === MSG.SetPresetSlotsRequest) { picks++; dropTempoEdits(); }   // preset changed on the pedal
    } catch { /* fall through to the core */ }
    return coreOnC305ForTempo.apply(this, [event, ...rest]);
  };

  // Live reports from the pedal (knobs, footswitch bypasses, the expression pedal) are applied in pro/live-sync.js.
  // The UI's part: a bypass click the pedal hasn't confirmed yet wins over an older report, and a local edit of an
  // expression target stays until the pedal moves again.
  NanoLive.hooks.keepLocalBypass = (key, enabled) => {
    const pending = ui.pendingBypassTargets.get(key);
    const held = !!pending && pending.token === NanoLive.presetToken() && pending.on !== enabled;
    if (held) NanoLive.edits.movedOnPedal();   // an older report, or pressed on the pedal since: a save may not have it
    return held;
  };
  NanoLive.hooks.expressionMoved = () => ui.expressionLocalOverrides.clear();
  NanoLive.hooks.stateRead = () => {
    // Asked for after the assignment or the move went out, and certainly the answer to that (fxReads tells them apart).
    if ((ui.slotsLost || ui.presetUnknown) && fxReads.settled === fxReads.change) { ui.slotsLost = ui.presetUnknown = false; ui.sideSig = ''; render(); }
    // A pedal metronome setting that waited for this preset's tempo (taken from the same read, a moment later).
    if (scr.later && NanoLive.presetSettled()) setTimeout(() => {
      if (!scr.later) return;
      scr.later = false;
      tempoSend();
      if (!scr.held) closeScreenSoon(COMMIT_STEP);
    }, 0);
  };
  NanoLive.hooks.afterExpression = () => restoreExpressionLocalOverrides();

  function clearPendingIRSlotTarget(target = ui.pendingIRSlotTarget) {
    if (!target) return;
    clearTimeout(target.timer);
    if (ui.pendingIRSlotTarget === target) ui.pendingIRSlotTarget = null;
  }

  function holdIRSlotTargetForPreview() {
    const target = ui.pendingIRSlotTarget;
    if (!target) return;
    target.holdForPreviewStop = true;
    clearTimeout(target.timer);
    target.timer = null;
  }

  function releaseIRSlotTargetWhenPreviewFails() {
    const target = ui.pendingIRSlotTarget;
    if (!target || !target.holdForPreviewStop || irAudition.active) return;
    target.holdForPreviewStop = false;
    target.timer = setTimeout(() => settlePendingIRSlotTarget(target), 2500);
  }

  function settleIRSlotTargetAfterPreview() {
    const target = ui.pendingIRSlotTarget;
    if (!target || !target.holdForPreviewStop) return;
    if (target.preset !== Number(state.selectedPreset)) {
      clearPendingIRSlotTarget(target);
      return;
    }
    state.cabIR.fromLibrary = false;
    state.cabIR.on = target.slot > 0;
    state.cabIR.selectedSlot = target.slot;
    state.cabIR.stateSlot = target.slot;
    if (target.slot > 0) state.cabIR.lastActiveSlot = target.slot;
    if (target.currentIR) state.currentIR = { ...target.currentIR };
    clearPendingIRSlotTarget(target);
    render();
  }

  function settlePendingIRSlotTarget(target) {
    if (ui.pendingIRSlotTarget !== target) return;
    clearPendingIRSlotTarget(target);
    render();
  }

  function beginExpressionBoundary() {
    ui.clearOverridesOnRead = true;
    ui.expressionLocalOverrides.clear();
    ui.pendingBypassTargets.clear();
    ui.bypassWriteGeneration++;
    clearPendingIRSlotTarget();
  }

  // A preset change on the pedal (footswitch): local edits, unconfirmed clicks and auditions belong to the old preset.
  const coreOnC305ForPresetChange = window.onC305;
  window.onC305 = function (event, ...rest) {
    const d = NanoLive.exactBytes(event);
    if (d && frameType(d) === MSG.SetPresetSlotsRequest) { beginExpressionBoundary(); endAuditionsAfterPedalPresetChange(); }
    return coreOnC305ForPresetChange.apply(this, [event, ...rest]);
  };

  // Edits on their way to the pedal. Its dirty report (115) comes after an edit lands, so a prompt right after an
  // edit would see a clean preset: an edit write queued or in flight, or sent less than 300 ms ago with no 115 since,
  // counts as unsaved for the "Save changes to …?" prompts (isDirtyNow). The mark in the header stays the pedal's.
  // An edit that is not on the pedal yet, or did not reach it, counts for the same reason (NanoLive.edits).
  const editWrites = { lastSentAt: 0, lastReportAt: 0 };
  // While an assistant's edit runs: the outcome of every edit write it makes (true = the pedal took it).
  let trackedWrites = null;
  function trackEditWrites() { const list = trackedWrites = []; return () => { trackedWrites = null; return Promise.all(list); }; }
  const coreWriteC304 = window.writeC304;
  window.writeC304 = function (label, payload) {
    // One that failed because the link is gone is reported once the disconnect is known: the pedal may have it, so whoever
    // waits for it must not take it for refused.
    if (!NanoLive.editKey(payload, arguments[2])) return coreWriteC304.apply(this, arguments).then((ok) => (ok || !writeFailPending ? ok : new Promise(r => setTimeout(() => r(ok), 0))));
    // A cab value set here is known from now on; unless the pedal doesn't take it: what it has then isn't known either.
    const cabValue = frameType(payload) === 94 ? CAB_PARAMS[payload[2]] : null;
    if (cabValue) cabTone.note([cabValue]);
    const written = coreWriteC304.apply(this, arguments).then((ok) => {
      if (ok) editWrites.lastSentAt = Date.now();
      return ok;
    });
    if (trackedWrites) trackedWrites.push(written);
    return written;
  };
  const coreTypedForDirty = window.handleTypedMessage;
  window.handleTypedMessage = function (data) {
    if (frameType(data) === MSG.PresetDirtyStateChanged) editWrites.lastReportAt = Date.now();
    return coreTypedForDirty.apply(this, arguments);
  };
  const editPending = () => NanoLive.edits.open() || (editWrites.lastSentAt > editWrites.lastReportAt && Date.now() - editWrites.lastSentAt < 300);
  NanoLive.hooks.editsPending = editPending;

  // A preset switch drops unsaved edits on the pedal, a pending tempo commit included.
  const coreSelectPreset = window.selectPreset;
  window.selectPreset = function () {
    picks++;
    dropTempoEdits();
    beginExpressionBoundary();
    return coreSelectPreset.apply(this, arguments);
  };

  // What is typed into a tempo field belongs to the preset it was begun on, and only what was typed is sent: Return in a
  // field nobody typed into commits the running steps, not the text, which may be the last preset's.
  function bindTempoField(input) {
    let typedFor = null;
    input.addEventListener('input', () => { if (typedFor === null) typedFor = NanoLive.presetToken(); });
    return {
      enter() {
        if (typedFor === null) { if (Number(state.presetTempo) > 0 && (tempo.live === null || NanoLive.edits.open('tempo'))) tempoCommit(state.presetTempo, true); return; }
        if (input.value.trim() && this.mine()) tempoCommit(input.value);
      },
      leave() {
        if (typedFor === null) return;
        const v = Number(input.value);
        if (input.value.trim() && Number.isFinite(v) && this.mine() && (clampTempo(v) !== state.presetTempo || tempo.live !== null)) tempoCommit(v);
      },
      mine() {
        const token = typedFor;
        typedFor = null;
        if (token === NanoLive.presetToken()) return true;
        toast('The pedal went to another preset, so the tempo was not changed.');
        return false;
      },
      forget() { typedFor = null; },
    };
  }
  // The Tempo field in the inspector's top row: −/+ (Shift ×10), typeable, Tap. Built once and moved into each
  // inspector head, so it keeps focus and a half-typed value across renders.
  function tempoControl() {
    if (tempo.ctl) return tempo.ctl.root;
    const input = el('input', { class: 'tempo-num', type: 'text', inputmode: 'numeric', maxlength: '3', spellcheck: 'false', 'aria-label': 'Preset tempo (BPM)', dataset: { fk: 'tempo-bpm' } });
    const typed = bindTempoField(input);
    const stepBy = (d) => tempoStep((Number(shownTempo()) || 120) + d);
    const btn = (fk, label, d, text) => el('button', { type: 'button', tabindex: '-1', 'aria-label': label, title: label + ' (Shift: ' + (d > 0 ? '+' : '−') + '10)', dataset: { fk }, onclick: (e) => stepBy(e.shiftKey ? d * 10 : d) }, text);
    const down = btn('tempo-down', 'Slower', -1, '−'), up = btn('tempo-up', 'Faster', 1, '+');
    const tap = el('button', { type: 'button', class: 'btn small tempo-tap', title: 'Tap the tempo (two taps or more)', dataset: { fk: 'tempo-tap' }, onclick: tempoTap }, 'Tap');
    // ≥ 2.3: the pedal's Global | Preset switch, and the note while an external MIDI clock sets the tempo.
    const scope = tempoScopeSeg('tempo-scope');
    const clock = el('span', { class: 'tempo-clock', text: 'Following MIDI clock', dataset: { fk: 'tempo-clock' }, hidden: true });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); typed.enter(); input.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); typed.forget(); input.value = ''; input.blur(); renderTempo(); }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); stepBy((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1)); }
    });
    input.addEventListener('change', () => typed.leave());
    input.addEventListener('blur', () => { renderTempo(); render(); });
    // Drag sideways on the TEMPO label to scrub: 1 BPM per 4 px (Shift: per 16 px), live, committed after it settles.
    const lbl = el('span', { class: 'tempo-lbl', text: 'Tempo', title: 'Drag sideways to change the tempo', dataset: { fk: 'tempo-scrub' } });
    lbl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !state.connected || (tempo23() && scr.extClock) || presetUnreadRefuses()) return;
      e.preventDefault();
      const preset = NanoLive.presetToken(), mine = () => NanoLive.presetToken() === preset;
      const x0 = e.clientX, from = Number(shownTempo()) || 120;
      let moved = false;
      tempo.dragging = true;
      document.body.style.cursor = 'ew-resize';
      const move = (ev) => {
        const v = clampTempo(from + Math.trunc((ev.clientX - x0) / (ev.shiftKey ? 16 : 4)));
        if (v === shownTempo() || !mine()) return;
        moved = true; tempoLive(v);
      };
      const up = () => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
        tempo.dragging = false;
        document.body.style.cursor = '';
        if (moved && mine()) tempoCommitSoon(COMMIT_STEP);
      };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
    });
    const root = el('div', { class: 'tempo-ctl', title: keyLabel('The preset\u2019s tempo (delay and modulation sync follow it). Save (\u2318S) stores it.') },
      lbl,
      el('div', { class: 'stepper tempo-stepper' }, down, input, up),
      el('span', { class: 'tempo-unit', text: 'BPM' }), tap, scope, clock);
    tempo.ctl = { root, input, down, up, tap, scope, clock };
    renderTempo();
    return root;
  }
  const tempoFocused = () => Boolean(tempo.ctl && document.activeElement === tempo.ctl.input);
  function renderTempo() {
    if (metro.open && pedalUI) renderMetroTabs();   // a connection change adds or removes the Pedal tab
    const c = tempo.ctl;
    if (!c) return;
    const on = state.connected;
    const known = on && Number(shownTempo()) > 0;
    const v23 = tempo23(), locked = v23 && scr.extClock;
    if (document.activeElement !== c.input) c.input.value = known ? fmtTempo(shownTempo()) : '';
    c.input.placeholder = '–';
    c.input.maxLength = v23 ? 5 : 3;
    c.input.inputMode = v23 ? 'decimal' : 'numeric';
    for (const b of [c.input, c.down, c.up, c.tap]) b.disabled = !on;
    for (const b of [c.down, c.up, c.tap]) if (locked) b.disabled = true;
    c.input.readOnly = locked;
    c.root.classList.toggle('off', !on);
    c.root.classList.toggle('locked', locked);
    c.scope.hidden = !v23;
    syncTempoScope(c.scope);
    c.clock.hidden = !locked;
  }
  // Global | Preset, as a small segmented control (inspector and Pedal tab).
  function tempoScopeSeg(fk) {
    const seg = el('div', { class: 'seg tempo-scope', role: 'group', 'aria-label': 'Tempo scope', dataset: { fk },
      title: 'Global: one tempo for all presets. Preset: each preset keeps its own (saved with the preset).' },
      el('button', { type: 'button', tabindex: '-1', dataset: { fk: fk + '-global', v: 'global' }, onclick: () => setTempoMode(true) }, 'Global'),
      el('button', { type: 'button', tabindex: '-1', dataset: { fk: fk + '-preset', v: 'preset' }, onclick: () => setTempoMode(false) }, 'Preset'));
    return seg;
  }
  function syncTempoScope(seg) {
    syncSeg(seg, scr.global ? 'global' : 'preset');
    const locked = !tempo23() || scr.extClock;
    for (const b of seg.children) b.disabled = locked;
    seg.classList.toggle('locked', locked);
  }

  // Settings → Metronome → "Follow the preset tempo": the metronome plays the preset's tempo, and changing the
  // metronome's tempo writes it to the pedal (live while it moves, into the preset on commit).
  metro.tempoFollowsPreset = Boolean(pref.get('metroFollowsPreset', false));
  function setFollowPreset(v) { metro.tempoFollowsPreset = !!v; pref.set('metroFollowsPreset', metro.tempoFollowsPreset); tempoChanged(); renderMetro(); }
  // Every metronome change goes live at once and is committed 1.5 s after the last one; trainer steps stay live.
  metro.onTempoChange = (bpm, source) => {
    if (!metro.tempoFollowsPreset || !state.connected) return;
    if (source === 'trainer') { tempoLive(bpm, true); if (tempo23()) closeScreenSoon(COMMIT_METRO); return; }
    if (source !== 'user') return;
    if (tempoLive(bpm) !== false) tempoCommitSoon(COMMIT_METRO);
  };
  window.__tempo = { state: tempo, frame: tempoFrame, live: tempoLive, commit: tempoCommit, tap: tempoTap, setFollow: setFollowPreset,
    screen: scr, pedalMetro: pm, wholeFrame: tempoWholeFrame, closeFrame: tempoCloseFrame, setMode: setTempoMode, flush: flushTempo };

  // ------------------------------------------------------------------ metronome window: Pedal | Computer (≥ 2.3)
  // Pedal = the pedal's own metronome (the controls of the app's Tempo screen); Computer = the metronome above.
  // The Pedal tab exists only with a pedal on firmware ≥ 2.3 and is then where the window opens. Opening the window
  // or the tab sends nothing; while the tab shows, the tempo screen stays open once a write opened it.
  var pedalUI = null;
  function pedalTabAvailable() { return tempo23(); }
  const fmtDb = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + fmtTempo(Math.abs(v)) + ' dB';
  function buildPedalTab() {
    const u = {};
    const stepBy = (d) => tempoStep((Number(state.presetTempo) || 120) + d);
    u.down = el('button', { type: 'button', class: 'btn metro-step', 'aria-label': 'Slower', title: 'Slower (−1, hold Shift for −10)', dataset: { fk: 'pmetro-down' }, onclick: (e) => stepBy(e.shiftKey ? -10 : -1) }, '−');
    u.up = el('button', { type: 'button', class: 'btn metro-step', 'aria-label': 'Faster', title: 'Faster (+1, hold Shift for +10)', dataset: { fk: 'pmetro-up' }, onclick: (e) => stepBy(e.shiftKey ? 10 : 1) }, '+');
    u.bpm = el('input', { type: 'text', inputmode: 'decimal', maxlength: '5', spellcheck: 'false', 'aria-label': 'Pedal tempo (BPM)', dataset: { fk: 'pmetro-bpm' } });
    const typed = bindTempoField(u.bpm);
    u.bpm.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); typed.enter(); u.bpm.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); typed.forget(); u.bpm.value = ''; u.bpm.blur(); }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); stepBy((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1)); }
    });
    u.bpm.addEventListener('change', () => typed.leave());
    u.bpm.addEventListener('blur', () => renderPedalTab());
    u.clock = el('span', { class: 'metro-follow', text: 'Following MIDI clock', dataset: { fk: 'pmetro-clock' }, hidden: true });
    u.scope = tempoScopeSeg('pmetro-scope');
    u.on = toggleSwitch('pmetro-on', 'On', !pm.muted, (v) => setPedalMetro({ muted: !v }));
    u.vol = el('input', { type: 'range', min: String(METRO_VOL[0]), max: String(METRO_VOL[1]), step: '0.5', 'aria-label': 'Pedal metronome volume', dataset: { fk: 'pmetro-vol' } });
    u.vol.addEventListener('input', () => setPedalMetro({ volume: clamp(Number(u.vol.value), METRO_VOL[0], METRO_VOL[1]) }));
    u.volVal = el('span', { class: 'metro-val' });
    u.sound = segGroup('pmetro-sound', 'Sound', METRO_SOUNDS.map((t, i) => [i, t]), (v) => setPedalMetro({ sound: v }));
    u.sig = el('select', { class: 'select', 'aria-label': 'Time signature', dataset: { fk: 'pmetro-sig' }, onchange: (e) => setPedalMetro({ timeSig: Number(e.target.value) }) },
      METRO_TIME_SIGS.map((t, i) => el('option', { value: String(i) }, t)));
    u.note = segGroup('pmetro-note', 'Subdivision', METRO_NOTES.map((t, i) => [i, t]), (v) => setPedalMetro({ note: v }));
    u.tap = el('button', { type: 'button', class: 'btn', title: 'Tap the tempo (T)', dataset: { fk: 'pmetro-tap' }, onclick: tempoTap }, 'Tap tempo');
    u.close = el('button', { type: 'button', class: 'btn ghost', dataset: { fk: 'pmetro-close' }, onclick: toggleMetro }, 'Close ', el('kbd', { text: 'Esc' }));
    const field = (title, ...kids) => el('div', { class: 'metro-field' }, el('h4', {}, ...[title].flat()), ...kids);
    u.root = el('div', { class: 'metro-pedal', id: 'metroPedal', hidden: true },
      el('div', { class: 'metro-bpm' }, u.down, u.bpm, u.up),
      el('div', { class: 'metro-sub' }, el('span', { text: 'BPM' }), u.clock),
      el('div', { class: 'pmetro-scope' }, u.scope),
      el('div', { class: 'pmetro-grid' },
        field('Metronome', u.on),
        field(['Volume', u.volVal], u.vol),
        field('Sound', u.sound),
        field('Subdivision', u.note),
        field('Time signature', u.sig)),
      el('div', { class: 'tuner-row metro-foot' }, u.tap, u.close),
      el('p', { class: 'note metro-note', text: 'The pedal doesn’t report these settings, so they show what this editor last sent; a tempo change sends them along.' }));
    u.tabs = el('div', { class: 'seg metro-tabs', id: 'metroTabs', role: 'group', 'aria-label': 'Which metronome', hidden: true },
      el('button', { type: 'button', dataset: { fk: 'metro-tab-pedal', v: 'pedal' }, title: 'The pedal’s metronome, on its outputs', onclick: () => setMetroTab('pedal') }, 'Pedal'),
      el('button', { type: 'button', dataset: { fk: 'metro-tab-computer', v: 'computer' }, title: 'This computer’s metronome', onclick: () => setMetroTab('computer') }, 'Computer'));
    const card = $('metroOverlay').querySelector('.tuner-card'), head = card.querySelector('.metro-head');
    head.querySelector('.metro-title').after(u.tabs);
    card.append(u.root);   // after the computer metronome's own elements (hidden while the Pedal tab shows)
    return u;
  }
  function setMetroTab(t) {
    const want = t === 'pedal' && pedalTabAvailable() ? 'pedal' : 'computer';
    if (want === metro.tab) return;
    metro.tab = want;
    renderMetro();
  }
  // Called by renderMetro: the tab bar, which tab shows, and the hold on the tempo screen.
  function renderMetroTabs() {
    if (!scr || !pm) return;   // renderMetro before this block ran
    if (!pedalUI) pedalUI = buildPedalTab();
    const avail = pedalTabAvailable();
    if (!avail && metro.tab === 'pedal') metro.tab = 'computer';
    const pedal = metro.open && metro.tab === 'pedal';
    $('metroOverlay').classList.toggle('pedal-tab', pedal);
    pedalUI.tabs.hidden = !avail;
    syncSeg(pedalUI.tabs, metro.tab);
    pedalUI.root.hidden = !pedal;
    if (pedal) { scr.held = true; renderPedalTab(); }
    else if (scr.held) { scr.held = false; closeScreen(); }
  }
  function renderPedalTab() {
    const u = pedalUI;
    if (!u || u.root.hidden) return;
    const locked = scr.extClock;
    if (document.activeElement !== u.bpm) u.bpm.value = Number(state.presetTempo) > 0 ? fmtTempo(state.presetTempo) : '';
    u.bpm.readOnly = locked;
    for (const b of [u.down, u.up, u.tap]) b.disabled = locked;
    u.clock.hidden = !locked;
    syncTempoScope(u.scope);
    syncSwitch(u.on, !pm.muted);
    u.vol.value = String(pm.volume);
    rangeFill(u.vol);
    u.volVal.textContent = fmtDb(pm.volume);
    syncSeg(u.sound, pm.sound);
    u.sig.value = String(pm.timeSig);
    syncSeg(u.note, pm.note);
  }
  // A Pedal-tab control: the editor's copy changes and goes to the pedal whole. One click at a time: switching the
  // pedal metronome on stops this computer's.
  function setPedalMetro(patch) {
    Object.assign(pm, patch); savePm();
    if (patch.muted === false && metro.running) stopMetro();
    if (tempo23()) { tempoSend(); if (!scr.held) closeScreenSoon(COMMIT_STEP); }
    if (metro.open) renderMetro();
  }
  function togglePedalMetro() { setPedalMetro({ muted: !pm.muted }); }
  // … and starting this computer's metronome mutes the pedal's, if the editor's copy says it is on.
  metro.onStart = () => { if (tempo23() && !pm.muted) setPedalMetro({ muted: true }); };
  window.__pedalMetro = { settings: pm, set: setPedalMetro, toggle: togglePedalMetro, setTab: setMetroTab, available: pedalTabAvailable };

  // ------------------------------------------------------------------ pedal library
  let irLibraryQuery = '';
  async function ensureLibrary() {
    if (state.library.loaded) return true;
    requestLibraryContent();
    const t0 = Date.now();
    while (!state.library.loaded && Date.now() - t0 < 6000) await new Promise(r => setTimeout(r, 100));
    return state.library.loaded;
  }

  function applyIRLibrarySearch(root) {
    const query = irLibraryQuery.trim().toLowerCase();
    let visible = 0;
    root.querySelectorAll('.cab-library-group').forEach(group => {
      let groupVisible = 0;
      group.querySelectorAll('.library-row').forEach(row => {
        const match = !query || row.dataset.search.includes(query);
        row.hidden = !match;
        if (match) groupVisible++;
      });
      group.hidden = groupVisible === 0;
      visible += groupVisible;
    });
    const empty = root.querySelector('.library-empty');
    if (empty) {
      const loaded = state.library.loaded;
      empty.hidden = loaded && visible > 0;
      if (!loaded) empty.textContent = state.connected ? 'Reading the pedal library…' : 'Connect your Nano Cortex to read its library.';
      else if (query) empty.textContent = 'Nothing matches “' + irLibraryQuery.trim() + '”.';
      else empty.textContent = 'No cabs or IRs are available in the pedal library.';
    }
  }

  // Built again only when the library or an audition changed (the inspector redraws on every report). The query is
  // applied to the rows in place, so typing never rebuilds it; the same input keeps its focus and caret.
  let irLibraryCache = { sig: '', node: null };
  function irLibrarySection() {
    const lib = state.library;
    const sig = JSON.stringify([state.connected, lib.loaded, ui.uploading, ui.previewBusy,
      irAudition.busy, irAudition.stopping, irAudition.active && [irAudition.active.kind, irAudition.active.index],
      irAudition.pending && [irAudition.pending.kind, irAudition.pending.index],
      ...['irFactory', 'irUser'].map(k => (lib[k] || []).map(x => x.index + ':' + x.name).join('|'))]);
    if (irLibraryCache.node && irLibraryCache.sig === sig) return irLibraryCache.node;
    const old = irLibraryCache.node && irLibraryCache.node.querySelector('.cab-library-search');
    const caret = old && document.activeElement === old ? [old.selectionStart, old.selectionEnd] : null;
    const root = el('div', { class: 'cab-library-content' });
    irLibraryCache = { sig, node: root };
    const search = el('input', {
      class: 'search cab-library-search', type: 'search', placeholder: 'Search cabs and IRs', dataset: { fk: 'cab-lib-search' },
      'aria-label': 'Search cabs and IRs', autocomplete: 'off', spellcheck: 'false', value: irLibraryQuery,
      oninput: (e) => { irLibraryQuery = e.currentTarget.value; applyIRLibrarySearch(root); },
    });
    const groups = [
      ['irFactory', 'Factory cabs', state.library.irFactory || []],
      ['irUser', 'Your IRs', state.library.irUser || []],
    ];
    const list = el('div', { class: 'cab-library-groups' });
    for (const [kind, label, items] of groups) {
      if (!items.length) continue;
      const grid = el('div', { class: 'library-grid' });
      for (const item of items) {
        const details = [label, item.type, item.instrument, item.author, NanoText.captureDescription(item.description), ...(item.tags || [])].filter(Boolean).join(' · ');
        const isActive = () => Boolean(irAudition.active && irAudition.active.kind === kind && irAudition.active.index === item.index);
        const isPending = () => Boolean(irAudition.pending && irAudition.pending.kind === kind && irAudition.pending.index === item.index);
        const row = el('div', {
          class: 'library-row' + (isActive() ? ' previewing' : ''),
          dataset: { search: [item.name, details].join(' ').toLowerCase() },
          title: details || item.name,
          oncontextmenu: (e) => contextMenu(e, [
            {
              label: isActive() ? 'Stop preview' : 'Preview',
              disabled: !state.connected || !state.library.loaded || ui.uploading || ui.previewBusy || irAudition.busy,
              action: () => isActive() ? stopIRPreview() : startIRPreview({ kind, index: item.index, name: item.name }),
            },
            {
              label: 'Load into slot…',
              disabled: !state.connected || !state.library.loaded || ui.uploading,
              action: () => loadFromLibrary('cab', { kind, index: item.index, name: item.name }),
            },
            ...(kind === 'irUser' ? ['-', {
              label: 'Delete…', danger: true,
              disabled: !state.connected || !state.library.loaded || ui.uploading || ui.previewBusy || irAudition.busy,
              action: () => deleteLibraryIR({ ...item, kind }),
            }] : []),
          ]),
        });
        const pick = el('button', {
          class: 'library-item', type: 'button', disabled: !state.connected || !state.library.loaded,
          'aria-label': 'Choose a slot for ' + item.name,
          onclick: () => loadFromLibrary('cab', { kind, index: item.index, name: item.name }),
        }, el('span', { text: item.name }));
        const previewIcon = sv('svg', { class: 'library-preview-icon', viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
        previewIcon.append(isActive()
          ? sv('path', { d: 'M4 3h8v10H4z', fill: 'currentColor' })
          : sv('path', { d: 'M5 3v10l8-5z', fill: 'currentColor' }));
        const preview = el('button', {
          class: 'library-preview' + (isActive() ? ' playing' : ''), type: 'button',
          disabled: !state.connected || !state.library.loaded || irAudition.busy,
          'aria-pressed': String(isActive()),
          'aria-label': isActive() ? 'Stop preview of ' + item.name : 'Preview ' + item.name,
          title: isPending() ? 'Starting preview' : isActive() && irAudition.stopping ? 'Stopping preview' : (isActive() ? 'Stop preview' : 'Audition without loading into a slot'),
          onclick: () => isActive() ? stopIRPreview() : startIRPreview({ kind, index: item.index, name: item.name }),
        }, isPending() ? el('span', { class: 'library-preview-pending', 'aria-hidden': 'true', text: '…' }) : previewIcon);
        row.append(pick, preview);
        grid.append(row);
      }
      list.append(el('div', { class: 'cab-library-group' }, el('h4', { text: label }), grid));
    }
    const empty = el('p', { class: 'library-empty' });
    root.append(search, list, empty);
    applyIRLibrarySearch(root);
    if (caret) search.setSelectionRange(caret[0], caret[1]);   // rebuilt while typing: the caret stays where it was
    return root;
  }

  let cabIRLoadId = 0;
  // Resolves with the slot once this load finished (null when it did not happen).
  function queueCabIRLoad(item, preselectedSlot = 0) {
    if (ui.cabIRLoadPaused) {
      toast('The last IR load was not confirmed. Reconnect the pedal before loading another IR.');
      return Promise.resolve(null);
    }
    const job = {
      id: ++cabIRLoadId,
      kind: item.kind,
      index: item.index,
      name: item.name,
      preselectedSlot: Number(preselectedSlot) || 0,
      slot: null,
      phase: 'queued',
    };
    const done = new Promise((resolve) => { job.resolve = resolve; });
    const queued = Boolean(ui.cabIRLoadActive || ui.cabIRLoadQueue.length);
    ui.cabIRLoadQueue.push(job);
    if (queued) toast('Queued ' + item.name + '. It will load after the current IR change.');
    render();
    startNextCabIRLoad();
    return done;
  }

  function startNextCabIRLoad() {
    if (ui.cabIRLoadPaused || ui.cabIRLoadActive || !ui.cabIRLoadQueue.length) return;
    const job = ui.cabIRLoadQueue.shift();
    ui.cabIRLoadActive = job;
    job.phase = 'choosing';
    ui.slotPreselect = job.preselectedSlot;
    render();

    const current = (state.library[job.kind] || []).find(candidate => candidate.index === job.index);
    if (!current || !sameName(current.name, job.name)) {
      toast('The pedal IR library changed. Refresh it and try again.');
      void finishCabIRLoad(job, false);
      return;
    }

    Promise.resolve(loadLibraryCab(job.kind, job.index)).then(slot => {
      if (ui.cabIRLoadActive !== job || job.finishing) return;
      if (slot) {
        if (ui.demo) demo.pickIR(slot);
        void finishCabIRLoad(job, true);
        return;
      }
      const pending = state.pendingCabAssignment;
      const uncertain = job.slot && pending && pending.slot === job.slot && sameName(pending.name, job.name);
      if (uncertain) {
        state.pendingCabAssignment = null;
        ui.cabIRLoadPaused = true;
        ui.cabIRLoadTimedOut = job;
        ui.cabIRLoadQueue.length = 0;
        toast('The pedal did not confirm this IR change. Reconnect before trying another IR.');
      }
      void finishCabIRLoad(job, false, { acknowledged: job.responseReceived, timeout: uncertain });
    }).catch(err => {
      if (ui.cabIRLoadActive !== job || job.finishing) return;
      log('ERROR: loading library IR: ' + err.message);
      toast('Could not load ' + job.name + ' into a pedal slot.');
      void finishCabIRLoad(job, false);
    });
  }

  async function finishCabIRLoad(job, success, { acknowledged = false, timeout = false } = {}) {
    if (ui.cabIRLoadActive !== job || job.finishing) return;
    job.finishing = true;
    job.phase = success ? 'activating' : timeout ? 'unconfirmed' : 'failed';
    render();
    if (success) toast('Cab ' + job.name + ' loaded into slot ' + job.slot);
    else if (!acknowledged && !timeout && job.slot) toast('Could not confirm loading ' + job.name + ' into a slot.');
    ui.slotPreselect = 0;
    ui.cabIRLoadActive = null;
    if (job.resolve) job.resolve(success ? job.slot : null);
    render();
    startNextCabIRLoad();
  }

  // `slot`: load the pick straight into that slot (from a slot button's menu) instead of asking.
  async function openLibraryPicker(kind, anchor, slot) {
    if (pop) { closePopover(); return; }
    if (!state.library.loaded) {
      toast('Reading the library on the pedal…');
      if (!await ensureLibrary()) { toast('The pedal didn’t send its library. Try again.'); return; }
    }
    const isCap = kind === 'capture';
    const groups = isCap
      ? [['factory', 'Factory captures', state.library.factory], ['user', 'Your captures', state.library.user]]
      : [['irFactory', 'Factory cabs', state.library.irFactory], ['irUser', 'Your IRs', state.library.irUser]];
    // `sub` (raw words) stays the search text and the row tooltip; `subNode` is what the row shows.
    const items = groups.flatMap(([k, cat, list]) => list.map(it => ({
      kind: k, index: it.index, name: it.name, cat, sub: [it.type, it.instrument, it.author].filter(Boolean).join(' · '),
      subNode: isCap ? captureSub(it) : null,
    })));
    const curName = isCap ? state.currentCapture.name : state.currentIR.shortName;
    pickerPopover({
      anchor, color: stage(isCap ? 'capture' : 'cab').color,
      label: isCap ? 'Load a capture from the pedal’s library' : 'Load a cab from the pedal’s library',
      placeholder: isCap ? 'Search captures' : 'Search cabs and IRs',
      items, isCurrent: (m) => sameName(m.name, curName),
      emptyText: (q) => (items.length ? 'Nothing matches “' + q + '”.' : 'The pedal’s library is empty.'),
      onPick: (m) => loadFromLibrary(kind, m, slot || 0),
    });
  }
  // Resolves with the slot it went into, or null.
  async function loadFromLibrary(kind, item, preselectedSlot = 0) {
    if (kind === 'cab') return queueCabIRLoad(item, preselectedSlot);
    if (preselectedSlot) ui.captureSlotPreselect = Number(preselectedSlot) || 0;
    let slot;
    try {
      slot = await loadLibraryCapture(item.kind, item.index);
    } finally {
      ui.captureSlotPreselect = 0;
    }
    if (!slot) { render(); return null; }
    if (ui.demo) demo.pickCapture(slot);
    toast('Capture ' + item.name + ' loaded into slot ' + slot);
    render();
    return slot;
  }

  // Delete a user IR from the pedal's library: 82 { 1: 2, 4: { 1: index, 2: name } } → 83 { 1: 6, 3: 1 }
  // (docs/INVESTIGATION.md §6a). The library is read again right before the delete, and the index must still hold
  // this IR: library indices shift when an IR is added or removed.
  function irSlotsHolding(name) {
    const slots = [];
    for (let i = 1; i <= irSlotCount(); i++) if (sameName(state.irNames.get(i), name)) slots.push(i);
    return slots;
  }
  async function deleteLibraryIR(item) {
    if (!state.connected || !item || item.kind !== 'irUser' || !Number.isInteger(item.index)) return;
    if (ui.uploading || NanoTransfer.busy || ui.previewBusy || irAudition.busy) {
      toast('Finish the current pedal action before deleting an IR.');
      return;
    }
    const link = ui.links, slots = irSlotsHolding(item.name);
    const playing = activeIRSlot();
    const where = state.cabIR.fromLibrary && sameName(state.currentIR.shortName, item.name)
      ? ' The current preset plays it straight from the library.'
      : slots.length ? ' It is loaded in IR slot ' + slots.join(' and ') + (slots.includes(playing) ? ', which the current preset uses' : '') + '. Check ' + (slots.length > 1 ? 'those slots' : 'that slot') + ' afterwards.' : '';
    const choice = await modal({
      title: 'Delete IR “' + item.name + '” from the pedal?',
      body: 'This permanently removes the IR from the Nano Cortex library. There is no undo.' + where,
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Delete', primary: true }],
    });
    if (choice !== 'ok') { render(); return; }
    if (!(await stopAnyAudition('deleting the IR'))) return;

    ui.uploading = true;
    ui.lastAction = 'Checking the pedal library…';
    renderStatus();
    let current = null, reply = null;
    try {
      state.library.loaded = false;
      state.library.requested = false;
      if (await ensureLibrary()) current = state.library.irUser.find(candidate => candidate.index === item.index);
      if (current && sameName(current.name, item.name)) {
        const nameBytes = Array.from(new TextEncoder().encode(current.name));
        const record = [0x08, ...encodeVarint(current.index), 0x12, ...encodeVarint(nameBytes.length), ...nameBytes];
        const frame = buildFrame([0x08, 0x02, 0x22, ...encodeVarint(record.length), ...record], NanoLive.MSG.DeleteLibraryIRRequest);
        ui.lastAction = 'Deleting IR ' + current.name;
        renderStatus();
        reply = await writeAndAwait('Delete IR ' + current.name, frame, NanoLive.MSG.DeleteLibraryIRResponse);
      }
    } finally {
      ui.uploading = false;
      ui.lastAction = '';
      render();
    }
    if (!current || !sameName(current.name, item.name)) {
      toast(state.library.loaded
        ? 'The pedal’s IR library changed: “' + item.name + '” is no longer where it was. Nothing was deleted.'
        : 'Could not read the pedal’s IR library, so nothing was deleted. Try again.');
      return;
    }
    if (!reply || fieldValue(reply, 3) !== 1) {
      toast('The pedal did not confirm deleting ' + current.name + '.');
      return;
    }

    state.library.loaded = false;
    state.library.requested = false;
    const refreshed = await ensureLibrary();
    if (!refreshed && link === ui.links) {
      state.library.irUser = state.library.irUser.filter(candidate => candidate.index !== current.index);
    }
    render();
    toast(refreshed
      ? current.name + ' deleted from the pedal IR library.'
      : current.name + ' deleted, but the pedal IR list could not be refreshed.');
  }
  window.__deleteLibraryIR = deleteLibraryIR;

  // ------------------------------------------------------------------ slot usage scan
  // Parity with the native app: step through every saved preset, note the capture and cab slot each one
  // plays (or that it plays one straight from the library), then go back to the preset we started on.
  // Switching presets discards unsaved edits, so the scan refuses to start while there are any.
  const isDirtyNow = () => pedalDirtyForUI() || editPending();
  window.__isDirtyForPrompt = isDirtyNow;
  const presetLabel = (n) => n + ' ' + presetName(n);
  // Which slots are in use is known only after a whole scan: a preset a stopped one did not reach may use any of them.
  const usageKnown = () => (ui.usage && ui.usage.complete ? ui.usage : null);
  const usersOf = (kind, slot) => (usageKnown() && (kind === 'capture' ? ui.usage.captures : ui.usage.cabs)[slot]) || [];
  const scanTime = () => (ui.usage ? ui.usage.date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
  // Small count on a slot button after a scan: how many presets play that slot.
  function usageBadge(kind, slot) {
    if (!usageKnown()) return null;
    const users = usersOf(kind, slot);
    if (!users.length) return el('span', { class: 'uses free', text: 'free', title: 'No scanned preset uses this slot' });
    return el('span', { class: 'uses', text: String(users.length),
      title: 'Used by ' + users.length + ' preset' + (users.length === 1 ? '' : 's') + ': ' + users.map(presetLabel).join(', ') });
  }

  async function switchForScan(n) {
    const change = await changePreset(n, 4000);
    if (change.refused || change.unconfirmed) return false;
    if (ui.demo) { demo.load(n); await new Promise(r => setTimeout(r, 40)); return true; }
    return change.ok;
  }
  // Resolves true when the scan ran (completely or stopped part-way), false when it did not start.
  async function scanUsage() {
    if (ui.scanning || ui.backupBusy || ui.restoreBusy || !state.connected || await refuseStart({ ask: false }) || ui.scanning || ui.backupBusy || ui.restoreBusy) return false;
    const link = ui.links, here = () => state.connected && ui.links === link;   // of this pedal, on this connection
    if (isDirtyNow()) { toast('Save or discard your edits first: the scan switches presets.'); return false; }
    if (!(await stopAnyAudition('the scan')) || !here()) return false;
    ui.scanning = true; ui.scanStop = false;
    const origin = state.selectedPreset;
    const todo = [];
    for (let i = 1; i <= 64; i++) if (!presetEmpty(i)) todo.push(i);
    const res = { captures: {}, cabs: {}, library: [], cabLibrary: [], date: null, complete: false, scanned: 0, total: todo.length };
    const add = (map, k, n) => { (map[k] = map[k] || []).push(n); };
    const note = (n) => {
      if (state.capture.on) {
        if (state.capture.fromLibrary) res.library.push(n);
        else { const slot = activeCaptureSlot(); if (slot) add(res.captures, slot, n); }
      }
      if (state.cabIR.on) {
        if (state.cabIR.fromLibrary) res.cabLibrary.push(n);
        else { const slot = activeIRSlot(); if (slot) add(res.cabs, slot, n); }
      }
    };
    const unsaved = unsavedLatch();
    log('Slot usage scan: ' + todo.length + ' presets, starting from preset ' + origin);
    try {
      if (todo.includes(origin)) { note(origin); res.scanned++; }   // the preset we're on needs no switch
      for (const n of todo) {
        if (n === origin) continue;
        if (ui.scanStop || !here() || unsaved()) break;
        ui.lastAction = 'Scanning presets ' + (res.scanned + 1) + '/' + todo.length + '\u2026';
        renderStatus(); refreshUsagePop();
        if (!(await switchForScan(n))) { log('Slot usage scan: preset ' + n + ' did not answer, stopping.'); break; }
        if (!here()) break;
        note(n);
        res.scanned++;
      }
    } finally {
      if (here() && state.selectedPreset !== origin && unsaved()) {   // going back would drop them
        toast('Unsaved edits on the pedal: the scan stayed on preset ' + state.selectedPreset + ' instead of going back to ' + origin + '.');
      } else if (here() && state.selectedPreset !== origin) {
        ui.lastAction = 'Returning to preset ' + origin + '\u2026'; renderStatus();
        await switchForScan(origin);
      }
      res.complete = here() && res.scanned === todo.length;
      res.date = new Date();
      if (here()) ui.usage = res;   // (else it is about a pedal that is gone)
      ui.scanning = false; ui.scanStop = false;
      ui.lastAction = !here() ? 'Scan stopped: the connection was lost' : res.complete ? 'Scanned ' + res.scanned + ' presets' : 'Partial scan: ' + res.scanned + ' of ' + todo.length + ' presets';
      log('Slot usage scan ' + (res.complete ? 'done' : 'stopped early') + ': ' + res.scanned + '/' + todo.length + ', back on preset ' + state.selectedPreset);
      ui.sideSig = '';
      render(); refreshUsagePop(); scrollPresetIntoView();
    }
    return true;
  }

  function usageContent() {
    const kids = [el('div', { class: 'pop-group', text: 'Slot usage' })];
    const dirty = isDirtyNow();
    if (ui.scanning) {
      kids.push(el('button', { class: 'ctx-item', dataset: { fk: 'usage-stop' }, onclick: () => { ui.scanStop = true; } }, 'Stop scan'));
      kids.push(el('p', { class: 'usage-line dim', text: ui.lastAction }));
      return kids;
    }
    kids.push(el('button', { class: 'ctx-item', dataset: { fk: 'usage-scan' }, disabled: dirty || !state.connected ? 'true' : null,
      onclick: () => scanUsage() }, 'Scan slot usage\u2026'));
    if (dirty) kids.push(el('p', { class: 'usage-line warn', dataset: { fk: 'usage-why' }, text: 'Save or discard your edits first: the scan switches through every preset, and switching discards unsaved edits.' }));
    else if (!ui.usage) kids.push(el('p', { class: 'usage-line dim', text: 'Steps through every saved preset to see which capture and cab slots it plays, then comes back here. About a second per preset.' }));
    const u = ui.usage;
    if (!u) return kids;
    const line = (fk, label, value, cls = '') => el('p', { class: 'usage-line ' + cls, dataset: { fk } }, el('b', { text: label + ': ' }), value);
    const list = (ns) => (ns.length ? ns.map(presetLabel).join(', ') : 'none');
    kids.push(el('div', { class: 'sep' }));
    kids.push(line('usage-date', 'Scanned', scanTime() + ', ' + u.scanned + ' preset' + (u.scanned === 1 ? '' : 's'), 'dim'));
    if (!u.complete) kids.push(line('usage-partial', 'Partial scan', 'stopped after ' + u.scanned + ' of ' + u.total + ' presets', 'warn'));
    if (!u.complete) { kids.push(el('p', { class: 'usage-line', dataset: { fk: 'usage-unknown' }, text: 'Which slots are in use isn\u2019t known. Scan all presets to see it.' })); return kids; }
    const cur = activeCaptureSlot();
    if (state.capture.fromLibrary) kids.push(el('p', { class: 'usage-line', dataset: { fk: 'usage-feeds' }, text: 'This preset plays ' + (state.currentCapture.name || 'its capture') + ' straight from the library.' }));
    else if (cur) kids.push(line('usage-feeds', 'Slot ' + cur + ' feeds', list(usersOf('capture', cur))));
    const free = (kind, count) => Array.from({ length: count }, (_, i) => i + 1).filter(i => !usersOf(kind, i).length);
    const fc = free('capture', captureSlotCount()), fi = free('cab', irSlotCount());
    kids.push(line('usage-free', 'Free capture slots', fc.length ? fc.join(', ') : 'none'));
    kids.push(line('usage-free-cab', 'Free cab slots', fi.length ? fi.join(', ') : 'none'));
    if (u.library.length) kids.push(line('usage-library', 'Captures from the library', list(u.library)));
    if (u.cabLibrary.length) kids.push(line('usage-cab-library', 'Cabs from the library', list(u.cabLibrary)));
    return kids;
  }
  function refreshUsagePop() {
    if (pop && pop.classList.contains('usage-pop')) pop.replaceChildren(...usageContent());
  }
  function openUsage(anchor) {
    if (pop) { const wasUsage = pop.classList.contains('usage-pop'); closePopover(); if (wasUsage) return; }
    pop = el('div', { class: 'pop usage-pop', role: 'dialog', 'aria-label': 'Slot usage', style: '--c:' + stage('capture').color }, ...usageContent());
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 348)) + 'px';
    pop.style.top = Math.max(8, Math.min(r.bottom + 6, window.innerHeight - pop.getBoundingClientRect().height - 8)) + 'px';
    const first = pop.querySelector('button:not(:disabled)');
    if (first) first.focus();
  }
  window.__scanUsage = scanUsage;

  // `seen`: the preset as the user (or an assistant) saw it at n. `pick`: the choice's number, taken when it was made. A later
  // one, also of the current row, or another preset loaded meanwhile (selectPreset, the pedal) ends one that still waits.
  let picks = 0;
  async function goToPreset(n, seen, pick = ++picks) {
    if (pick !== picks) { ui.pendingPreset = null; ui.sideSig = ''; render(); return; }
    n = Math.max(1, Math.min(64, n));
    if (!seen || seen.n !== n) seen = seenPreset(n);
    if (ui.presetReorderBusy) { toast(MOVING); ui.sideSig = ''; render(); return; }   // the rows still show the old order
    if (ui.scanning) { toast('Wait for the slot usage scan to finish.'); ui.sideSig = ''; render(); return; }
    if (ui.backupBusy) { toast('Wait for the pedal backup to finish.'); ui.sideSig = ''; render(); return; }
    if (ui.restoreBusy) { toast('Wait for the pedal restore to finish.'); ui.sideSig = ''; render(); return; }
    ui.pendingPreset = null;
    ui.sideSig = ''; // repaint the list either way (undoes a keyboard highlight if cancelled)
    const undone = 'preset ' + n + ' was not loaded';
    if (n === state.selectedPreset && state.connected && !ui.presetUnknown) { render(); return; }
    if (await otherPreset(seen, undone, () => pick !== picks)) return;
    const dirty = isDirtyNow() && state.connected, sound = currentSound();
    let covered = () => true;
    if (dirty) {
      const choice = await modal({
        title: 'Save changes to ' + presetName(state.selectedPreset) + '?',
        body: 'Switching presets discards edits that haven’t been saved to the pedal.',
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'discard', label: 'Don’t save' },
          { id: 'save', label: 'Save and switch', primary: true },
        ],
      });
      if (choice === 'cancel' || !choice) { render(); return; }
      if (movedAway(sound, undone)) return;
      if (choice === 'save') covered = await savedFirst(sound, undone);
      if (!covered) return;
    }
    if (!(await stopAnyAudition('the preset switch'))) { ui.sideSig = ''; render(); return; }
    if (dirty && movedAway(sound, undone) || !covered()) return;
    if (await otherPreset(seen, undone, () => pick !== picks)) return;
    const call = selectPreset(n);
    await call;
    if (ui.demo && !(call.change && call.change.held)) demo.load(n);
    render();
    scrollPresetIntoView();
    if (!call.change) return;
    const result = await switchResult(call);
    if (result === 'refused') await call.change.why;
    return result;
  }
  const goToPresetSoon = debounce(goToPreset, 220);

  async function doConnect() {
    if (state.connected) {
      if (ui.demo) { demo.stop(); return; }
      disconnect();
      return;
    }
    ui.connectError = '';
    ui.connecting = true;
    wrapRequestDevice();
    render();
    try {
      await connectAll();
    } finally {
      ui.connecting = false;
      ble.autoWhy = '';
      closeBleChooser();
      if (ble.restart) { ble.restart = false; if (!state.connected && !ui.demo) doConnect(); }   // Scan again, Show all, or choose again
      else ble.next = null;
      render();
    }
  }

  // Turn Web Bluetooth's raw errors into what to do next.
  function friendlyConnectError(msg) {
    const hint = window.__bleHint; window.__bleHint = null; // set by the desktop shell's device picker
    if (hint === 'auto-none' && ble.autoWhy === 'wake') return 'Your Nano Cortex didn\u2019t show up after the computer woke up. Power it on (and close Cortex Cloud on your phone), then click Connect.';
    if (hint === 'auto-none') return 'Your Nano Cortex didn\u2019t show up at launch. Power it on (and close Cortex Cloud on your phone), then click Connect.';
    if (hint === 'none-found') return 'No Nano Cortex showed up nearby. Check that it\u2019s powered on and that Cortex Cloud on your phone isn\u2019t connected to it, then try again.';
    if (/adapter not available|bluetooth.*(off|unavailable)/i.test(msg)) return 'Bluetooth is off or unavailable on this computer. Turn it on and try again.';
    if (/cancel/i.test(msg)) return 'No device was chosen. Click Connect to scan again.';
    if (/C304|C305|A002|A003|service/i.test(msg)) return 'That device isn\u2019t a Nano Cortex, or its editor service didn\u2019t respond. Try again and pick the Nano Cortex.';
    if (/GATT|disconnect|connection/i.test(msg)) return 'The pedal dropped the connection. Make sure your phone isn\u2019t connected to it, then try again.';
    return 'Couldn\u2019t connect: ' + msg;
  }

  // ------------------------------------------------------------------ Bluetooth chooser (desktop app)
  // The shell's picker (src/bt-picker.js) answers requestDevice(): it takes the remembered pedal or the first device
  // that advertises the Nano's service by itself, and otherwise has this chooser drawn. The page tells it, right
  // before each requestDevice(), what the scan is for (bt-request, which answers with the scan mode), and afterwards
  // how connecting went: only 'ok' (C304/C305 found) remembers the device (issue #15).
  //   'nano' scan: requestDevice() filtered on the Nano's services, so nothing else is listed.
  //   'all' scan: every device nearby (the fallback, "Show all Bluetooth devices").
  // Without the shell (tests, the web preview) choices and results are only collected in __ble.
  const ble = {
    next: null,        // options for the next requestDevice(): { want, auto, choose, notice }
    restart: false,    // start another scan once the current attempt has ended
    mode: 'nano',
    attempt: { noService: 0, otherService: 0, accessible: 0 },
    chooser: null,     // { bg, list, status, view }
    choices: [], results: [],
  };
  window.__ble = ble;
  const BLE_SERVICES = typeof SERVICE_UUIDS !== 'undefined' ? SERVICE_UUIDS : [];

  // ------------------------------------------------------------------ releasing the Bluetooth link
  // The page lets go of the pedal whenever it decides it is disconnected: the link dropped (gattserverdisconnected),
  // a write found it gone, an explicit Disconnect, a connect that failed half-way, the computer going to sleep. It
  // calls gatt.disconnect() on the device it had, even when Chromium already reports it disconnected, and keeps no
  // reference to it. Before every new requestDevice() an older device object that still reports a connection is
  // disconnected as well. (2026-10-20→23: the editor showed "Disconnected" for two days while macOS still held a
  // link to the pedal; the pedal stopped advertising, and Connect found nothing until the app quit.)
  ble.devices = new Set();   // device objects a requestDevice() returned that may still hold a link
  ble.requests = [];         // the options of each requestDevice() (`next`), for the UX test
  function releaseDevice(device) {
    if (!device) return;
    try { device.removeEventListener('gattserverdisconnected', window.onDisconnected); } catch { /* not an EventTarget */ }
    const open = !!(device.gatt && device.gatt.connected);
    try { if (device.gatt) device.gatt.disconnect(); } catch (err) { log('ERROR: releasing the Bluetooth link: ' + err.message); }
    const still = !!(device.gatt && device.gatt.connected);
    if (still) ble.devices.add(device);   // tried again before the next scan
    else ble.devices.delete(device);
    log('Bluetooth link to ' + (device.name || 'the device') + ' released' + (still ? ', but it still reports a connection (tried again before the next scan)' : open ? ' (it was still open)' : '') + '.');
  }
  // The page is disconnected now (setStatus 'Disconnected'): release the device it had and drop every reference.
  function releaseLink() {
    const device = state.device;
    state.device = null; state.server = null; state.c304 = null; state.c305 = null;
    if (device) releaseDevice(device);
  }
  // Right before a scan: any device object from before that still reports a connection.
  function releaseOldDevices() {
    if (state.device && !state.connected) releaseLink();
    for (const device of [...ble.devices]) {
      if (device === state.device) continue;
      if (device.gatt && device.gatt.connected) releaseDevice(device);
      else ble.devices.delete(device);
    }
  }
  // A write that failed because the link is gone (no gattserverdisconnected came, or not yet): disconnected, and
  // released like any other disconnect. A write refused while the link is still up changes nothing.
  let writeFailPending = false;
  function writeFailed(err) {
    if (ui.demo || !state.connected || writeFailPending) return;
    const d = state.device;
    const gone = !d || !d.gatt || !d.gatt.connected || /disconnected|not connected/i.test(String((err && err.message) || err));
    if (!gone) return;
    writeFailPending = true;
    setTimeout(() => {   // after the core's "ERROR: BLE write failed" line
      writeFailPending = false;
      if (!state.connected || ui.demo) return;
      log('The Bluetooth link is gone (a write failed); disconnecting.');
      window.onDisconnected();
    }, 0);
  }
  // Every requestDevice() goes through here: the release above first, then (in the desktop app) the shell's picker is
  // told what the scan is for. ble.requestDevice is the browser's; the UX test puts a fake pedal there. Installed at
  // boot and again before each connect (a browser that gains navigator.bluetooth later, the UX test on Linux).
  function wrapRequestDevice() {
    const bt = navigator.bluetooth;
    if (!bt || !bt.requestDevice || bt.requestDevice.__nano) return;
    if (!ble.requestDevice) ble.requestDevice = bt.requestDevice.bind(bt);
    const wrapped = (options) => {
      releaseOldDevices();
      ble.requests.push(Object.assign({}, ble.next || {}));
      let opts = options;
      if (shellBridge && shellBridge.bluetoothRequest) {
        const next = ble.next || {};
        ble.next = null;
        ble.mode = shellBridge.bluetoothRequest(next) === 'all' ? 'all' : 'nano';
        if (ble.mode !== 'all' && BLE_SERVICES.length) opts = { filters: BLE_SERVICES.map(s => ({ services: [s] })), optionalServices: BLE_SERVICES };
      }
      return Promise.resolve(ble.requestDevice(opts)).then((device) => { if (device) ble.devices.add(device); return device; });
    };
    wrapped.__nano = true;
    bt.requestDevice = wrapped;
  }
  wrapRequestDevice();
  // A new scan from the shell (after a device turned out not to be a Nano, with a user gesture) or from the
  // chooser's buttons. While an attempt is running it is cancelled first and the scan starts when it has ended.
  window.__connectAgain = (opts) => {
    if (state.connected || ui.demo) return false;
    ble.next = Object.assign({}, opts);
    if (ui.connecting) ble.restart = true; else doConnect();
    return true;
  };
  function bleChoose(choice) {
    ble.choices.push(choice);
    if (shellBridge && shellBridge.bluetoothChoose) shellBridge.bluetoothChoose(choice).catch(() => {});
  }
  function bleResult(kind) {
    ble.results.push(kind);
    if (shellBridge && shellBridge.bluetoothResult) shellBridge.bluetoothResult(kind).catch(() => {});
  }
  // From the core's log lines for one connect attempt: did the device answer "no such service" (not a Nano), or did
  // something else go wrong (a dropped link proves nothing)?
  function bleTrack(text) {
    const a = ble.attempt;
    if (/^Requesting Nano Cortex/.test(text)) Object.assign(a, { noService: 0, otherService: 0, accessible: 0 });
    else if (/^Service accessible/.test(text)) a.accessible++;
    else if (/^Service unavailable /.test(text)) { if (/No Services matching/i.test(text)) a.noService++; else a.otherService++; }
    else if (/^Connect failed:/.test(text)) {
      const msg = text.replace(/^Connect failed:\s*/, '');
      bleResult(/cancel/i.test(msg) ? 'cancelled'
        : /C304\/C305 not found/.test(msg) && !a.otherService && (a.noService || a.accessible) ? 'no-service' : 'failed');
      Object.assign(a, { noService: 0, otherService: 0, accessible: 0 });
    }
  }

  function closeBleChooser() {
    const c = ble.chooser;
    if (!c) return;
    ble.chooser = null;
    c.bg.remove();
    document.removeEventListener('keydown', c.onKey, true);
    if (c.prev && c.prev.isConnected) c.prev.focus({ preventScroll: true });
  }
  // The user's answer: a device id, or 'cancel' / 'rescan' / 'all'.
  function bleChooserAction(what) {
    const c = ble.chooser;
    if (!c) return;
    const mode = c.view.mode;
    closeBleChooser();
    if (what === 'rescan' || what === 'all') {
      window.__connectAgain({ want: what === 'all' ? 'all' : mode, choose: true });
      bleChoose(what);
    } else bleChoose(what === 'cancel' ? '' : what);
  }
  const unnamedLabel = (id) => 'Unnamed device · …' + String(id).replace(/[^0-9a-z]/gi, '').slice(-4).toUpperCase();
  // view from the shell: { open, mode, scanning, notice, devices: [{ id, name, nano, remembered, notNano }] }, in order.
  function showBleChooser(view) {
    if (!view || !view.open) { closeBleChooser(); return; }
    let c = ble.chooser;
    if (!c) {
      const list = el('div', { class: 'bt-list', role: 'listbox', 'aria-label': 'Bluetooth devices', dataset: { fk: 'bt-list' } });
      const status = el('div', { class: 'bt-status', dataset: { fk: 'bt-status' } });
      const title = el('h2', { dataset: { fk: 'bt-title' } });
      const notice = el('p', { class: 'warn bt-notice', dataset: { fk: 'bt-notice' } });
      const allBtn = el('button', { class: 'btn', dataset: { fk: 'bt-all' }, onclick: () => bleChooserAction('all') }, 'Show all Bluetooth devices');
      const btns = el('div', { class: 'row' }, allBtn, el('span', { class: 'grow' }),
        el('button', { class: 'btn', dataset: { fk: 'bt-rescan' }, onclick: () => bleChooserAction('rescan') }, 'Scan again'),
        el('button', { class: 'btn', dataset: { fk: 'bt-cancel' }, onclick: () => bleChooserAction('cancel') }, 'Cancel'));
      const kbd = (t) => el('kbd', { text: t });
      const bg = el('div', { class: 'modal-bg bt-bg', onclick: (e) => { if (e.target === bg) bleChooserAction('cancel'); } },
        el('div', { class: 'modal bt-chooser', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'btTitle', dataset: { fk: 'bt-chooser' } },
          title, notice,
          el('p', { class: 'bt-hint', dataset: { fk: 'bt-hint' } }, 'Put the Nano Cortex in pairing mode: hold ', kbd('EXIT'), ' + ', kbd('CAPTURE'),
            ' for about a second, until the Gain ring lights up. Close Cortex Cloud on your phone first; the pedal takes one connection at a time.'),
          status, list, btns));
      title.id = 'btTitle';
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); bleChooserAction('cancel'); return; }
        if (e.key === 'Tab') {   // keep focus inside
          const f = [...bg.querySelectorAll('button:not(:disabled)')];
          const i = f.indexOf(document.activeElement);
          e.preventDefault();
          if (f.length) f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
        }
        e.stopPropagation();
      };
      c = ble.chooser = { bg, list, status, title, notice, allBtn, onKey, prev: document.activeElement, rows: new Map(), view };
      document.addEventListener('keydown', onKey, true);
      document.body.append(bg);
    }
    c.view = view;
    const devices = view.devices || [];
    const nanoScan = view.mode === 'nano';
    c.title.textContent = nanoScan ? 'Looking for your Nano Cortex' : 'Choose your Nano Cortex';
    c.notice.textContent = view.notice === 'not-nano' ? 'That device isn’t a Nano Cortex: it has no Nano Cortex service. Pick another one.' : '';
    c.allBtn.hidden = !nanoScan;
    const n = devices.length;
    const count = n === 1 ? '1 device' : n + ' devices';
    c.status.replaceChildren(el('span', { class: 'led' + (view.scanning ? ' busy' : '') }), el('span', { text: nanoScan
      ? (view.scanning ? 'Scanning for the Nano Cortex…' : 'Scan finished. Scan again, or show all Bluetooth devices.')
      : (view.scanning ? 'Scanning… ' + count + ' nearby.' : 'Scan finished: ' + count + '. Scan again to keep looking.') }));
    // Rows are kept per device and moved, not rebuilt, so a click isn't lost when the list updates under it.
    const scroll = c.list.scrollTop;
    const keep = new Set(devices.map(d => d.id));
    for (const [id, row] of c.rows) if (!keep.has(id)) { row.remove(); c.rows.delete(id); }
    const rows = devices.map((d, i) => {
      let row = c.rows.get(d.id);
      if (!row) {
        row = el('button', { class: 'bt-row', role: 'option', onclick: () => bleChooserAction(row.dataset.id) });
        c.rows.set(d.id, row);
      }
      row.dataset.id = d.id;
      row.dataset.fk = 'bt-dev-' + i;
      row.className = 'bt-row' + (d.nano ? ' nano' : '') + (d.notNano ? ' not-nano' : '') + (d.name ? '' : ' unnamed');
      const tag = d.notNano ? 'Not a Nano Cortex' : d.remembered ? 'Last used' : d.nano ? 'Looks like a Nano Cortex' : '';
      row.title = d.name ? d.name : 'This device doesn’t broadcast a name. On Windows the Nano Cortex often shows up like this.';
      row.replaceChildren(...[el('span', { class: 'name', text: d.name || unnamedLabel(d.id) }), tag ? el('span', { class: 'tag', text: tag }) : null].filter(Boolean));
      return row;
    });
    const empty = !n ? el('div', { class: 'bt-empty', dataset: { fk: 'bt-empty' } }, nanoScan
      ? 'Nothing yet. Only devices that offer the Nano Cortex’s Bluetooth service appear here, and the pedal is picked as soon as it does.'
      : 'No Bluetooth devices yet.') : null;
    c.list.replaceChildren(...rows, ...(empty ? [empty] : []));
    c.list.scrollTop = scroll;
    if (!c.bg.contains(document.activeElement)) (rows[0] || c.bg.querySelector('[data-fk="bt-cancel"]')).focus({ preventScroll: true });
  }
  window.__bleChooser = { show: showBleChooser, close: closeBleChooser, action: bleChooserAction };
  if (shellBridge && shellBridge.onBluetoothChooser) shellBridge.onBluetoothChooser(showBleChooser);

  // ------------------------------------------------------------------ captures from Cortex Cloud
  // The shell hands over { cns: base64, meta } when "Send to Nano Cortex" is clicked on
  // a capture page in the Cloud tab. Confirm, stream it to the pedal, refresh the
  // library, then offer a slot.
  // opts (AI assistants' cloud_send): asked is the dialog's "Asked by …" line; done(outcome) hears how the send ended
  // ({ sent: true, name } | { cancelled: true } | { error }) before the "Load … into a slot now?" question, which
  // askToLoad: false leaves out (the assistant puts it in a slot with load_capture_into_slot, which asks itself).
  async function receiveCapture(bundle, opts = {}) {
    const meta = bundle.meta || {};
    const report = (r) => { if (opts.done) opts.done(r); return false; };
    if (!state.connected) { toast('Connect your Nano Cortex first, then send ' + (meta.name || 'the capture') + ' again.'); return report({ error: 'Not connected.' }); }
    if (ui.uploading || NanoTransfer.busy) { toast('Another transfer to the pedal is still running. Try again when it has finished.'); return report({ error: 'Another transfer to the pedal is still running.' }); }
    const cns = typeof bundle.cns === 'string' ? Uint8Array.from(atob(bundle.cns), c => c.charCodeAt(0)) : Uint8Array.from(bundle.cns);
    const choice = await modal({
      title: 'Send ' + meta.name + ' to the pedal?', asked: opts.asked,
      body: (meta.authorName ? 'By ' + meta.authorName + '. ' : '') + (cns.length / 1024).toFixed(1) + ' KB over Bluetooth. It lands in the pedal\u2019s library; nothing in your presets changes until you load it into a slot.',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Send', primary: true }],
    });
    if (choice !== 'ok') { render(); return report({ cancelled: true }); }
    ui.uploading = true;
    let reply;
    try {
      reply = await NanoTransfer.uploadCapture({ cns, meta }, (i, n) => { ui.lastAction = 'Sending ' + meta.name + ': ' + i + ' / ' + n; renderStatus(); });
    } catch (err) {
      toast('Sending failed: ' + err.message);
      ui.uploading = false; ui.lastAction = ''; render();
      return report({ error: 'Sending failed: ' + err.message });
    }
    ui.uploading = false;
    ui.lastAction = '';
    if (!reply.ok) { toast('The pedal refused ' + meta.name + (reply.message ? ': ' + reply.message : '.')); render(); return report({ error: 'The pedal refused ' + meta.name + (reply.message ? ': ' + reply.message : '.') }); }
    toast(meta.name + ' is now in the pedal\u2019s library.');
    state.library.loaded = false;
    await ensureLibrary();
    render();
    report({ sent: true, name: meta.name });
    if (opts.askToLoad === false) { render(); return true; }   // an assistant loads it with load_capture_into_slot
    const load = await modal({
      title: 'Load ' + meta.name + ' into a slot now?',
      body: 'You can also do it later from \u201cLoad from library\u2026\u201d in the Capture inspector.',
      buttons: [{ id: 'later', label: 'Later' }, { id: 'ok', label: 'Choose a slot', primary: true }],
    });
    if (load === 'ok') {
      const item = state.library.user.find(x => x.index === reply.index) || state.library.user.find(x => sameName(x.name, meta.name));
      await loadFromLibrary('capture', { kind: 'user', index: item ? item.index : reply.index, name: meta.name });
    } else render();
    return true;
  }
  window.__uploadCapture = receiveCapture;
  if (window.nanoCloud && window.nanoCloud.onCapture) window.nanoCloud.onCapture(receiveCapture);

  async function receiveCloudIR(bundle) {
    const transferId = String(bundle && bundle.transferId || '');
    const meta = bundle && bundle.meta || {};
    const name = String(meta.name || 'Cloud impulse response');
    let outcome = { ok: false, name };
    try {
      if (!state.connected) {
        const error = 'Connect your Nano Cortex first, then send ' + name + ' again.';
        toast(error);
        outcome.error = error;
        return outcome;
      }
      if (ui.uploading || NanoTransfer.busy) {
        const error = 'Another transfer to the pedal is still running. Try again when it has finished.';
        toast(error);
        outcome.error = error;
        return outcome;
      }
      if (ui.previewBusy || ui.previewing || irAudition.busy || irAudition.active) {
        const error = 'Stop the active preview before sending a Cloud IR.';
        toast(error);
        outcome.error = error;
        return outcome;
      }
      if (!await ensureLibrary()) {
        const error = 'Could not read the Nano Cortex IR library. Refresh it and try again.';
        toast(error);
        outcome.error = error;
        return outcome;
      }
      const existingIR = [...(state.library.irUser || []), ...(state.library.irFactory || [])]
        .find(item => sameName(item.name, name));
      if (existingIR) {
        toast(existingIR.name + ' is already in IRs on pedal.');
        outcome = { ok: true, alreadyOnNano: true, name: existingIR.name, index: existingIR.index, refreshed: true };
        return outcome;
      }
      if (typeof bundle.wav !== 'string' || !bundle.wav) throw new Error('The Cloud IR download has no WAV data.');
      // The shell already checked the WAV (src/cloud-ir.js); these guard the bridge.
      if (bundle.wav.length > 1400000) throw new Error('The IR is larger than 1 MB.');
      const wav = Uint8Array.from(atob(bundle.wav), c => c.charCodeAt(0));
      if (wav.length < 44 || String.fromCharCode(...wav.slice(0, 4)) !== 'RIFF' || String.fromCharCode(...wav.slice(8, 12)) !== 'WAVE') {
        throw new Error('The Cloud IR download is not a WAV file.');
      }
      if (!meta.productId || !meta.filename || !/\.wav$/i.test(meta.filename)) throw new Error('The Cloud IR download is missing its product ID or WAV filename.');

      // No transfer timeout in the shell while the user decides.
      const irStatus = (phase) => { if (transferId && window.nanoCloud && window.nanoCloud.impulseResponseStatus) window.nanoCloud.impulseResponseStatus(transferId, phase); };
      irStatus('confirming');
      const choice = await modal({
        title: 'Send ' + name + ' to the pedal?',
        body: (wav.length / 1024).toFixed(1) + ' KB over Bluetooth. This adds it to “IRs on pedal”; it does not change any preset slot.',
        buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'send', label: 'Send IR', primary: true }],
      });
      if (choice !== 'send') {
        render();
        outcome.cancelled = true;
        return outcome;
      }

      irStatus('sending');
      ui.uploading = true;
      ui.lastAction = 'Sending IR ' + name;
      renderStatus();
      let reply;
      try {
        reply = await NanoTransfer.downloadImpulseResponse({ wav, meta }, (i, n) => {
          ui.lastAction = 'Sending IR ' + name + ': ' + i + ' / ' + n;
          renderStatus();
        });
      } finally {
        ui.uploading = false;
        ui.lastAction = '';
        render();
      }
      if (!reply.ok) {
        const error = 'The pedal refused ' + name + (reply.message ? ': ' + reply.message : '.');
        toast(error);
        outcome.error = error;
        return outcome;
      }

      // type 16 gives the assigned user-IR index. Re-read type 77 so the
      // editor's “IRs on pedal” section immediately contains the new item.
      state.library.loaded = false;
      const refreshed = await ensureLibrary();
      render();
      const libraryItem = refreshed
        ? state.library.irUser.find(item => item.index === reply.index) || state.library.irUser.find(item => sameName(item.name, reply.name || name))
        : null;
      const pedalName = libraryItem && libraryItem.name || reply.name || name;
      if (libraryItem) {
        toast(pedalName + ' is now in IRs on pedal.');
      } else {
        toast(pedalName + ' was sent to the pedal, but its IR list did not refresh. Use Refresh to reload it.');
      }
      outcome = { ok: true, name: pedalName, index: reply.index, refreshed: !!libraryItem };
      return outcome;
    } catch (err) {
      const error = 'Cloud IR transfer failed: ' + String(err && err.message || err);
      toast(error);
      outcome.error = error;
      return outcome;
    } finally {
      if (transferId && window.nanoCloud && window.nanoCloud.completeImpulseResponse) {
        window.nanoCloud.completeImpulseResponse(transferId, outcome);
      }
    }
  }
  window.__receiveCloudIR = receiveCloudIR;
  if (window.nanoCloud && window.nanoCloud.onImpulseResponse) window.nanoCloud.onImpulseResponse(receiveCloudIR);

  // ------------------------------------------------------------------ auditions (from #14)
  // Two ways to hear something on the pedal without storing it: a Cortex Cloud capture (150 → 151, "Live Preview" in
  // the Cloud toolbar) and a library IR (158 → 159, the play button in the Cab / IR inspector). Both end with
  // 148 → 149 (pro/transfer.js stopAudition) and are kept alive with 91 every 20 s. Anything that saves or changes the
  // preset stops them first (stopAnyAudition); docs/INVESTIGATION.md §12.
  const MSG_IR_PREVIEW = 158, MSG_IR_PREVIEW_REPLY = 159;

  // The Cloud toolbar's Live Preview button mirrors this; every exit path pushes it, so the button never sticks.
  let previewToolbar = { active: false, name: '', error: '', phase: 'idle' };
  function notifyPreviewState(active, name = '', error = '', phase = null) {
    previewToolbar = { active: !!active, name: name || '', error: error || '', phase: phase || (active ? 'active' : 'idle') };
    if (shellBridge && shellBridge.previewState) shellBridge.previewState(previewToolbar);
    syncAuditionState();
  }
  // The shell holds a quit while anything is auditioned (src/quit-guard.js), so it is told at once whenever that
  // changes: from here and from render(), which every audition change calls (not from the drawing itself, which waits
  // for an animation frame and doesn't run while the Cloud tab hides this page).
  var auditionSyncReady;   // var: render() may run before the audition state below is set up
  let auditionShown = false;
  function syncAuditionState() {
    if (!auditionSyncReady) return;
    const now = auditioning();
    if (now === auditionShown) return;
    auditionShown = now;
    if (shellBridge && shellBridge.auditionState) shellBridge.auditionState(now);
  }
  window.__auditionShown = () => auditionShown;   // what the shell was last told (UX test)
  // The toolbar state from what is true now (a start or stop in flight shows as starting / stopping).
  function pushPreviewState(error = '') {
    const phase = ui.previewBusy ? (ui.previewing ? 'stopping' : 'starting') : ui.previewing ? 'active' : 'idle';
    notifyPreviewState(ui.previewing, ui.previewing || ui.previewBusy ? ui.previewName : '', error, phase);
  }
  window.__previewToolbar = () => previewToolbar;   // for the UX test
  window.__pushPreviewState = () => pushPreviewState();   // the shell asks after refusing a preview request

  let lastCabIRStateSignature = '';
  function notifyCabIRState(force = false) {
    if (!shellBridge || !shellBridge.cabIRState) return;
    const cabState = { connected: !!state.connected, on: !!(state.connected && state.cabIR.on) };
    const signature = cabState.connected + ':' + cabState.on;
    if (!force && signature === lastCabIRStateSignature) return;
    lastCabIRStateSignature = signature;
    shellBridge.cabIRState(cabState);
  }

  function captureBytes(bundle) {
    return typeof bundle.cns === 'string'
      ? Uint8Array.from(atob(bundle.cns), c => c.charCodeAt(0))
      : Uint8Array.from(bundle.cns || []);
  }

  const irAudition = { active: null, pending: null, busy: false, stopping: false };
  let cabMicPositionWritePromise = Promise.resolve(true);
  function irAuditioning() {
    return Boolean(irAudition.busy || irAudition.pending || irAudition.active);
  }
  const auditioning = () => Boolean(ui.previewing || ui.previewBusy || irAuditioning());
  auditionSyncReady = true;

  // While anything is auditioned the pedal wants type 91 about every 20 s (it answers 92); without it the audition
  // ends after about a minute. One timer for both kinds; it runs until the last audition is confirmed stopped.
  const PREVIEW_KEEP_ALIVE_MS = 20000;
  const PREVIEW_KEEP_ALIVE_TYPE = 91;
  let previewKeepAliveTimer = null;
  let previewKeepAliveInFlight = false;

  function stopPreviewKeepAlive() {
    if (previewKeepAliveTimer !== null) {
      clearInterval(previewKeepAliveTimer);
      previewKeepAliveTimer = null;
      log('Live preview keep-alive stopped.');
    }
    previewKeepAliveInFlight = false;
  }

  async function sendPreviewKeepAlive() {
    if ((!ui.previewing && !irAudition.active) || !state.connected || previewKeepAliveInFlight) return;
    previewKeepAliveInFlight = true;
    try {
      const ok = await writeC304('Preview keep-alive', buildFrame([0x08, 0x03], PREVIEW_KEEP_ALIVE_TYPE));
      if (!ok && (ui.previewing || irAudition.active)) log('ERROR: Preview keep-alive write failed.');
    } finally {
      previewKeepAliveInFlight = false;
    }
  }

  function startPreviewKeepAlive() {
    if (previewKeepAliveTimer !== null) return;
    log('Live preview keep-alive started (every ' + (PREVIEW_KEEP_ALIVE_MS / 1000) + ' s).');
    previewKeepAliveTimer = setInterval(() => { void sendPreviewKeepAlive(); }, PREVIEW_KEEP_ALIVE_MS);
  }
  const stopKeepAliveIfIdle = () => { if (!ui.previewing && !irAudition.active) stopPreviewKeepAlive(); };

  // 158: factory cabs and user IRs use different record fields (3 and 4); field 8 = 1 in every observed Play.
  function irPreviewRequest(item) {
    const nameBytes = Array.from(new TextEncoder().encode(item.name));
    const record = [0x08, ...encodeVarint(item.index), 0x12, ...encodeVarint(nameBytes.length), ...nameBytes];
    const recordField = item.kind === 'irFactory' ? 0x1A : 0x22;
    return buildFrame([recordField, ...encodeVarint(record.length), ...record, 0x40, 0x01], MSG_IR_PREVIEW);
  }
  window.__irPreviewRequest = irPreviewRequest;

  async function startIRPreview(item) {
    if (!state.connected || !state.library.loaded) return false;
    if (irAudition.busy || ui.previewBusy || ui.uploading || NanoTransfer.busy) return false;
    if (!item || !Number.isInteger(item.index) || !item.name) return false;
    if (ui.previewing && !(await stopCapturePreview({ quiet: true }))) { toast('The live preview could not be stopped, so ' + item.name + ' was not previewed.'); return false; }

    irAudition.busy = true;
    irAudition.pending = item;
    irAudition.stopping = false;
    render();
    try {
      // Finish a mic/position write queued before the audition so it cannot reach the pedal after the Play.
      await cabMicPositionWritePromise;
      const reply = await writeAndAwait('Preview IR "' + item.name + '"', irPreviewRequest(item), MSG_IR_PREVIEW_REPLY);
      const status = fieldValue(reply, 3);
      if (!reply || status !== 1) {
        log('IR preview rejected: type 159 index=' + item.index + ' status=' + status);
        toast('The pedal did not accept the IR preview.');
        return false;
      }
      irAudition.active = { kind: item.kind, index: item.index, name: item.name };
      holdIRSlotTargetForPreview();
      startPreviewKeepAlive();
      log('IR preview accepted: type 159 index=' + item.index + ' status=' + status);
      return true;
    } catch (err) {
      log('ERROR: IR preview: ' + err.message);
      toast('IR preview failed: ' + err.message);
      return false;
    } finally {
      irAudition.busy = false;
      irAudition.pending = null;
      releaseIRSlotTargetWhenPreviewFails();
      render();
    }
  }

  // The official app reads the state after a stop; the pedal may then report the preset dirty (115).
  async function refreshAfterIRPreviewStop() {
    if (!state.connected) return;
    if (!(await NanoLive.readCurrentState(6000))) log('IR preview stopped; the current preset state could not be read.');
  }

  // true once the pedal confirmed the stop (149 with this transaction and status 1). Otherwise nothing changes: the
  // IR may still be playing, so it stays marked active and the keep-alive keeps running.
  async function stopIRPreview({ quiet = false, reread = true } = {}) {
    if (!irAudition.active) return !irAudition.busy;
    if (irAudition.busy) return false;
    if (!state.connected) return false;
    irAudition.busy = true;
    irAudition.stopping = true;
    render();
    let result = null, error = '';
    try {
      result = await NanoTransfer.stopAudition('ir');
    } catch (err) {
      error = err.message;
      log('ERROR: stopping IR preview: ' + err.message);
    } finally {
      irAudition.busy = false;
      irAudition.stopping = false;
    }
    if (!result || !result.ok) {
      if (!quiet) toast('The pedal did not confirm stopping the IR preview' + (error ? ': ' + error : '.') + ' It may still be playing.');
      render();
      return false;
    }
    irAudition.active = null;
    stopKeepAliveIfIdle();
    render();
    if (reread) await refreshAfterIRPreviewStop();
    settleIRSlotTargetAfterPreview();
    return true;
  }

  window.__previewIR = startIRPreview;
  window.__stopIRPreview = stopIRPreview;

  // The official Cloud app's Play button sends the capture to a temporary audition cache. It is intentionally not
  // the library upload above: no user-capture record or slot is created or changed.
  async function receivePreview(bundle) {
    const meta = (bundle && bundle.meta) || {};
    const name = meta.name || 'capture';
    const refuse = (error) => { ui.lastPreviewError = error || ''; if (error) toast(error); pushPreviewState(error); render(); return false; };
    if (!state.connected) return refuse('Connect your Nano Cortex first, then preview ' + name + '.');
    if (ui.uploading || NanoTransfer.busy) return refuse('Another transfer to the pedal is still running. Try again when it has finished.');
    if (ui.previewBusy || irAudition.busy) return refuse('Wait for the current preview to start or stop, then try again.');
    if (irAudition.active && !(await stopIRPreview({ quiet: true }))) return refuse('The IR preview could not be stopped, so ' + name + ' was not previewed.');
    if (ui.previewing && !(await stopCapturePreview({ quiet: true }))) return refuse('The current live preview could not be stopped, so ' + name + ' was not previewed.');
    let cns;
    try { cns = captureBytes(bundle); } catch { return refuse('The capture download is unreadable.'); }

    ui.previewBusy = true;
    ui.previewName = name;
    ui.lastAction = 'Preparing live preview: ' + name;
    pushPreviewState();
    renderStatus();
    let reply = null, error = '';
    try {
      reply = await NanoTransfer.previewCapture({ cns, meta }, (i, n) => {
        ui.lastAction = 'Previewing ' + name + ': sending ' + i + ' / ' + n;
        renderStatus();
      });
    } catch (err) {
      error = 'Live preview failed: ' + err.message;
    }
    ui.previewBusy = false;
    ui.lastAction = '';
    if (!reply || !reply.ok || !state.connected) {
      ui.previewName = '';
      return refuse(error || (state.connected ? 'The pedal refused the live preview' + (reply && reply.message ? ': ' + reply.message : '.') : ''));
    }
    ui.previewing = true;
    ui.previewName = name;
    startPreviewKeepAlive();
    pushPreviewState();
    toast('Previewing ' + name + '. Click Stop Preview to end it.');
    render();
    return true;
  }

  // After a confirmed stop the state is read again, as the official app does (and as after an IR audition): while the
  // pedal plays a preview its state reports the previewed capture, so without a read the editor kept showing that
  // capture's name after the stop (seen in the native edition on the pedal, 2026-10-24); the read shows the preset's own.
  async function refreshAfterCapturePreviewStop() {
    if (!state.connected) return;
    if (!(await NanoLive.readCurrentState(6000))) log('Live preview stopped; the current preset state could not be read.');
  }

  // true once the pedal confirmed the stop. Otherwise the preview stays marked active (it may still be playing),
  // the keep-alive keeps running, and the toolbar shows Stop Preview again. reread: false skips the state read
  // (quitting).
  async function stopCapturePreview({ quiet = false, reread = true } = {}) {
    if (!ui.previewing) { if (!ui.previewBusy) pushPreviewState(); return !ui.previewBusy; }
    if (ui.previewBusy) return false;
    if (!state.connected) return false;
    ui.previewBusy = true;
    ui.lastAction = 'Stopping live preview';
    pushPreviewState();
    renderStatus();
    let result = null, error = '';
    try {
      result = await NanoTransfer.stopAudition('capture');
    } catch (err) {
      error = err.message;
    }
    ui.previewBusy = false;
    ui.lastAction = '';
    if (!result || !result.ok) {
      const message = 'The pedal did not confirm stopping the live preview' + (error ? ': ' + error : '.') + ' It may still be playing.';
      if (!quiet) toast(message);
      pushPreviewState(quiet ? '' : message);
      render();
      return false;
    }
    ui.previewing = false;
    ui.previewName = '';
    stopKeepAliveIfIdle();
    pushPreviewState();
    if (!quiet) toast('Live preview stopped.');
    render();
    if (reread) await refreshAfterCapturePreviewStop();
    return true;
  }

  // Every action that saves or changes the preset (Save, Save as, switching, Discard, Rename, Delete, footswitch
  // assignment, the slot scan, reordering, deleting an IR) first ends any audition and waits for the pedal's 149.
  // If the stop isn't confirmed the action is refused: the pedal may still be playing the audition.
  async function stopAnyAudition(action) {
    if (!auditioning()) return true;
    if (ui.previewBusy || irAudition.busy) { toast('A preview is starting or stopping. Try ' + action + ' again in a moment.'); return false; }
    const ok = (!ui.previewing || await stopCapturePreview({ quiet: true })) && (!irAudition.active || await stopIRPreview({ quiet: true }));
    if (!ok) toast('The pedal did not confirm stopping the preview, so ' + action + ' did not happen. Stop the preview and try again.');
    return ok;
  }
  window.__stopAnyAudition = stopAnyAudition;
  window.__auditioning = auditioning;

  // Quitting during an audition (src/quit-guard.js): the shell holds the quit and runs this, which ends whatever is
  // auditioned (148) and waits for the pedal's 149. The shell waits at most 1.5 s and quits either way. A start or
  // stop already on its way finishes first; no state read afterwards.
  async function stopAuditionsForQuit() {
    if (!auditioning()) return { active: false, ok: true };
    if (!state.connected) return { active: true, ok: false };
    if (ui.previewBusy || irAudition.busy) await waitUntil(() => !ui.previewBusy && !irAudition.busy, 1400);
    const capture = !ui.previewing || await stopCapturePreview({ quiet: true, reread: false });
    const ir = !irAudition.active || await stopIRPreview({ quiet: true, reread: false });
    return { active: true, ok: capture && ir && !auditioning() };
  }
  window.__stopAuditionsForQuit = stopAuditionsForQuit;

  // The pedal switched presets itself (footswitch) during an audition: end it anyway (the stop is sent, best effort)
  // and forget it, so the keep-alive stops and the toolbar and inspector don't show an audition of the old preset.
  function endAuditionsAfterPedalPresetChange() {
    if (!auditioning()) return;
    log('The pedal changed presets during a preview; ending the preview.');
    for (const [kind, active] of [['capture', ui.previewing], ['ir', !!irAudition.active]]) {
      if (active) NanoTransfer.stopAudition(kind).catch(err => log('Preview stop after a preset change: ' + err.message));
    }
    ui.previewing = false; ui.previewName = '';
    irAudition.active = null;
    stopPreviewKeepAlive();
    if (ui.pendingIRSlotTarget) clearPendingIRSlotTarget();
    pushPreviewState();
    toast('The pedal switched presets, so the preview ended.');
    render();
  }

  window.__previewCapture = receivePreview;
  window.__stopCapturePreview = stopCapturePreview;
  if (window.nanoCloud && window.nanoCloud.onPreview) window.nanoCloud.onPreview(receivePreview);

  window.__getCabIRState = () => ({ connected: !!state.connected, on: !!(state.connected && state.cabIR.on) });
  window.__toggleCabIR = async function () {
    if (!state.connected) {
      const error = 'Connect your Nano Cortex before toggling Cab / IR.';
      toast(error); notifyCabIRState(true); return { ok: false, error };
    }
    const on = !Boolean(state.cabIR.on);
    await selectCabIRSlot(on ? (state.cabIR.lastActiveSlot || 1) : 0);
    render();
    return { ok: true, on: Boolean(state.cabIR.on) };
  };

  // Replies an action waits for (delete ack type 51, footswitch assignment ack type 30): writeAndAwait() sends a
  // frame and resolves with the reply's protobuf fields, or null if the write failed or nothing came within 10 s.
  // While a waiter is registered its reply type is consumed here instead of reaching the core's parsers.
  const replyWaiters = new Map(); // message type -> resolve(fields | null)
  // onSent: called when the write went out, so that no answer can be told from nothing sent.
  // mine: false for an answer of that type that belongs to something else.
  // An answer counts from the moment the frame is written, not from when it was handed over: it can wait in the queue, and a
  // save waits for edits first and may not go out at all. An answer that comes in that time is for an earlier one.
  function writeAndAwait(label, frame, replyType, ms = 10000, onSent = () => {}, mine = () => true) {
    return new Promise((resolve) => {
      // (An answer can come before the write is reported as done. A write that is never reported holds nobody up.)
      const done = (f) => { if (f && !mine(f)) return; clearTimeout(timer); if (replyWaiters.get(replyType) === done) replyWaiters.delete(replyType); resolve(f ? Promise.race([written, new Promise(r => setTimeout(r, ms))]).then(() => f) : null); };
      let timer = setTimeout(() => done(null), ms + EDITS_MS);
      goingOut.set(frame, () => { replyWaiters.set(replyType, done); clearTimeout(timer); timer = setTimeout(() => done(null), ms); });
      const written = writeC304(label, frame).then((sent) => { goingOut.delete(frame); if (sent) onSent(); else done(null); });
    });
  }
  const goingOut = new WeakMap();   // a frame -> what to do right before it is written
  // Saves (type 3) and renames (111) that went out and were not answered (type 4, 112) yet, by the preset's index. An answer
  // names the preset but not the save, so while an earlier one is missing, the next answer can be that one's. `earlier`: the
  // frame -> how many were missing when it went out; none for one that did not go out.
  const saves = { missing: new Map(), earlier: new WeakMap() }, renames = { missing: new Map(), earlier: new WeakMap() };
  const asksFor = { 3: saves, [MSG.RenamePresetRequest]: renames }, answersTo = { 4: saves, [MSG.RenamePresetResponse]: renames };
  // For writeAndAwait: whether an answer is for the preset at `index`. While an earlier one to a frame like this is missing, only
  // once every answer is in, all good. `unsure`: one came that names no preset. The pedal leaves zeros out of its state, so it can
  // be preset 1's, but no recording shows one: it counts for nothing here, whoever waits looks at the list.
  function ownAnswer(index, sent, frame) {
    let doubt = false;
    const mine = (f) => {
      if (!f[3]) { mine.unsure = true; return false; }
      if (fieldValue(f, 3) !== index) return false;
      if (!sent || !sent.earlier.get(frame)) return true;
      doubt = doubt || fieldValue(f, 4) !== 1;
      return !doubt && !sent.missing.get(index);
    };
    mine.unsure = false;
    return mine;
  }
  const coreMayGo = fxReads.mayGo;
  fxReads.mayGo = (payload) => {
    if (!coreMayGo(payload)) return false;
    const sent = asksFor[frameType(payload)];
    if (sent) {
      const index = fieldValue(framePayloadFields(payload), 3), missing = sent.missing.get(index) || 0;
      sent.earlier.set(payload, missing);
      sent.missing.set(index, missing + 1);
    }
    const go = goingOut.get(payload);
    if (go) { goingOut.delete(payload); go(); }
    return true;
  };
  // The link refused it: the pedal has no such save or rename to answer. (Unless an answer came all the same.)
  const coreRefused = fxReads.refused;
  fxReads.refused = (payload) => {
    const sent = asksFor[frameType(payload)];
    if (sent && sent.earlier.has(payload)) {
      const index = fieldValue(framePayloadFields(payload), 3), missing = sent.earlier.get(payload);
      if ((sent.missing.get(index) || 0) > missing) sent.missing.set(index, missing);
      sent.earlier.delete(payload);
    }
    return coreRefused(payload);
  };
  const fieldValue = (f, n) => (f && f[n] && f[n][0] ? f[n][0].value : 0);
  const coreOnC305ForReplies = window.onC305;
  window.onC305 = function (event, ...rest) {
    try {
      const v = event && event.target && event.target.value;
      const d = v && v.buffer ? new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength || v.buffer.byteLength) : null;
      if (d && presetMoveProtocolPending && frameType(d) === MSG.PresetDirtyStateChanged) {
        log('Ignoring transient preset-dirty notification during preset reorder.');
        return;
      }
      if (d && d.length >= 6 && (d[1] & 0xC0) === 0xC0) {
        const type = d[d.length - 4] | (d[d.length - 3] << 8) | (d[d.length - 2] << 16) | (d[d.length - 1] << 24);
        const sent = answersTo[type];
        const named = sent && parseProtoFields(d.slice(2, d.length - 4));
        if (named && named[3]) { const index = fieldValue(named, 3); sent.missing.set(index, Math.max(0, (sent.missing.get(index) || 0) - 1)); }
        const waiter = replyWaiters.get(type);
        if (waiter) { waiter(parseProtoFields(d.slice(2, d.length - 4))); return; }
      }
    } catch { /* fall through to the core */ }
    return coreOnC305ForReplies.apply(this, [event, ...rest]);
  };

  // ------------------------------------------------------------------ session recording
  // Every packet in both directions, with timestamps and the log lines around
  // them, saved as JSON. These recordings are the ground truth for the protocol.
  const rec = { on: false, started: 0, events: [], lines: [] };
  function recordEvent(dir, bytes, label) {
    if (!rec.on) return;
    const e = { t: Date.now() - rec.started, dir, hex: hex(bytes) };
    if (label) e.label = label;
    rec.events.push(e);
  }
  // Wrap the write characteristic once per connection so TX bytes are seen here.
  function tapC304() {
    const c = state.c304;
    if (!c || c.__tapped) return;
    const real = (c.writeValueWithResponse || c.writeValue).bind(c);
    state.c304 = { __tapped: true, writeValueWithResponse: (p) => {
      recordEvent('tx', p, ui.lastTxLabel);
      return Promise.resolve().then(() => real(p)).catch((err) => { writeFailed(err); throw err; });
    } };
  }
  // RX: wrap the core's notification handler (connectNano looks it up by name on connect).
  const coreOnC305 = window.onC305;
  window.onC305 = function (event) {
    if (rec.on) recordEvent('rx', new Uint8Array(event.target.value.buffer.slice(0)));
    return coreOnC305.call(this, event);
  };
  // toFolder: save straight into the recordings folder without asking (Developer tools turned off mid-recording).
  function toggleRecording(toFolder) {
    if (!rec.on && !devTools) return;   // Record is a developer tool
    if (!rec.on) {
      Object.assign(rec, { on: true, started: Date.now(), events: [], lines: [] });
      toast('Recording every packet. Click Record again to save the file.');
    } else {
      rec.on = false;
      const name = 'nano-session-' + new Date(rec.started).toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
      const data = {
        app: 'nano-cortex-editor', recorded: new Date(rec.started).toISOString(), demo: ui.demo,
        device: (state.device && state.device.name) || null, preset: state.selectedPreset,
        events: rec.events, log: rec.lines,
      };
      const json = JSON.stringify(data, null, 1);
      if (toFolder === true && shellBridge && shellBridge.saveRecording) shellBridge.saveRecording(name, json).catch(() => {});
      else {
        const a = el('a', { href: URL.createObjectURL(new Blob([json], { type: 'application/json' })), download: name });
        document.body.append(a); a.click(); a.remove();
      }
      toast('Saving ' + rec.events.length + ' packets as ' + name);
    }
    renderStatus();
  }
  $('recBtn').addEventListener('click', () => toggleRecording());
  window.__rec = rec;

  // ------------------------------------------------------------------ core hooks
  window.log = function (message) {
    const text = String(message);
    const cls = text.startsWith('TX ') ? 'tx' : /^ERROR|failed/i.test(text) ? 'er' : /^RX|C305|CURRENT STATE|FE /.test(text) ? 'rx' : '';
    ui.logs.push({ ts: new Date().toLocaleTimeString(), text, cls, seq: ++ui.logSeq });
    if (ui.logs.length > 1000) ui.logs.splice(0, ui.logs.length - 1000);
    if (cls === 'tx') {
      const label = text.slice(3).split(':')[0];
      if (!ui.scanning && !ui.backupBusy && !ui.restoreBusy) ui.lastAction = 'Sent: ' + label;
      ui.lastTxLabel = label;
    }
    if (rec.on) rec.lines.push({ t: Date.now() - rec.started, text });
    bleTrack(text);
    if (/^Connect failed:/.test(text) && !ble.restart) { ui.connectError = friendlyConnectError(text.replace(/^Connect failed:\s*/, '')); ui.connectHelp = /show(ed)? up|Bluetooth is off/.test(ui.connectError); }
    if (ui.drawerOpen) renderLog();
    renderStatusSoon();
    console.log(text);
  };

  window.setStatus = function (text, connected = false) {
    ui.connText = text;
    if (connected) {
      tapC304();
      if (!ui.demo) bleResult('ok');   // C304/C305 found: the shell remembers this device
      ui.cabIRLoadPaused = false;
      ui.cabIRLoadTimedOut = null;
      const d = window.__dev;
      if (d && !d.settingsRequestedForConnection) {
        // Read the global mute state as soon as the pedal is available so the
        // header control is usable without first opening Settings → Device.
        d.settingsRequestedForConnection = true;
        requestDeviceSettings();
      }
      void refreshBackupRecoveryBanner();
      void refreshRestoreRecoveryBanner();
    }
    if (!connected && /disconnect/i.test(text)) {
      ui.links++;
      for (const sent of [saves, renames]) { sent.missing.clear(); sent.earlier = new WeakMap(); }
      for (const end of [...replyWaiters.values()]) end(null);   // no answer to anything sent on this connection can come any more
      ui.slotsLost = false;
      ui.usage = null;   // (a scan of that pedal's presets)
      releaseLink();
      ui.cabIRLoadPaused = false;
      ui.cabIRLoadTimedOut = null;
      ui.cabIRLoadQueue.length = 0;
      ui.cabIRLoadActive = null;
      ui.slotPreselect = 0;
      ui.captureSlotPreselect = 0;
      state.pendingCabAssignment = null;
      state.presetDirty = false; beginExpressionBoundary();
      rawStateReplies.length = 0;
      evictedRawStateMaxSeq = 0;
      NanoLive.reset();
      ui.presetUnknown = false;
      const d = window.__dev;
      if (d) {
        d.info = null; d.alive = null; d.settings = null; d.reading = false;
        d.settingsRequestedForConnection = false;
        d.settingsSeq = 0; d.settingsAt = 0; d.reportedMuteOutput = null; d.reportedMuteOutputRaw = null; d.muteConfirmActive = false;
        d.monitorPending = {}; d.monitorAcks.length = 0;
        clearTimeout(d.monitorReadTimer); d.monitorReadTimer = null;
      }
      const capturePreviewWasActive = ui.previewing || ui.previewBusy;
      const irPreviewWasActive = Boolean(irAudition.active) || irAudition.busy;
      stopPreviewKeepAlive();
      ui.previewing = false;
      ui.previewBusy = false;
      ui.previewName = '';
      irAudition.active = null;
      irAudition.pending = null;
      irAudition.busy = false;
      irAudition.stopping = false;
      if (capturePreviewWasActive) notifyPreviewState(false, '', 'The Nano Cortex disconnected; live preview stopped.');
      if (irPreviewWasActive) log('IR preview ended because the Nano Cortex disconnected.');
      ui.lastAction = ''; state.presetTempo = null; tempo.live = null;
    }
    if (!connected) { state.exp.loaded = false; state.exp.preset = null; }
    renderBackupRecoveryBanner();
    renderRestoreRecoveryBanner();
    render();
  };

  window.setCaptureVolumeUI = function (db) {
    state.captureVolumeDb = Number(db);
    render();
  };

  window.renderPresetSelect = () => render();
  window.renderExpPanel = () => render();
  window.setExpStatus = (text) => { state.exp.status = text; render(); };
  window.renderCaptureIR = () => render();
  window.renderCaptureIRExtraParams = () => render();
  window.render = render;
  window.toast = (text) => toast(text);
  window.askText = async (message, defaultValue = '') => {
    const input = el('input', { class: 'search', type: 'text', value: defaultValue, 'aria-label': message, spellcheck: 'false' });
    const choice = await modal({ title: message, content: input, focus: input, buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'OK', primary: true }] });
    return choice === 'ok' ? input.value : null;
  };
  window.askConfirm = async (title, text, options = {}) =>
    (await modal({ title, body: text, buttons: [{ id: 'cancel', label: options.cancel || 'Cancel' }, { id: 'ok', label: options.ok || 'OK', primary: true }] })) === 'ok';
  window.showNotice = async (title, text) => { await modal({ title, body: text, buttons: [{ id: 'ok', label: 'OK', primary: true }] }); return true; };
  window.showSaveResult = function (text, kind, detail) {
    ui.lastSave = { kind: kind || '', text: detail || text || '', at: Date.now(), token: NanoLive.presetToken() };   // what the assistants' save reports
    if (kind === 'ok') {
      if (ui.demo) demo.store(state.selectedPreset);
      toast('Saved to preset ' + state.selectedPreset + ', ' + presetName(state.selectedPreset));
    } else if (kind === 'error') {
      toast(detail || text);
    } else if (/saving/i.test(text)) {
      ui.clearOverridesOnRead = true;
      ui.lastAction = 'Saving preset ' + state.selectedPreset + '…';
    }
    render();
  };
  window.renderTunerReading = function (reading) {
    $('tunerNote').textContent = reading ? reading.note : '–';
    const cents = reading && reading.valid ? clamp(reading.deviation, -50, 50) : 0;
    const needle = $('tunerNeedle');
    needle.style.left = (50 + cents) + '%';
    needle.style.opacity = reading && reading.valid ? '1' : '0.25';
    $('tunerCents').textContent = reading && reading.valid ? (cents > 0 ? '+' : '') + cents.toFixed(1) + ' ct' : '';
    const box = $('tunerOverlay');
    box.classList.toggle('in-tune', Boolean(reading && reading.valid && (reading.centered || Math.abs(cents) <= 2)));
    box.classList.toggle('flat', Boolean(reading && reading.valid && cents < -2));
    box.classList.toggle('sharp', Boolean(reading && reading.valid && cents > 2));
    renderTuner();
  };
  // Protocol fix, not yet upstream (verified on the pedal 2026-10-08): the cab
  // mic/position write must carry the cab's index in the pedal's factory IR
  // library (field 1 of the record). Upstream sends 0 and the pedal ignores the
  // write. The index comes from the pedal's own cab settings reply, or from the
  // library list when that has been read.
  const coreCabRefresh = window.handleCabIRParamRefreshResponse;
  window.handleCabIRParamRefreshResponse = function (data) {
    try {
      const f = parseProtoFields(data.slice(2, data.length - 4));
      const rec = f[5] && f[5][0] && f[5][0].raw;
      if (rec) { const r = parseProtoFields(rec); if (r[1] && r[1][0]) state.cabIR.libraryIndex = r[1][0].value; }
    } catch { /* the index is only needed for mic/position writes */ }
    return coreCabRefresh.call(this, data);
  };
  window.setCabIRMicPosition = async function (mic, position) {
    if (irAuditioning()) {
      log('Cab mic/position ignored: stop the IR preview first.');
      return false;
    }
    if (!selectedIRIsFactory()) { log('Cab mic/position ignored: current IR is not a factory cab slot.'); return false; }
    const selectedSlot = activeIRSlot();
    const cabName = String((selectedSlot && state.irNames.get(selectedSlot)) || state.currentIR.shortName || '').trim();
    const micName = String(mic || state.cabIR.mic || '').trim();
    const factoryIR = (state.library.irFactory || []).find(x => sameName(x.name, cabName));
    let index = factoryIR ? factoryIR.index : state.cabIR.libraryIndex;
    if (!Number.isInteger(index)) index = null;
    if (!cabName || !micName || !Number.isInteger(index)) { log('Cab mic/position ignored: the cab\'s library index is unknown (read the cab first).'); return false; }
    const pos = clamp(Math.round(Number(position || state.cabIR.position || 1)), 1, 6);
    state.cabIR.mic = micName;
    state.cabIR.position = pos;
    const cab = new TextEncoder().encode(cabName), m = new TextEncoder().encode(micName);
    const inner = [0x08, ...encodeVarint(index), 0x12, cab.length, ...cab, 0x18, pos - 1, 0x22, m.length, ...m];
    const writePromise = writeC304('Cab mic/position ' + micName + ' pos ' + pos, new Uint8Array([inner.length + 6, 0xC0, 0x1A, inner.length, ...inner, 0x5E, 0, 0, 0]));
    cabMicPositionWritePromise = writePromise;
    const written = await writePromise;
    render();
    return written;
  };

  // Gate reduction read-back (verified on the pedal 2026-10-08): the state dump's
  // field 53 is a float32 holding (percent + 108) / 255. Upstream doesn't read it. Values outside that range are kept
  // as they are (NanoLive.gate).
  //
  // Library-referenced capture/cab (hardware, 2026-10-08): field 11 (capture position) or field 12 (cab slot)
  // reads 6, one past the range, when the preset plays the item straight from the library. Upstream turns that
  // into capture slot 26 and asks for cab settings of a slot that doesn't exist. The flags are set before the
  // core parse because the core requests the cab settings at its end.
  function expressionRangeFor(key) {
    return state.exp.loaded && state.exp.preset === state.selectedPreset
      ? EXP_RANGES.find(target => target.key === key && state.exp.ranges[key] && state.exp.ranges[key].on) : null;
  }
  function noteExpressionLocalOverride(key, kind, value) {
    if (!state.exp.loaded || state.exp.preset !== state.selectedPreset) return;
    if (kind === 'bypass') {
      if (EXP_BYPASS.some(target => target.key === key && state.exp.bypass[key] && state.exp.bypass[key].on)) {
        ui.expressionLocalOverrides.set('bypass:' + key, { kind, key, value: Boolean(value) });
      }
      return;
    }
    const target = expressionRangeFor(key);
    if (!target) return;
    if (target.block) {
      const param = NanoLive.expressionAmountParam(state.blocks[target.block]);
      if (param && kind === 'param' && value && value.index === param.index) {
        ui.expressionLocalOverrides.set('range:' + key, { kind, key, value: param.value });
      }
    } else if (kind === 'range') {
      ui.expressionLocalOverrides.set('range:' + key, { kind, key, value });
    }
  }
  function restoreExpressionLocalOverrides() {
    let changed = false;
    for (const entry of ui.expressionLocalOverrides.values()) {
      if (entry.kind === 'bypass') {
        const targetDef = EXP_BYPASS.find(target => target.key === entry.key);
        const target = targetDef && NanoLive.expressionTargetState(targetDef);
        if (target && target.get() !== entry.value) { target.set(entry.value); changed = true; }
      } else if (entry.key === 'level') {
        if (state.captureVolumeDb !== entry.value) { state.captureVolumeDb = entry.value; changed = true; }
      } else if (['gain', 'bass', 'mid', 'treble'].includes(entry.key)) {
        if (state.amp[entry.key] !== entry.value) { state.amp[entry.key] = entry.value; changed = true; }
      } else if (entry.key === 'gate') {
        if (NanoLive.gate.setPercent(entry.value)) changed = true;
      } else if (state.blocks[entry.key]) {
        const param = NanoLive.expressionAmountParam(state.blocks[entry.key]);
        if (param && param.value !== entry.value) { param.value = entry.value; changed = true; }
      }
    }
    return changed;
  }
  const coreApplyFXEnabledStates = window.applyFXEnabledStatesFromCurrentState;
  window.applyFXEnabledStatesFromCurrentState = function (fields) {
    const result = coreApplyFXEnabledStates.apply(this, arguments);
    if (applyPendingBypassTargets()) render();
    return result;
  };
  let lastRawStateSeq = 0;
  let lastRawStateReply = null;
  let evictedRawStateMaxSeq = 0;
  const rawStateReplies = [];
  const MAX_RAW_STATE_REPLIES = 64;
  function parseStrictCabIRParts(fullName) {
    const parts = String(fullName || '').split('/').map((x) => x.trim()).filter(Boolean);
    if (parts.length < 3) return { baseName: '', mic: '', position: null };
    const posToken = parts[parts.length - 1];
    const mic = parts[parts.length - 2];
    const posRaw = /^\d+$/.test(posToken) ? Number(posToken) : NaN;
    // Wire positions are 0..5 (1..6 in UI); reject missing, non-integer, negative, or out-of-range values.
    const position = Number.isInteger(posRaw) && posRaw >= 0 && posRaw <= 5 ? posRaw + 1 : null;
    return { baseName: parts.slice(0, parts.length - 2).join('/'), mic, position };
  }
  const coreParseState = window.parseBufferedCurrentState;
  window.parseBufferedCurrentState = function () {
    const bytes = state.stateBytes.slice();
    let src = null;
    let rawReply = null;
    const presetLoadBoundary = state.protocol.presetLoad;
    try {
      if (bytes.length) {
        const f = parseProtoFields(bytes);
        const v = (n) => (f[n] && f[n][0] && f[n][0].wire === 0 ? f[n][0].value : 0);
        src = { bank: Math.min(5, Math.max(1, v(9) || 1)), pos: v(11), cab: v(12) };
        state.capture.fromLibrary = src.pos > 5;
        state.cabIR.fromLibrary = src.cab > 5;

        // Capture raw wire state straight from bytes BEFORE coreParseState or pendingIRSlotTarget overrides run.
        const rawPreset = f[13] && f[13][0] && f[13][0].wire === 0 ? (f[13][0].value + 1) : null;
        const rawCap = f[32] && f[32][0] && f[32][0].wire === 2 ? parseSelectedCaptureState(f[32][0].raw) : null;
        const rawCapName = rawCap && rawCap.name && !/^capture\s+\d+$/i.test(rawCap.name) ? rawCap.name : '';
        const rawIr = f[33] && f[33][0] && f[33][0].wire === 2 ? parseSelectedIRState(f[33][0].raw) : null;
        const rawIrFullName = rawIr ? (rawIr.fullName || '') : '';
        const rawIrParts = rawIr ? parseStrictCabIRParts(rawIrFullName || rawIr.shortName || '') : { baseName: '', mic: '', position: null };
        const rawIrShort = rawIr && rawIr.shortName && !/^ir\s+\d+$/i.test(rawIr.shortName)
          ? rawIr.shortName
          : (rawIrParts.baseName || '');
        const rawMic = rawIr ? rawIrParts.mic : '';
        const rawPosition = rawIr ? rawIrParts.position : null;
        lastRawStateSeq += 1;
        rawReply = {
          seq: lastRawStateSeq,
          at: Date.now(),
          preset: rawPreset,
          cabSlot: src.cab,
          cabOn: src.cab > 0,
          irPresent: Boolean(rawIr),
          irShortName: rawIrShort,
          irFullName: rawIrFullName,
          mic: rawMic,
          position: rawPosition,
          micVerified: Boolean(rawIr && rawMic && Number.isInteger(rawPosition) && rawPosition >= 1 && rawPosition <= 6),
          capPresent: Boolean(rawCap),
          capName: rawCapName,
        };
        lastRawStateReply = rawReply;
        rawStateReplies.push(rawReply);
        if (rawStateReplies.length > MAX_RAW_STATE_REPLIES) {
          const evicted = rawStateReplies.splice(0, rawStateReplies.length - MAX_RAW_STATE_REPLIES);
          if (evicted.length) evictedRawStateMaxSeq = Math.max(evictedRawStateMaxSeq, evicted[evicted.length - 1].seq);
        }
      }
    } catch { /* the core parse below logs malformed dumps */ }
    let r;
    cabTone.parsing = true;
    try { r = coreParseState.apply(this, arguments); }
    catch (err) { log('ERROR: state parse failed: ' + err.message); }
    // Never carry over prior micFromState when a real wire state dump omits field 33 or reports an invalid mic/position.
    if (rawReply && !rawReply.micVerified) state.cabIR.micFromState = false;
    // (cabTone.stateParsed() at the end: the slot and the name are settled below.)
    if (src && src.pos > 5) {
      Object.assign(state.capture, { selectedSlot: null, lastActiveSlot: null, activeSlot: null });
      log('Capture comes straight from the library: ' + (state.currentCapture.name || 'unknown') + ' (position ' + src.pos + ')');
    } else if (src && src.pos > 0) {
      // The absolute slot is (bank - 1) * 5 + position. Upstream matches by name only, which picks the first
      // of two slots holding the same capture, and falls back to the bare position when names aren't read yet.
      const abs = (src.bank - 1) * 5 + src.pos;
      const name = state.currentCapture.name;
      if (!captureSlotByName(name) || sameName(state.captureNames.get(abs), name)) Object.assign(state.capture, { selectedSlot: abs, lastActiveSlot: abs });
    }
    if (src && src.cab > 5) {
      state.cabIR.selectedSlot = null;
      log('Cab comes straight from the library: ' + (state.currentIR.shortName || 'unknown') + ' (slot ' + src.cab + ')');
    }
    const pendingIRTarget = ui.pendingIRSlotTarget;
    if (pendingIRTarget) {
      if (presetLoadBoundary || Number(state.selectedPreset) !== pendingIRTarget.preset) clearPendingIRSlotTarget(pendingIRTarget);
      else {
        // A read queued by an earlier click can report the previous slot. Keep
        // the newest selection optimistic until the final read-back settles.
        state.cabIR.fromLibrary = false;
        state.cabIR.on = pendingIRTarget.slot > 0;
        state.cabIR.selectedSlot = pendingIRTarget.slot;
        state.cabIR.stateSlot = pendingIRTarget.slot;
        if (pendingIRTarget.slot > 0) state.cabIR.lastActiveSlot = pendingIRTarget.slot;
        if (pendingIRTarget.currentIR) state.currentIR = { ...pendingIRTarget.currentIR };
      }
    } else if (src && src.cab >= 1 && src.cab <= 5) {
      // Field 12 is the exact slot; matching by IR name can select another slot
      // when the same IR is stored more than once.
      state.cabIR.selectedSlot = src.cab;
      state.cabIR.lastActiveSlot = src.cab;
    }
    cabTone.stateParsed();
    try {
      const all = parseProtoFields(bytes);
      const fw = all[24] && all[24][0] && all[24][0].wire === 2 ? new TextDecoder().decode(Uint8Array.from(all[24][0].raw)).trim() : '';
      if (/^\d+\.\d+/.test(fw)) state.firmware = fw; // field 24: firmware version string
      if (bytes.length && NanoLive.gate.setFromDump(all)) render();
    } catch { if (bytes.length && NanoLive.gate.setRaw(null)) render(); }   // unreadable: not the last preset's amount
    try { tempoFromDump(parseProtoFields(bytes)); } catch { /* keep the tempo shown */ }
    followExp();   // a new preset (app, footswitch) or a fresh connection: read its expression assignments
    // After a preset load or a save the dump is the new reference: local edits of expression targets are in it.
    if (bytes.length && (presetLoadBoundary || ui.clearOverridesOnRead)) {
      ui.clearOverridesOnRead = false;
      ui.expressionLocalOverrides.clear();
    }
    NanoLive.reapplyExpression();   // the dump has the stored values; the pedal's position is on top of them
    if (applyPendingBypassTargets()) render();
    return r;
  };

  const captureSlotByName = (name) => { for (const [i, n] of state.captureNames) if (name && sameName(n, name)) return i; return 0; };
  // Two slots can hold the same cab: the selected one counts when it fits. The core takes the first by name, so it read the
  // wrong slot's level and showed that slot as the one in use.
  const coreIRSlotIndex = window.currentIRSlotIndex;
  window.currentIRSlotIndex = function () {
    const sel = state.cabIR.selectedSlot;
    return sel >= 1 && sel <= 5 && state.currentIR.shortName && sameName(state.irNames.get(sel), state.currentIR.shortName) ? sel : coreIRSlotIndex.apply(this, arguments);
  };
  // A library-referenced cab has no slot to read settings from.
  const coreCabParamRefresh = window.requestCabIRParamRefresh;
  window.requestCabIRParamRefresh = function () {
    if (state.cabIR.fromLibrary || !state.cabIR.on) state.cabIR.paramsLoaded = false;
    if (!state.cabIR.on) cabTone.off = true;
    else if (cabTone.off) { cabTone.off = false; cabTone.forget(); }   // switched on (here or on the pedal): read first
    if (state.cabIR.fromLibrary) { log('Cab/IR param refresh skipped: the cab comes straight from the library.'); return Promise.resolve(); }
    state.cabIR.paramsLoaded = true;   // the core clears it when it asks; it doesn't for a slot it can't tell
    const done = coreCabParamRefresh.apply(this, arguments);
    if (state.cabIR.paramsLoaded) state.cabIR.paramsLoaded = false;
    else {
      const ask = { place: cabTone.parsing ? null : cabTone.place(), parsing: cabTone.parsing, at: Date.now(), sentAt: Infinity };
      cabTone.asked.push(ask);
      void done.then(() => { ask.sentAt = Date.now(); });
    }
    return done;
  };
  // The cab's level and filters come in a reply of their own after the state, and only for a cab that is on and in a
  // slot. Until then `state.cabIR` still holds the last cab's. So they count as known only for the cab (this load of the
  // preset, this slot, this name) they were reported for, or that the user or an assistant set them for. (The demo knows
  // the values of the cabs in its slots.)
  const CAB_PARAMS = { 0x2D: 'level', 0x35: 'highPass', 0x3D: 'lowPass' };   // in a type-94 write
  const cabTone = {
    token: null, at: '', values: new Set(), asked: [], off: false, parsing: false, freshAt: 0,
    place: () => [NanoLive.presetToken(), state.cabIR.fromLibrary ? 'library' : activeIRSlot(), String(state.currentIR.shortName || '').trim().toLowerCase()].join('|'),
    current: () => cabTone.token !== null && cabTone.token === NanoLive.presetToken() && (!state.cabIR.on || cabTone.at === cabTone.place()),
    known: (value) => Boolean((ui.demo && !state.cabIR.fromLibrary) || (cabTone.current() && cabTone.values.has(value))),
    allKnown: () => Object.values(CAB_PARAMS).every(cabTone.known),
    // Nothing more to wait for: the values are here, or the pedal won't report any.
    settled: () => !state.cabIR.on || Boolean(state.cabIR.fromLibrary) || cabTone.allKnown(),
    // The core asks while it reads a state, before that read has said which load it belongs to: the first one of a
    // connection has no number yet, and a read can show another preset. So the place is filled in once it is read.
    stateParsed() {
      cabTone.parsing = false;
      for (const a of cabTone.asked) if (a.parsing) Object.assign(a, { parsing: false, place: NanoLive.presetSettled() ? cabTone.place() : null });
    },
    forget() { cabTone.token = null; cabTone.values.clear(); cabTone.freshAt = 0; },
    note(values) {
      if (!cabTone.current()) { cabTone.token = NanoLive.presetToken(); cabTone.at = cabTone.place(); cabTone.values = new Set(); }
      for (const v of values) cabTone.values.add(v);
    },
  };
  const coreCabReply = window.handleCabIRParamRefreshResponse;
  window.handleCabIRParamRefreshResponse = function () {
    // Replies come in the order they were asked for; one that never came doesn't count for the next.
    while (cabTone.asked.length && Date.now() - cabTone.asked[0].sentAt > 1500) cabTone.asked.shift();
    const asked = cabTone.asked.shift();
    const { levelDb, highPassHz, lowPassHz } = state.cabIR;
    if (asked && asked.place === cabTone.place()) {
      const result = coreCabReply.apply(this, arguments);
      if (state.cabIR.paramsLoaded) { cabTone.freshAt = Date.now(); cabTone.note(Object.values(CAB_PARAMS)); NanoLive.edits.seen(key => /^cab:/.test(key), asked.at); render(); }
      return result;
    }
    const result = coreCabReply.apply(this, arguments);   // another cab's: only its list of mics is of use
    Object.assign(state.cabIR, { levelDb, highPassHz, lowPassHz, paramsLoaded: false });
    render();
    return result;
  };
  // ---------------- effects the editor doesn't know (newer firmware)
  // The pedal reports only a model id per FX slot (state-dump fields 48–52); names and parameters come from
  // upstream's tables. Upstream turns an id it can't map into an empty slot ("None"). We keep the block at
  // 'None' inside the core, so nothing in core.js writes or reads its parameters, and remember the id in
  // `block.unknownId` so the UI can say what it is. Allowed on such a block: on/off and choosing a known effect.
  const FX_MODEL_FIELDS = { pre1: 48, pre2: 49, post1: 50, post2: 51, post3: 52 };
  const unknownFx = (key) => !!(state.blocks[key] && state.blocks[key].unknownId);
  const loggedUnknown = new Set();
  const coreApplyModels = window.applyFXModelsFromCurrentState;
  window.applyFXModelsFromCurrentState = function (fields) {
    const skipped = state.protocol.skipFXModelApply && !state.protocol.presetLoad;   // the core leaves the models alone
    const r = coreApplyModels.apply(this, arguments);
    if (skipped) return r;
    let fw = '';
    try { fw = fields[24] && fields[24][0] && fields[24][0].wire === 2 ? new TextDecoder().decode(Uint8Array.from(fields[24][0].raw)).trim() : ''; } catch { /* below */ }
    fw = fw || state.firmware || 'unknown';
    for (const [key, n] of Object.entries(FX_MODEL_FIELDS)) {
      const b = state.blocks[key];
      const entry = fields[n] && fields[n][0];
      const raw = entry && entry.raw ? Array.from(entry.raw) : [];
      const id = raw.map(x => x.toString(16).padStart(2, '0').toUpperCase()).join('');
      // An absent field or an all-zero id is an empty slot; a mapped id is a known effect.
      const unknown = raw.some(x => x) && !findModelByCurrentStateID(b, id) && b.model === 'None';
      if (!unknown) { delete b.unknownId; continue; }
      b.unknownId = id;
      b.params = [];
      if (!loggedUnknown.has(key + ':' + id)) { loggedUnknown.add(key + ':' + id); log('Unknown effect id 0x' + id + ' in ' + b.title + ' (firmware ' + fw + ')'); }
    }
    return r;
  };
  // Belt and braces: no parameter write or parameter read for an unknown block, whoever asks.
  const coreSetFXParam = window.setFXParam;
  window.setFXParam = function (blockKey) {
    if (unknownFx(blockKey)) { log('Not writing a parameter of ' + state.blocks[blockKey].title + ': unknown effect'); return Promise.resolve(); }
    return coreSetFXParam.apply(this, arguments);
  };
  const coreNextParamRefresh = window.requestNextFXParamRefresh;
  window.requestNextFXParamRefresh = function () {
    state.paramRefreshQueue = state.paramRefreshQueue.filter(k => !unknownFx(k));
    return coreNextParamRefresh.apply(this, arguments);
  };
  const coreSetFXModel = window.setFXModel;
  window.setFXModel = function (blockKey, modelName) {
    const b = state.blocks[blockKey];
    if (b && b.models.some(m => m.name === modelName && m.id)) delete b.unknownId;   // a known effect replaces it
    return coreSetFXModel.apply(this, arguments);
  };

  // ---------------- firmware newer than the one the editor was tested with
  // Numeric per component, suffixes ignored ("2.2.1+06d34443" is 2.2.1). null when it isn't a version.
  function parseFirmware(s) {
    const m = /^\s*v?(\d+(?:\.\d+)*)/.exec(String(s || ''));
    return m ? m[1].split('.').map(Number) : null;
  }
  // -1, 0 or 1; null when either side isn't a version.
  function compareFirmware(a, b) {
    const x = parseFirmware(a), y = parseFirmware(b);
    if (!x || !y) return null;
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  }
  const firmwareIsNewer = (fw) => compareFirmware(fw, COMPAT.testedFirmware) === 1;
  window.__firmware = { parse: parseFirmware, compare: compareFirmware, isNewer: firmwareIsNewer, tested: COMPAT.testedFirmware };
  // Once per firmware version (settings.firmwareWarned), after connecting; a quiet banner, never a modal.
  function checkFirmware() {
    const fw = state.firmware;
    if (!state.connected || !fw || ui.firmwareChecked === fw) return;
    ui.firmwareChecked = fw;
    if (!firmwareIsNewer(fw)) return;
    const version = parseFirmware(fw).join('.');
    if (pref.get('firmwareWarned', '') === version) return;
    pref.set('firmwareWarned', version);
    log('Firmware ' + fw + ' is newer than ' + COMPAT.testedFirmware + ', the version this editor was tested with');
    $('fwNotice').hidden = false;
  }
  $('fwNoticeClose').addEventListener('click', () => { $('fwNotice').hidden = true; });

  // Picking a slot (or bypassing) moves the preset off a library reference.
  for (const [fn, part] of [['setCapture', 'capture'], ['selectCaptureSlot', 'capture'], ['selectCabIRSlot', 'cabIR']]) {
    const core = window[fn];
    window[fn] = function () {
      state[part].fromLibrary = false;
      if (fn !== 'selectCabIRSlot') return core.apply(this, arguments);
      if (Number(arguments[0]) > 0) { cabTone.off = false; cabTone.forget(); }   // the new cab's level and filters are still to come
      const slot = Number(arguments[0]);
      if (!Number.isInteger(slot) || slot < 0 || slot > 5) return core.apply(this, arguments);
      clearPendingIRSlotTarget();
      const target = {
        slot,
        preset: Number(state.selectedPreset),
        currentIR: { ...state.currentIR },
        holdForPreviewStop: Boolean(irAudition.active || irAudition.busy || irAudition.pending),
      };
      ui.pendingIRSlotTarget = target;
      // Current-state replies are untagged; an older read can arrive after a newer click.
      if (target.holdForPreviewStop) holdIRSlotTargetForPreview();
      else target.timer = setTimeout(() => settlePendingIRSlotTarget(target), 2500);
      return core.apply(this, arguments);
    };
  }

  // Core asks which slot a library item should go into; resolves with the slot or null.
  function noteCabIRLoadSlot(slot) {
    const job = ui.cabIRLoadActive;
    if (!job || !slot) return;
    job.slot = slot;
    job.phase = 'sending';
    render();
  }

  window.chooseSlot = function (kind, itemName) {
    if (kind === 'capture' && ui.captureSlotPreselect) {
      const s = ui.captureSlotPreselect;
      ui.captureSlotPreselect = 0;
      return Promise.resolve(s);
    }
    if (ui.slotPreselect) {
      const s = ui.slotPreselect;
      ui.slotPreselect = 0;
      if (kind === 'cab') noteCabIRLoadSlot(s);
      return Promise.resolve(s);
    }   // "Put a library … in slot N…"
    const isCap = kind === 'capture';
    const count = isCap ? captureSlotCount() : irSlotCount();
    const names = isCap ? state.captureNames : state.irNames;
    let selected = (isCap ? activeCaptureSlot() : activeIRSlot()) || 1;
    const list = el('div', { class: 'slots', role: 'listbox', 'aria-label': 'Slots' });
    const draw = () => list.replaceChildren(...Array.from({ length: count }, (_, i) => i + 1).map(i => el('button', {
      class: 'slot' + (i === selected ? ' on' : ''), role: 'option', 'aria-selected': String(i === selected), dataset: { fk: 'pickslot-' + i },
      onclick: () => { selected = i; draw(); },
    }, el('span', { class: 'n', text: i }), el('span', { class: 't', text: names.get(i) || ((isCap ? 'Capture ' : 'IR ') + i) }), usageBadge(isCap ? 'capture' : 'cab', i))));
    draw();
    return modal({
      title: 'Which slot should hold ' + itemName + '?', wide: true, content: list,
      body: 'Whatever is in that slot on the pedal is replaced' + (usageKnown() ? ', for every preset that uses it. Counts show how many presets use each slot (scanned ' + scanTime() + ').' : ', for every preset that uses it. Which presets do isn\u2019t known' + (ui.usage ? ': the last scan stopped early.' : '.')),
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Load into slot', primary: true }],
    }).then(choice => {
      const slot = choice === 'ok' ? selected : null;
      if (kind === 'cab' && slot) noteCabIRLoadSlot(slot);
      return slot;
    });
  };

  // The core owns the protocol parsing and state updates. Observe its response to
  // advance the serialized UI queue as soon as the pedal acknowledges the write.
  const coreCabinetSlotContentResponse = window.handleCabinetSlotContentResponse;
  if (coreCabinetSlotContentResponse) {
    window.handleCabinetSlotContentResponse = function (data) {
      const pending = state.pendingCabAssignment;
      const active = ui.cabIRLoadActive;
      const matchesActive = Boolean(pending && active && pending.slot === active.slot && sameName(pending.name, active.name));
      const timedOut = !pending && ui.cabIRLoadPaused ? ui.cabIRLoadTimedOut : null;
      let accepted = false;
      try {
        const fields = parseProtoFields(Array.from(data.slice(2, data.length - 4)));
        accepted = Boolean(fields[3] && fields[3][0] && fields[3][0].value === 1);
      } catch (err) {
        log('Could not parse the library cab load response: ' + err.message);
      }

      const result = coreCabinetSlotContentResponse.apply(this, arguments);
      if (matchesActive) {
        active.responseReceived = true;
        if (accepted) {
          active.phase = 'activating';
          render();
        } else {
          void finishCabIRLoad(active, false, { acknowledged: true });
        }
      } else if (timedOut) {
        ui.cabIRLoadTimedOut = null;
        ui.cabIRLoadPaused = false;
        if (accepted) {
          state.irNames.set(timedOut.slot, timedOut.name);
          state.currentIR = { shortName: timedOut.name, fullName: timedOut.name, inBank: true, slot: timedOut.slot };
          selectCabIRSlot(timedOut.slot);
          if (ui.demo) demo.pickIR(timedOut.slot);
          toast('Cab ' + timedOut.name + ' loaded into slot ' + timedOut.slot);
        } else {
          toast('The pedal rejected the earlier IR change. You can try again.');
        }
        render();
        startNextCabIRLoad();
      }
      return result;
    };
  }

  function render() {
    syncAuditionState();
    if (ui.knobDragging) {
      ui.renderAfterKnob = true;
      return;
    }
    if (ui.renderQueued) return;
    ui.renderQueued = true;
    requestAnimationFrame(() => {
      ui.renderQueued = false;
      if (ui.knobDragging) {
        ui.renderAfterKnob = true;
        return;
      }
      renderAll();
    });
  }

  // An answer of the pedal that never came. It could still come, and it doesn't say which request it is for, so no effect
  // values are read on this connection any more (a read of an effect that is off has crashed a pedal). Where the loaded
  // preset can't be told any more either, nothing can be saved. Only a new connection settles it: the user is told and
  // offered one. The pedal keeps what it has taken; what is still on its way goes out first.
  const ANSWER_MISSING_MS = 10000;
  const linkTrouble = () => state.connected && (ui.presetUnknown && fxReads.stuck() || fxReads.overdue('state', ui.answerMissingMs || ANSWER_MISSING_MS) || fxReads.overdue('lists', ui.answerMissingMs || ANSWER_MISSING_MS));
  const mayGo = fxReads.mayGo;
  fxReads.mayGo = (payload) => {
    if (frameType(payload) === 1) setTimeout(render, (ui.answerMissingMs || ANSWER_MISSING_MS) + 50);
    return mayGo(payload);
  };
  function renderLinkNotice() {
    const on = linkTrouble();
    $('linkNotice').hidden = !on;
    if (on) $('linkNotice').querySelector('.txt').textContent = ui.presetUnknown && fxReads.stuck()
      ? 'Answers from the pedal are missing, so the editor can’t tell which preset it is on and can’t save. Connect again to go on.'
      : 'An answer from the pedal is missing. Everything else works, but effect values can’t be read until you connect again.';
  }
  const EDIT_NAMES = { 'control:0': 'Gain', 'control:1': 'Level', 'control:2': 'Bass', 'control:3': 'Mid', 'control:4': 'Treble', 'control:10': 'The capture volume',
    'control:11': 'The gate reduction', captureSlot: 'The capture', cabSlot: 'The cab', cab: 'A cab setting', mic: 'The microphone', tempo: 'The tempo', expression: 'The expression assignments' };
  function editName(key) {
    const [what, slot] = key.split(':'), fx = FX_BLOCK_KEYS.find(k => blockSlotConfig[k][what === 'switch' ? 'enableSlot' : 'modelSlot'] === Number(slot));
    return EDIT_NAMES[key] || EDIT_NAMES[what] || (fx && /^(switch|param|model)$/.test(what) ? blockSlotConfig[fx].label : 'An edit');
  }
  // Why the connection must not be given up now: something would be lost, or end without an outcome. '' when nothing would.
  function linkInUse() {
    const { edits } = NanoLive, failed = [...new Set([...refused, ...edits.failed()].map(editName))];
    if (saveRunning || state.saveBusy || ui.presetReorderBusy || ui.presetIOBusy || ui.backupBusy || ui.restoreBusy || state.fileBusy || ui.scanning || ui.uploading || NanoTransfer.busy || replyWaiters.size) return 'Wait for the current pedal operation to finish before connecting again.';
    if (failed.length) return failed.join(', ') + ' did not reach the pedal, so the connection was kept. Set it again, or click Disconnect to go on without it.';
    return edits.open() || gattWriteQueue.length || gattWritePumpRunning ? 'An edit is still on its way to the pedal. Try again in a moment.' : '';
  }
  async function connectAgain() {
    if (!state.connected || ui.connecting || refused) return;   // (refused: it is under way)
    const link = ui.links, kept = () => { const why = linkInUse(); if (why) { toast(why); render(); } return why; };
    refused = new Set();
    try {
      NanoLive.edits.flush();
      await waitUntil(() => link !== ui.links || !(NanoLive.edits.pending() || gattWriteQueue.length || gattWritePumpRunning), 3000);
      if (kept() || !(await stopAnyAudition('connecting again')) || link !== ui.links || kept()) return;   // (once more: the preview took a moment to stop)
      log('Connecting again: an answer from the pedal is missing.');
      if (ui.demo) { demo.stop(); demo.start(); return; }
      disconnect();
      await waitUntil(() => !state.connected, 3000);
      await doConnect();
    } finally { refused = null; }
  }
  $('linkNoticeConnect').addEventListener('click', () => void connectAgain());

  // ------------------------------------------------------------------ rendering
  const renderListeners = [];
  function setViewTab(tab, { notifyShell = true } = {}) {
    const next = tab === 'library' ? 'library' : 'editor';
    const prev = ui.viewTab || 'editor';
    ui.viewTab = next;
    const appEl = $('app');
    const libView = $('libraryView');
    const libBtn = $('libraryBtn');
    if (appEl) appEl.classList.toggle('view-library', next === 'library');
    if (libView) libView.hidden = next !== 'library';
    if (libBtn) {
      libBtn.classList.toggle('on', next === 'library');
      libBtn.setAttribute('aria-pressed', String(next === 'library'));
    }
    if (notifyShell && shellBridge && shellBridge.showTab) shellBridge.showTab(next);
    if (prev !== next) {
      window.dispatchEvent(new CustomEvent('nano-view-tab', { detail: { tab: next } }));
    }
    renderHead();
    for (const fn of renderListeners) { try { fn(); } catch { /* ignore */ } }
  }
  if ($('libraryBtn')) {
    $('libraryBtn').addEventListener('click', () => setViewTab(ui.viewTab === 'library' ? 'editor' : 'library'));
  }
  if (shellBridge && shellBridge.onViewTab) {
    shellBridge.onViewTab((tab) => setViewTab(tab, { notifyShell: false }));
  }

  function renderAll() {
    const fk = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.fk : null;
    notifyCabIRState();
    renderHead();
    renderLinkNotice();
    renderSide();
    renderFootswitches();
    renderChain();
    renderExpPill();
    if (!ui.editing && !tempoFocused()) renderInspector();
    metro.presetTempo = state.connected && Number(shownTempo()) > 0 ? shownTempo() : null;
    renderTempo();
    renderVeil();
    renderStatus();
    checkFirmware();
    for (const fn of renderListeners) { try { fn(); } catch { /* ignore */ } }
    if (fk) {
      const again = document.querySelector('[data-fk="' + CSS.escape(fk) + '"]');
      if (again && again !== document.activeElement) again.focus({ preventScroll: true });
    }
  }

  function renderHead() {
    const t = $('presetTitle');
    const unknown = state.connected && (ui.presetUnknown || NanoLive.presetToken() === null);
    t.replaceChildren(
      el('span', { class: 'num', text: !state.connected ? '' : unknown ? 'Preset ?' : 'Preset ' + state.selectedPreset }),
      el('span', { class: 'name', text: !state.connected ? '' : unknown ? 'Not known yet' : presetName(state.selectedPreset) })
    );
    const dirty = pedalDirtyForUI() && state.connected && !unknown;
    $('dirtyMark').hidden = !dirty;

    const busy = ui.connecting || /requesting|connecting/i.test(ui.connText);

    const cb = $('connectBtn');
    cb.textContent = ui.demo ? 'Exit demo' : state.connected ? 'Disconnect' : busy ? 'Connecting…' : 'Connect';
    cb.disabled = busy && !state.connected;
    cb.className = 'btn' + (!state.connected && !busy ? ' primary' : '');

    const opLocked = ui.backupBusy || ui.restoreBusy;
    $('saveBtn').disabled = !state.connected || unknown || opLocked;
    $('saveAsBtn').disabled = !state.connected || unknown || opLocked;
    if ($('exportBtn')) $('exportBtn').disabled = !state.connected || unknown || ui.presetIOBusy || opLocked;
    if ($('importBtn')) $('importBtn').disabled = !state.connected || unknown || ui.presetIOBusy || opLocked;
    $('saveBtn').className = 'btn' + (dirty ? ' primary' : '');
    $('discardBtn').hidden = !dirty;
    $('refreshBtn').disabled = !state.connected || ui.demo || opLocked;
    $('renameBtn').disabled = !state.connected || unknown || opLocked;
    $('tunerBtn').disabled = !state.connected;
    $('tunerBtn').classList.toggle('on', state.tuner.open);
    renderMuteButton();
  }

  function renderMuteButton() {
    const button = $('muteBtn');
    if (!button) return;
    const settings = state.connected && window.__dev && window.__dev.settings;
    const muted = Boolean(settings && settings.muteInput);
    button.disabled = !settings;
    button.classList.toggle('mute-active', muted);
    button.setAttribute('aria-pressed', String(muted));
  }

  // ------------------------------------------------------------------ preset reordering (from #14)
  // Drag a preset row onto another: 143 { 1: 4, 3: from, 4: to } (0-based; an insertion, the presets in between
  // shift by one), acked by 144 { 1: 6, 3: from, 4: to, 5: 1 }. Then the list and the current state are read back
  // from the pedal like at connect; nothing about the new order or the current preset is assumed. INVESTIGATION §12.
  const MSG_PRESET_MOVE = 143, MSG_PRESET_MOVE_REPLY = 144;
  const REORDER_TIMEOUTS = { list: 20000, state: 6000, assign: 10000, assignRead: 8000 };
  window.__reorderTimeouts = REORDER_TIMEOUTS;              // the UX test shortens them
  const canReorder = () => state.connected && !ui.presetReorderBusy && !ui.scanning && !ui.backupBusy && !ui.restoreBusy;
  const presetMoveFrame = (from, to) => buildFrame([0x08, 0x04, 0x18, ...encodeVarint(from), 0x20, ...encodeVarint(to)], MSG_PRESET_MOVE);

  // Edits are dropped when the pedal moves presets around (the phone app asks first, too).
  async function askBeforePresetReorder(sound) {
    const undone = 'the presets were not reordered';
    if (movedAway(sound, undone)) return false;
    if (!isDirtyNow()) return true;
    const current = sound.n;
    const choice = await modal({
      title: 'Save changes to ' + presetName(current) + '?',
      body: 'Reordering presets can discard edits that haven’t been saved to the pedal.',
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'discard', label: 'Don’t save' },
        { id: 'save', label: 'Save and reorder', primary: true },
      ],
    });
    if (choice && choice !== 'cancel' && movedAway(sound, undone)) return false;
    if (choice === 'save') {
      if (!(await savedFirst(sound, undone))) return false;
      if (pedalDirtyForUI()) { toast('Save the current preset before reordering.'); return false; }
      return true;
    }
    if (choice !== 'discard') return false;
    const before = NanoLive.stateReads;
    state.exp.loaded = false;
    const reloading = selectPreset(current), reloaded = { ...sound, token: NanoLive.presetToken() };
    const result = await switchResult(reloading);
    if (result !== 'taken') { if (result !== 'refused') toast('The pedal did not confirm reloading the saved preset.'); return false; }
    if (ui.demo) demo.load(current);
    if (!(await waitUntil(() => !state.protocol.presetLoad && NanoLive.stateReads > before, 7000))) {
      toast('The pedal did not confirm reloading the saved preset.');
      return false;
    }
    return !movedAway(reloaded, undone);
  }

  // The preset list and the state again, the way a connect reads them (upstream's metadata read, then the state).
  async function rereadPresetsAfterMove() {
    const before = NanoLive.stateReads;
    state.protocol.metadataLoaded = false;
    await syncMetadataAndState();
    const listed = await waitUntil(() => !state.connected || state.protocol.metadataLoaded, REORDER_TIMEOUTS.list) && state.connected && state.protocol.metadataLoaded;
    const read = await waitUntil(() => !state.connected || (NanoLive.stateReads > before && !state.protocol.presetLoad && !ui.presetUnknown), REORDER_TIMEOUTS.state + 1000) &&
      state.connected && NanoLive.stateReads > before && !ui.presetUnknown;
    if (!read && state.stateMode === 'current' && !state.stateBytes.length) state.stateMode = 'idle';
    return { listed: !!listed, read: !!read };
  }

  // From a move on (it can shift the loaded preset and the footswitches) the editor doesn't know which preset the pedal is
  // on until a state that was asked for after it was read. The list, which comes first, doesn't tell. So
  // Save, Save as, Discard and Rename stay off until a read succeeds (Refresh, a preset switch, reconnecting).
  const PRESET_UNKNOWN = 'The editor doesn’t know which preset the pedal is on. Refresh (or pick a preset) to read it again.';
  const PRESET_LOST = 'The editor can’t tell which preset the pedal is on any more, because answers from the pedal are missing. Click Connect again.';
  const presetUnknownWhy = () => (ui.presetReorderBusy ? MOVING : fxReads.stuck() ? PRESET_LOST : PRESET_UNKNOWN);
  function presetUnknownRefuses() {
    if (!ui.presetUnknown) return false;
    toast(presetUnknownWhy());
    return true;
  }

  // `seen`: the dragged preset and the one it was dropped on, as they were shown (seenPreset).
  async function movePresetOrder(source, destination, ...seen) {
    if (source === destination || ui.presetReorderBusy || !state.connected) return false;
    if (await refuseStart() || ui.presetReorderBusy) return false;
    for (const s of seen) if (s && await otherPreset(s, 'nothing was moved')) return false;
    if (ui.scanning) { toast('Wait for the slot usage scan to finish before reordering.'); return false; }
    if (saveRunning) { toast(SAVE_RUNNING); return false; }
    if (state.stateMode !== 'idle' || state.protocol.presetLoad || state.presetLoadTimer || state.pendingParamBlock || state.paramRefreshQueue.length || state.fileBusy || state.saveBusy ||
        gattWriteQueue.length || gattWritePumpRunning || ui.uploading || NanoTransfer.busy) {
      toast('Wait for the current pedal operation to finish before reordering.');
      return false;
    }
    const sound = currentSound();
    ui.presetReorderBusy = true;
    ui.sideSig = '';
    render();
    try {
      if (!(await stopAnyAudition('the reorder'))) return false;
      if (!(await askBeforePresetReorder(sound)) || !state.connected || refuseUnread()) return false;
      ui.usage = null;   // it names presets by their number
      presetMoveProtocolPending = true;   // the pedal reports 115 dirty, then clean, around a move: not an edit
      const order = () => Array.from({ length: 64 }, (_, i) => [presetEmpty(i + 1), storedName(i + 1)].join());
      const before = order(), expected = before.slice();
      expected.splice(destination, 0, ...expected.splice(source, 1));
      const reply = await writeAndAwait('Move preset ' + (source + 1) + ' to position ' + (destination + 1), presetMoveFrame(source, destination), MSG_PRESET_MOVE_REPLY);
      let ackOk = Boolean(reply) && fieldValue(reply, 5) === 1 && fieldValue(reply, 3) === source && fieldValue(reply, 4) === destination;
      log('Preset reorder ' + (ackOk ? 'acknowledged' : 'NOT confirmed') + ': type 144 ' + (reply ? 'source=' + fieldValue(reply, 3) + ' destination=' + fieldValue(reply, 4) + ' status=' + fieldValue(reply, 5) : 'no reply'));
      if (!state.connected) { toast('The connection to the pedal was lost, so the editor could not confirm the move.'); return false; }
      // Read back whatever happened, confirmed or not: the pedal's order and its current preset are the truth.
      const { listed, read } = await rereadPresetsAfterMove();
      log('Preset reorder read-back: list=' + listed + ', state=' + read);
      // An answer that leaves a position out can be for position 1 or for anything: then the list has to show the move.
      if (ackOk && !(reply[3] && reply[4])) ackOk = listed && order().join('\n') === expected.join('\n') && expected.join('\n') !== before.join('\n');
      if (!read) render();
      if (!ackOk) {
        toast('The pedal did not confirm the move. ' + (listed ? 'The list shows its order as it is now.' : 'Its order could not be read either: Refresh to see it.') + (read ? '' : ' ' + PRESET_UNKNOWN));
        return false;
      }
      if (!listed || !read) {
        toast('Preset moved, but ' + (!listed ? 'the preset list could not be read again (Refresh to see the order)' : 'the current preset could not be read again') + '. ' + (read ? '' : PRESET_UNKNOWN));
        return false;
      }
      toast('Moved preset ' + (source + 1) + ' to position ' + (destination + 1) + '.');
      return true;
    } catch (err) {
      log('ERROR: preset reorder: ' + err.message);
      toast('Preset reorder failed: ' + err.message);
      return false;
    } finally {
      presetMoveProtocolPending = false;
      ui.presetReorderBusy = false;
      ui.sideSig = '';
      render();
    }
  }
  window.__movePresetOrder = movePresetOrder;

  // Dragging a row uses pointer events, not HTML5 drag and drop: during a system drag session the OS owns the cursor
  // (the arrow on macOS), and the closed hand has to show for the whole drag. Press anywhere on a row (the ⋮⋮ grip at
  // its right end is the affordance, not the only handle), move 4 px, drop it on another row; Escape cancels. Near the
  // list's top or bottom edge, or with the wheel, the list scrolls. Only a press on a row of this list starts one, so
  // nothing dropped from elsewhere can move a preset.
  const PRESET_DRAG_THRESHOLD = 4;
  const GRIP_SVG = '<svg viewBox="0 0 6 10" width="6" height="10" fill="currentColor" aria-hidden="true"><circle cx="1" cy="1" r="1"/><circle cx="5" cy="1" r="1"/><circle cx="1" cy="5" r="1"/><circle cx="5" cy="5" r="1"/><circle cx="1" cy="9" r="1"/><circle cx="5" cy="9" r="1"/></svg>';
  let presetDrag = null;   // { from, pointerId, x0, y0, x, y, active, target, ghost, dx, dy, raf }
  window.__presetDrag = () => presetDrag && { from: presetDrag.from, active: presetDrag.active, target: presetDrag.target };
  function presetRowAt(x, y) {
    const hit = document.elementFromPoint(x, y);
    const row = hit && hit.closest ? hit.closest('.preset-row') : null;
    return row && $('presetList').contains(row) ? Number(row.dataset.n) : 0;
  }
  function markPresetDrag() {
    const d = presetDrag && presetDrag.active ? presetDrag : null;
    for (const r of $('presetList').querySelectorAll('.preset-row')) {
      const n = Number(r.dataset.n);
      r.classList.toggle('dragging', !!d && n === d.from);
      r.classList.toggle('drop-target', !!d && n === d.target && n !== d.from);
    }
  }
  function onPresetPointerDown(e) {
    if (e.button !== 0 || e.ctrlKey) return;   // Control-click is the context menu on a Mac
    const row = e.target && e.target.closest ? e.target.closest('.preset-row') : null;
    if (!row || !$('presetList').contains(row) || !canReorder()) return;
    endPresetDrag();
    presetDrag = { from: Number(row.dataset.n), seen: row.seen, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, active: false, target: 0, ghost: null, dx: 0, dy: 0, raf: 0 };
    document.addEventListener('pointermove', onPresetPointerMove, true);
    document.addEventListener('pointerup', onPresetPointerUp, true);
    document.addEventListener('pointercancel', onPresetPointerCancel, true);
    document.addEventListener('keydown', onPresetDragKey, true);
    $('presetList').addEventListener('scroll', onPresetDragScroll);
    window.addEventListener('blur', onPresetPointerCancel);
  }
  function beginPresetDrag(d) {
    d.active = true;
    document.documentElement.classList.add('preset-dragging');
    // A copy of the row follows the pointer, held where it was grabbed (what the system drag image did).
    const row = $('presetList').querySelector('.preset-row[data-n="' + d.from + '"]');
    if (row) {
      const r = row.getBoundingClientRect();
      d.dx = d.x0 - r.left; d.dy = d.y0 - r.top;
      const copy = row.cloneNode(true);
      copy.removeAttribute('data-n'); copy.removeAttribute('role'); copy.removeAttribute('aria-selected');
      copy.classList.remove('dragging', 'drop-target');
      d.ghost = el('div', { class: 'preset-ghost', 'aria-hidden': 'true', style: 'width:' + r.width + 'px' }, copy);
      document.body.append(d.ghost);
    }
  }
  function onPresetPointerMove(e) {
    const d = presetDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    d.x = e.clientX; d.y = e.clientY;
    if (!d.active) {
      if (Math.hypot(d.x - d.x0, d.y - d.y0) < PRESET_DRAG_THRESHOLD) return;
      if (!canReorder()) { endPresetDrag(); return; }
      beginPresetDrag(d);
    }
    e.preventDefault();
    if (d.ghost) { d.ghost.style.left = (d.x - d.dx) + 'px'; d.ghost.style.top = (d.y - d.dy) + 'px'; }
    d.target = presetRowAt(d.x, d.y);
    markPresetDrag();
    if (!d.raf) d.raf = requestAnimationFrame(presetAutoScroll);
  }
  function presetAutoScroll() {
    const d = presetDrag;
    if (!d || !d.active) return;
    d.raf = 0;
    const list = $('presetList'), r = list.getBoundingClientRect(), EDGE = 28;
    if (d.x < r.left || d.x > r.right || d.y < r.top - EDGE || d.y > r.bottom + EDGE) return;
    const v = d.y < r.top + EDGE ? -Math.min(16, Math.ceil((r.top + EDGE - d.y) / 2)) : d.y > r.bottom - EDGE ? Math.min(16, Math.ceil((d.y - r.bottom + EDGE) / 2)) : 0;
    if (!v) return;
    const before = list.scrollTop;
    list.scrollTop += v;
    if (list.scrollTop !== before) d.raf = requestAnimationFrame(presetAutoScroll);   // the scroll event updates the target
  }
  function onPresetDragScroll() {
    const d = presetDrag;
    if (!d || !d.active) return;
    d.target = presetRowAt(d.x, d.y);
    markPresetDrag();
  }
  function onPresetPointerUp(e) {
    const d = presetDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    const dropped = d.active ? presetRowAt(e.clientX, e.clientY) : 0;
    const wasDrag = d.active;
    endPresetDrag();
    if (!wasDrag) return;   // a plain click: the row's click handler loads the preset
    e.preventDefault();
    if (!dropped || dropped === d.from || !canReorder()) return;
    const target = $('presetList').querySelector('.preset-row[data-n="' + dropped + '"]');
    void movePresetOrder(d.from - 1, dropped - 1, d.seen, target && target.seen);
  }
  function onPresetPointerCancel() { endPresetDrag(); }
  function onPresetDragKey(e) {
    if (e.key !== 'Escape' || !presetDrag || !presetDrag.active) return;
    e.preventDefault(); e.stopPropagation();
    endPresetDrag();
  }
  function endPresetDrag() {
    const d = presetDrag;
    presetDrag = null;
    document.removeEventListener('pointermove', onPresetPointerMove, true);
    document.removeEventListener('pointerup', onPresetPointerUp, true);
    document.removeEventListener('pointercancel', onPresetPointerCancel, true);
    document.removeEventListener('keydown', onPresetDragKey, true);
    $('presetList').removeEventListener('scroll', onPresetDragScroll);
    window.removeEventListener('blur', onPresetPointerCancel);
    if (!d) return;
    if (d.raf) cancelAnimationFrame(d.raf);
    if (d.ghost) d.ghost.remove();
    document.documentElement.classList.remove('preset-dragging');
    if (d.active) suppressPresetClickUntil = Date.now() + 350;   // the click that follows the release loads nothing
    markPresetDrag();
  }

  function renderSide() {
    const q = ui.filter.trim().toLowerCase();
    const names = [];
    for (let i = 1; i <= 64; i++) names.push(presetName(i) + (presetEmpty(i) ? '\n' : ''));   // (empty or only called that)
    const sig = [state.connected, ui.links, NanoLive.placed, state.selectedPreset, ui.presetUnknown, q, canReorder(), names.join('|')].join('#');
    if (sig === ui.sideSig) return;
    ui.sideSig = sig;

    const list = $('presetList');
    list.setAttribute('aria-busy', String(ui.presetReorderBusy));
    $('presetFilter').disabled = !state.connected;
    if (!state.connected) {
      list.replaceChildren(el('div', { class: 'side-empty', text: 'Your presets appear here once the pedal is connected.' }));
      return;
    }
    const rows = [];
    for (let i = 1; i <= 64; i++) {
      const name = presetName(i);
      if (q && !name.toLowerCase().includes(q) && String(i) !== q) continue;
      const empty = presetEmpty(i), seen = seenPreset(i);
      const grip = el('span', { class: 'grip', title: 'Drag to move this preset', 'aria-hidden': 'true' });
      grip.innerHTML = GRIP_SVG;
      const row = el('div', {
        // Drag a row (anywhere on it) onto another to move it there: onPresetPointerDown above. `reorderable` shows
        // the ⋮⋮ grip on the row under the mouse; rows aren't reorderable while a move or the slot scan runs.
        oncontextmenu: (e) => contextMenu(e, [
          { label: i === state.selectedPreset ? 'Current preset' : 'Load', disabled: !state.connected || i === state.selectedPreset, action: () => goToPreset(i, seen) },
          ...(i === state.selectedPreset ? [
            { label: 'Discard edits', disabled: !state.connected || !isDirtyNow(), action: () => doDiscard() },
            { label: 'Export preset\u2026', disabled: !state.connected || ui.presetIOBusy, action: () => doExportPreset() },
            { label: 'Import preset here\u2026', disabled: !state.connected || ui.presetIOBusy, action: () => doImportPreset() },
          ] : []),
          { label: 'Rename\u2026', disabled: !state.connected || (i !== state.selectedPreset && pedalDirtyForUI()), action: async () => { const r = i !== state.selectedPreset ? await goToPreset(i, seen) : undefined; if ((!r || r === 'taken') && state.selectedPreset === i) doRename(); } },
          '-',
          { label: empty ? 'Save current sound here\u2026' : 'Save current sound over this preset\u2026', disabled: !state.connected || i === state.selectedPreset, action: () => doSaveAs(i) },
          '-',
          ...FOOTSWITCHES.map(f => ({ label: 'Assign to footswitch ' + f.label, disabled: !state.connected || (!ui.slotsLost && state.presetSlots[f.key] === i - 1), action: () => assignFootswitch(f.key, i - 1, { seen }) })),
          '-',
          { label: 'Delete\u2026', danger: true, disabled: !state.connected || empty, action: () => doDelete(i) },
        ]),
        class: 'preset-row' + (state.connected && !ui.presetUnknown && i === state.selectedPreset ? ' active' : '') + (empty ? ' empty' : '') + (ui.presetReorderBusy || NanoLive.shifted ? ' reorder-pending' : '') + (canReorder() ? ' reorderable' : ''),
        role: 'option',
        'aria-selected': String(state.connected && !ui.presetUnknown && i === state.selectedPreset),
        dataset: { n: i },
        onclick: () => { if (Date.now() > suppressPresetClickUntil) goToPreset(i, seen); },
      }, el('span', { class: 'n', text: i }), el('span', { class: 't', text: name }), grip);
      row.seen = seen;
      rows.push(row);
    }
    if (!rows.length) rows.push(el('div', { class: 'side-empty', text: 'No presets match “' + ui.filter + '”.' }));
    list.replaceChildren(...rows);
    if (presetDrag && presetDrag.active) markPresetDrag();   // redrawn mid-drag (a pedal report): keep the styling
  }

  // Footswitches strip under the preset list: IA IB / IIA IIB, each with the preset it loads in 4-Preset mode.
  function renderFootswitches() {
    const slots = state.presetSlots || {};
    const at = (f) => (state.connected && !ui.slotsLost && Number.isInteger(slots[f.key]) && slots[f.key] >= 0 && slots[f.key] < 64 ? slots[f.key] + 1 : 0);
    const unread = state.connected && (NanoLive.presetToken() === null || ui.slotsLost);
    const sig = [state.connected, unread, ui.links, NanoLive.placed, state.selectedPreset, ...FOOTSWITCHES.map(f => at(f) + ':' + (at(f) ? presetName(at(f)) + presetEmpty(at(f)) : ''))].join('#');
    if (sig === ui.fsSig) return;
    ui.fsSig = sig;
    $('fsGrid').replaceChildren(...FOOTSWITCHES.map(f => {
      const n = at(f), seen = n && seenPreset(n);
      const name = n ? presetName(n) : '';
      const empty = !n || presetEmpty(n);
      const cell = el('button', {
        class: 'fs-cell' + (n && n === state.selectedPreset ? ' active' : '') + (empty ? ' empty' : ''),
        type: 'button', disabled: state.connected ? null : 'true', dataset: { fk: 'fs-' + f.key },
        title: 'Footswitch ' + f.label + ' \u00b7 click to load, right-click to change',
        'aria-label': 'Footswitch ' + f.label + ': ' + (n ? 'preset ' + n + ', ' + name : unread ? 'not read yet' : 'not assigned'),
        onclick: () => { if (n) goToPreset(n, seen); },
        oncontextmenu: (e) => contextMenu(e, [
          { label: 'Assign current preset', disabled: !state.connected || n === state.selectedPreset, action: () => assignFootswitch(f.key, state.selectedPreset - 1) },
          { label: 'Assign\u2026', disabled: !state.connected, action: () => openFootswitchPicker(f, cell) },
        ]),
      }, el('span', { class: 'k', text: f.label }), el('span', { class: 'n', text: n || '' }), el('span', { class: 't', text: n ? name : unread ? '\u2026' : '\u2014' }));
      return cell;
    }));
  }
  async function openFootswitchPicker(f, anchor) {
    if (await refuseStart()) return;
    if (!anchor.isConnected) anchor = document.querySelector('[data-fk="fs-' + f.key + '"]') || anchor;   // drawn again meanwhile
    const presets = Array.from({ length: 64 }, (_, i) => ({ n: i + 1, name: (i + 1) + ' \u00b7 ' + presetName(i + 1), cat: presetEmpty(i + 1) ? 'Empty slots' : 'Presets', seen: seenPreset(i + 1) }));
    pickerPopover({
      anchor, color: 'var(--accent)', label: 'Choose the preset for footswitch ' + f.label, placeholder: 'Preset for footswitch ' + f.label,
      items: [...presets.filter(p => p.cat === 'Presets'), ...presets.filter(p => p.cat !== 'Presets')],
      isCurrent: (p) => !ui.slotsLost && p.n === state.presetSlots[f.key] + 1,
      emptyText: (q) => 'No presets match \u201c' + q + '\u201d.',
      onPick: (p) => { if (ui.slotsLost || p.n !== state.presetSlots[f.key] + 1) assignFootswitch(f.key, p.n - 1, { seen: p.seen }); },
    });
  }

  function scrollPresetIntoView() {
    requestAnimationFrame(() => {
      const row = document.querySelector('.preset-row.active');
      if (row) row.scrollIntoView({ block: 'nearest' });
    });
  }

  function nodeMenu(s, info) {
    const items = [{ label: info.on ? 'Bypass' : 'Enable', disabled: !state.connected || info.none, action: () => { toggleStage(s.key); render(); } }];
    if (/^(pre|post)\d$/.test(s.key)) {
      items.push({ label: info.none ? 'Add an effect\u2026' : 'Change effect\u2026', disabled: !state.connected, action: () => { select(s.key); render(); requestAnimationFrame(() => { const b = document.querySelector('[data-fk="picker-' + s.key + '"]'); if (b) openModelPicker(s.key, b); }); } });
      items.push({ label: 'Clear slot', disabled: !state.connected || info.none, action: () => { chooseModel(s.key, 'None'); render(); } });
    } else if (s.key === 'capture' || s.key === 'cab') {
      // Captures: the library picker. Cabs: the inspector's "From the library" list (its search box).
      items.push({ label: s.key === 'capture' ? 'Pick a capture from the library\u2026' : 'Pick a cab from the library\u2026', disabled: !state.connected, action: () => { select(s.key); render(); requestAnimationFrame(() => {
        if (s.key === 'cab') { const q = document.querySelector('[data-fk="cab-lib-search"]'); if (q) { q.scrollIntoView({ block: 'center' }); q.focus(); } return; }
        const b = document.querySelector('[data-fk="lib-' + s.key + '"]'); if (b) openLibraryPicker(s.key, b);
      }); } });
      if (s.key === 'capture') { const slot = activeCaptureSlot(); items.push({ label: 'Info\u2026', disabled: !state.connected || !slot, action: () => openCaptureInfo(slot, document.querySelector('[data-fk="node-capture"]')) }); }
    }
    return items;
  }

  function renderChain() {
    const chain = $('chain');
    chain.replaceChildren(...STAGES.map((s, idx) => {
      const info = stageInfo(s.key);
      const stomp = el('button', {
        class: 'stomp' + (info.on ? ' on' : ''),
        title: (info.on ? 'Bypass ' : 'Turn on ') + s.title + ' (B)',
        'aria-label': (info.on ? 'Bypass ' : 'Turn on ') + s.title,
        'aria-pressed': String(!!info.on),
        disabled: !state.connected,
        dataset: { fk: 'stomp-' + s.key, stage: s.key },
      }, el('i'));
      return el('div', {
        class: 'node' + (ui.selected === s.key ? ' selected' : '') + (info.on ? '' : ' off') + (info.none ? ' none' : '') + (info.unknown ? ' unknown' : ''),
        style: '--c:' + s.color,
        role: 'button', tabindex: '0',
        'aria-pressed': String(ui.selected === s.key),
        title: s.title + ' (' + (idx + 1) + ')',
        dataset: { fk: 'node-' + s.key, stage: s.key },
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(s.key); } },
      },
        el('div', { class: 'top' }, el('span', { class: 'stage', text: s.title }), stomp),
        el('div', { class: 'model', text: info.model }),
        el('div', { class: 'sub', title: info.sub || null, text: info.sub || ' ' }));
    }));
  }

  function stageButtonFromEvent(e) {
    const button = e.target && e.target.closest ? e.target.closest('.stomp') : null;
    if (!button || !$('chain').contains(button)) return null;
    const key = button.dataset.stage;
    return key && stage(key) ? { button, key } : null;
  }

  function stageNodeFromEvent(e, allowStomp = false) {
    const target = e.target;
    const node = target && target.closest ? target.closest('.node') : null;
    if (!node || !$('chain').contains(node) || (!allowStomp && target.closest && target.closest('.stomp'))) return null;
    const key = node.dataset.stage;
    return key && stage(key) ? { node, key } : null;
  }

  // The chain is redrawn when the pedal reports a change. If that happens
  // between a mouse-down and mouse-up, the pressed button is detached and the
  // browser drops its click. Apply physical pointer clicks at mouse-down on
  // the stable chain, then swallow the matching click if one still arrives.
  function onStagePointerDown(e) {
    if (e.button === 2) {
      const node = stageNodeFromEvent(e, true);
      if (!node) return;
      e.preventDefault();
      ui.stageContextNativePending = true;
      contextMenu(e, nodeMenu(stage(node.key), stageInfo(node.key)));
      setTimeout(() => { ui.stageContextNativePending = false; }, 1000);
      return;
    }
    if (e.button !== 0) return;
    const hit = stageButtonFromEvent(e);
    if (hit) {
      if (hit.button.disabled) return;
      const stamp = Date.now();
      ui.stagePointerClicks.set(hit.key, stamp);
      setTimeout(() => {
        if (ui.stagePointerClicks.get(hit.key) === stamp) ui.stagePointerClicks.delete(hit.key);
      }, 1000);
      if (!stageInfo(hit.key).canToggle) select(hit.key); // empty slot: show where to pick an effect
      toggleStage(hit.key);
      return;
    }
    const node = stageNodeFromEvent(e);
    if (!node) return;
    select(node.key);
  }

  function onStageContextMenu(e) {
    const node = stageNodeFromEvent(e, true);
    if (!node) return;
    e.preventDefault();
    e.stopPropagation();
    // Physical right-clicks are opened on pointerdown so a redraw cannot lose
    // them. Suppress the browser's follow-up event; keyboard context-menu
    // commands still arrive here without a menu.
    if (ctx) {
      ui.stageContextNativePending = false;
      return;
    }
    contextMenu(e, nodeMenu(stage(node.key), stageInfo(node.key)));
  }

  function onStageClick(e) {
    const hit = stageButtonFromEvent(e);
    if (hit) {
      const stamp = ui.stagePointerClicks.get(hit.key);
      if (stamp && e.detail > 0 && Date.now() - stamp < 1000) {
        ui.stagePointerClicks.delete(hit.key);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      ui.stagePointerClicks.delete(hit.key);
      e.stopPropagation();
      const info = stageInfo(hit.key);
      if (!info.canToggle) select(hit.key); // empty slot: show where to pick an effect
      toggleStage(hit.key);
      return;
    }
    const node = stageNodeFromEvent(e);
    if (!node) return;
    e.stopPropagation();
    select(node.key);
  }

  function renderExpPill() {
    const b = $('expBtn');
    const n = expAssigned().length;
    b.classList.toggle('selected', ui.selected === 'exp');
    b.setAttribute('aria-pressed', String(ui.selected === 'exp'));
    b.disabled = !state.connected;
    b.title = 'Expression pedal assignments' + (n ? ' (' + n + ' in this preset)' : '') + ' (E)';
    $('expCount').textContent = n ? String(n) : '';
    $('expCount').hidden = !n;
  }

  function select(key) {
    if (ui.selected === key) return;
    ui.selected = key;
    closePopover();
    render();
  }

  // ---------------- inspector
  function renderInspector() {
    const box = $('inspector');
    if (ui.selected === 'exp') { box.style.setProperty('--c', 'var(--accent)'); box.replaceChildren(...inspExp()); return; }
    const s = stage(ui.selected);
    box.style.setProperty('--c', s.color);
    const kids = ui.selected === 'gate' ? inspGate(s)
      : ui.selected === 'capture' ? inspCapture(s)
      : ui.selected === 'cab' ? inspCab(s)
      : inspFX(s);
    box.replaceChildren(...kids);
  }

  function bypassSwitch(key, on, enabled = true) {
    return el('button', {
      class: 'switch' + (on ? ' on' : ''),
      role: 'switch', 'aria-checked': String(!!on),
      disabled: !enabled || !state.connected,
      dataset: { fk: 'switch-' + key, stage: key },
    }, el('span', { class: 'track' }), on ? 'On' : 'Bypassed');
  }

  function inspectorSwitchFromEvent(e) {
    const target = e.target;
    const button = target && target.closest ? target.closest('.switch[data-stage]') : null;
    if (!button || !$('inspector').contains(button)) return null;
    const key = button.dataset.stage;
    return key && stage(key) ? { button, key } : null;
  }

  function onInspectorPointerDown(e) {
    if (e.button !== 0) return;
    const hit = inspectorSwitchFromEvent(e);
    if (!hit || hit.button.disabled) return;
    const stamp = Date.now();
    ui.bypassPointerClicks.set(hit.key, stamp);
    setTimeout(() => {
      if (ui.bypassPointerClicks.get(hit.key) === stamp) ui.bypassPointerClicks.delete(hit.key);
    }, 1000);
    toggleStage(hit.key);
  }

  function onInspectorClick(e) {
    const hit = inspectorSwitchFromEvent(e);
    if (!hit) return;
    const stamp = ui.bypassPointerClicks.get(hit.key);
    if (stamp && e.detail > 0 && Date.now() - stamp < 1000) {
      ui.bypassPointerClicks.delete(hit.key);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    ui.bypassPointerClicks.delete(hit.key);
    e.stopPropagation();
    if (!hit.button.disabled) toggleStage(hit.key);
  }

  function head(s, extra = [], onSwitch = null) {
    return el('div', { class: 'insp-head' },
      el('h1', { text: s.title }),
      ...extra,
      el('div', { class: 'grow' }),
      tempoControl(),
      onSwitch);
  }

  function inspFX(s) {
    const key = s.key;
    const b = state.blocks[key];
    const def = b.models.find(m => m.name === b.model);
    const picker = el('button', {
      class: 'picker-btn', 'aria-haspopup': 'listbox', title: 'Change effect (M)',
      dataset: { fk: 'picker-' + key },
      onclick: (e) => openModelPicker(key, e.currentTarget),
    },
      el('span', { text: b.unknownId ? 'Unknown effect' : b.model === 'None' ? 'Choose an effect' : b.model }),
      el('span', { class: 'cat', text: b.unknownId ? 'Newer firmware?' : b.model === 'None' ? '' : (def ? def.category : '') }),
      el('span', { class: 'chev', text: '▾' }));

    const out = [head(s, [picker], bypassSwitch(key, b.on, !!b.unknownId || !(b.model === 'None' && !b.on)))];

    // An effect the editor's tables don't have (a newer firmware): no knobs, nothing written but on/off.
    if (b.unknownId) {
      out.push(el('p', { class: 'empty-block unknown-block', dataset: { fk: 'unknown-note-' + key } },
        "This effect isn't in the editor's list yet, so its settings can't be edited here. It still plays as saved on the pedal. Update the editor to edit it."));
      return out;
    }

    if (b.model === 'None') {
      out.push(el('p', { class: 'empty-block' },
        el('strong', { text: s.title + ' is empty. ' }),
        'Pick an effect to add it to the chain. ',
        key.startsWith('pre') ? 'Pre slots sit before the capture: drives, compressors, wahs, EQ and pitch.' :
          key === 'post1' ? 'This slot takes modulation and EQ/utility effects.' :
          key === 'post2' ? 'This slot takes delays and EQ/utility effects.' : 'This slot takes reverbs and EQ/utility effects.'));
      return out;
    }

    if (b.paramsFromCache || !b.paramsLoaded) {
      out.push(el('p', { class: 'note fx-read-status', text: b.paramsFromCache
        ? (b.on
          ? 'Showing cached values until a fresh pedal readback replaces them.'
          : 'Showing cached values; they may be stale while this effect is bypassed.')
        : b.on
          ? (linkTrouble() ? 'The values of this effect can’t be read on this connection, because an answer from the pedal is missing. Click Connect again above.' : 'Reading current effect values from the pedal…')
          : 'No parameter readback yet. The pedal does not return bypassed effect values.' }));
    }

    const params = def && def.displayOrder ? def.displayOrder.map(i => b.params[i]).filter(Boolean) : b.params;
    if (!params.length) {
      out.push(el('p', { class: 'empty-block', text: 'This effect has no adjustable parameters.' }));
      return out;
    }
    if (b.model === 'Graphic 9' && params.length >= 9) {
      out.push(graphic9BandSection(key, b, params.slice(0, 9), params.slice(9), s.color));
      return out;
    }
    const grid = el('div', { class: 'params' });
    params.forEach(p => grid.append(paramControl(key, b, p, s.color)));
    out.push(el('div', { class: 'section' }, grid));
    return out;
  }

  function graphic9BandSection(key, block, bands, extraParams, color) {
    const bank = el('div', { class: 'graphic9-bank', role: 'group', 'aria-label': 'Graphic 9 equalizer bands' });
    bands.forEach(p => {
      const meta = p.meta || { min: -12, max: 12, step: 0.1, unit: 'dB' };
      const locked = isParamDisabled(block, p);
      const label = p.name.replace(/khz$/i, ' kHz').replace(/(\d)hz$/i, '$1 Hz');   // 1kHz → 1 kHz, 500hz → 500 Hz
      const readout = el('output', { class: 'graphic9-value', text: graphic9BandValue(p), title: 'Click to type this band gain' });
      const valueSlot = el('div', { class: 'graphic9-value-slot' }, readout);
      const slider = el('input', {
        class: 'graphic9-slider', type: 'range', min: meta.min, max: meta.max,
        step: meta.step || 0.1, value: p.value, disabled: locked,
        'aria-label': label + ' gain', 'aria-valuetext': paramDisplayValue(p),
        title: label + ' band · drag or use arrow keys to adjust; double-click to reset to 0 dB',
        dataset: { fk: 'p-' + key + '-' + p.index },
      });
      const setBandValue = (rawValue) => {
        const value = roundToStep(clamp(Number(rawValue), meta.min, meta.max), meta.step || 0.1);
        if (!Number.isFinite(value) || value === Number(p.value)) return false;
        p.value = value;
        slider.value = String(value);
        readout.textContent = graphic9BandValue(p);
        slider.setAttribute('aria-valuetext', paramDisplayValue(p));
        noteExpressionLocalOverride(key, 'param', p);
        setFXParam(key, p);
        return true;
      };
      slider.addEventListener('pointerdown', (event) => {
        if (locked || event.button !== 0) return;
        const now = Date.now();
        const previous = graphic9LastPress.get(p) || 0;
        if (now - previous < 500) {
          graphic9LastPress.delete(p);
          event.preventDefault();
          event.stopImmediatePropagation();
          setBandValue(0);
          render();
        } else {
          graphic9LastPress.set(p, now);
        }
      });
      const drag = holdGraphic9Slider(slider);
      slider.addEventListener('input', () => setBandValue(slider.value));
      slider.addEventListener('change', () => { if (!drag.active()) render(); });
      const resetBand = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!locked) setBandValue(0);
        render();
      };
      slider.addEventListener('click', (event) => { if (event.detail === 2) resetBand(event); });
      slider.addEventListener('dblclick', resetBand);
      readout.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!locked) editGraphic9BandValue(label, p, readout, setBandValue);
      });
      bank.append(el('div', {
        class: 'graphic9-band' + (locked ? ' locked' : ''),
        style: '--c:' + color,
        title: label + ' · ' + paramDisplayValue(p),
      },
        valueSlot,
        el('div', { class: 'graphic9-fader' },
          el('div', { class: 'graphic9-ticks', 'aria-hidden': 'true' }),
          el('div', { class: 'graphic9-zero', 'aria-hidden': 'true' }),
          slider),
        el('span', { class: 'graphic9-frequency', text: label })));
    });
    const extras = el('div', { class: 'params graphic9-extras' });
    extraParams.forEach(p => extras.append(paramControl(key, block, p, color)));
    const surface = [el('div', { class: 'graphic9-scroll' }, bank)];
    if (extraParams.length) {
      surface.push(el('div', { class: 'graphic9-extra-group' }, extras));
    }

    return el('div', { class: 'section graphic9-section' },
      el('h3', { text: 'Graphic 9' }),
      el('div', { class: 'graphic9-surface' }, surface));
  }

  function graphic9BandValue(param) {
    const value = Number(param.value);
    return (value > 0 ? '+' : '') + value.toFixed(1);
  }

  function editGraphic9BandValue(label, param, readout, setValue) {
    if (ui.editing) return;
    ui.editing = true;
    const meta = param.meta || { min: -12, max: 12, step: 0.1 };
    const input = el('input', {
      class: 'graphic9-value-input', type: 'number', min: meta.min, max: meta.max,
      step: meta.step || 0.1, value: Number(param.value).toFixed(1),
      'aria-label': label + ' gain in dB',
    });
    readout.replaceWith(input);
    input.focus({ preventScroll: true });
    input.select();
    let finished = false;
    const finish = (apply) => {
      if (finished) return;
      finished = true;
      ui.editing = false;
      if (apply && input.value.trim() !== '' && Number.isFinite(Number(input.value))) setValue(input.value);
      render();
    };
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') finish(true);
      else if (event.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  function holdGraphic9Slider(slider) {
    let held = false;
    const finish = () => {
      if (!held) return;
      held = false;
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      document.body.style.cursor = '';
      ui.knobDragging = false;
      ui.renderAfterKnob = false;
      render();
    };
    slider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || ui.knobDragging) return;
      held = true;
      ui.knobDragging = true;
      ui.renderAfterKnob = false;
      document.body.style.cursor = 'ns-resize';
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      window.addEventListener('blur', finish);
    });
    return { active: () => held };
  }

  function paramControl(key, block, p, color) {
    const meta = p.meta || { kind: 'range', min: 0, max: 10, step: 0.1, unit: '' };
    const locked = isParamDisabled(block, p);
    const fk = 'p-' + key + '-' + p.index;

    if (meta.kind === 'enum') {
      const commit = (idx) => {
        if (locked || idx === p.value) return;
        p.value = idx;
        setFXParam(key, p);
        noteExpressionLocalOverride(key, 'param', p);
        render();
      };
      if (meta.options.length <= 6) {
        return el('div', { class: 'choice' + (locked ? ' locked' : ''), title: locked ? 'Set by the Sync setting' : null },
          el('span', { class: 'label', text: p.name }),
          el('div', { class: 'seg', role: 'radiogroup', 'aria-label': p.name },
            meta.options.map((o, i) => el('button', {
              class: i === p.value ? 'on' : '', role: 'radio', 'aria-checked': String(i === p.value),
              dataset: { fk: fk + '-' + i }, onclick: () => commit(i),
            }, o))));
      }
      const sel = el('select', {
        class: 'select', 'aria-label': p.name, disabled: locked, dataset: { fk },
        onchange: (e) => commit(Number(e.target.value)),
      }, meta.options.map((o, i) => el('option', { value: i, selected: i === p.value }, o)));
      return el('div', { class: 'choice' + (locked ? ' locked' : '') }, el('span', { class: 'label', text: p.name }), sel);
    }

    const isFreq = meta.unit === 'Hz' && meta.min > 0 && meta.max / meta.min >= 20;
    return knobControl({
      fk, label: p.name, color, locked,
      lockedTip: 'Set by the Sync setting',
      min: meta.min, max: meta.max, step: meta.step || 0.1,
      scale: isFreq ? 'log' : 'lin',
      get: () => Number(p.value),
      fmt: (v) => paramDisplayValue({ ...p, value: v }),
      live: (v) => { p.value = v; noteExpressionLocalOverride(key, 'param', p); },
      send: (v) => { p.value = v; setFXParam(key, p); },
      commit: () => render(),
    });
  }

  function inspCapture(s) {
    const out = [head(s, [], bypassSwitch('capture', state.capture.on))];

    // amp + level
    const LEVEL_TIP = 'Master output volume of the Nano Cortex (its LEVEL knob). Applies across all presets and is not stored per preset. Use Capture volume for per-preset loudness.';
    const CAP_VOL_TIP = 'Per-preset loudness (\u221224.0 to +12.0 dB). Saved with the preset.';
    const amp = el('div', { class: 'params' });
    [['gain', 'Gain'], ['bass', 'Bass'], ['mid', 'Mid'], ['treble', 'Treble'], ['level', 'Level']].forEach(([k, label]) => {
      amp.append(knobControl({
        fk: 'amp-' + k, label, color: s.color, locked: !state.capture.on, lockedTip: 'Capture is bypassed',
        ...(k === 'level' ? { cls: 'device-wide', badge: 'Device-wide', title: LEVEL_TIP } : {}),
        min: 0, max: 255, step: 1, defaultValue: 128,
        get: () => state.amp[k],
        fmt: (v) => Math.round((v / 255) * 100) + '%',
        parse: (str) => (parseFloat(str) / 100) * 255,
        live: (v) => { state.amp[k] = v; noteExpressionLocalOverride(k, 'range', v); },
        send: (v) => { state.amp[k] = Math.round(v); setAmpKnob(k, state.amp[k]); },
        commit: () => render(),
      }));
    });
    amp.append(knobControl({
      fk: 'cap-vol', label: 'Capture volume', color: s.color, locked: !state.capture.on, lockedTip: 'Capture is bypassed',
      title: CAP_VOL_TIP,
      min: -24, max: 12, step: 0.1, defaultValue: 0,
      get: () => Number(state.captureVolumeDb || 0),
      fmt: (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB',
      live: (v) => { state.captureVolumeDb = v; noteExpressionLocalOverride('level', 'range', v); },
      send: (v) => { state.captureVolumeDb = v; setCaptureVolumeDb(v); },
      commit: () => render(),
    }));
    out.push(el('div', { class: 'section' }, el('h3', { text: 'Amp' }), amp));

    // slots
    const cur = activeCaptureSlot();
    const slots = el('div', { class: 'slots' + (state.capture.on ? '' : ' disabled'), role: 'listbox', 'aria-label': 'Capture slots' });
    for (let i = 1; i <= captureSlotCount(); i++) {
      slots.append(el('button', {
        class: 'slot' + (i === cur ? ' on' : ''), role: 'option', 'aria-selected': String(i === cur),
        dataset: { fk: 'capslot-' + i }, disabled: !state.connected,
        onclick: () => { if (i !== cur) pickCaptureSlot(i); },
        oncontextmenu: (e) => { const anchor = e.currentTarget; contextMenu(e, [   // currentTarget is gone by the time an item runs
          { label: i === cur ? 'Loaded in this preset' : 'Load into this preset', disabled: !state.connected || i === cur, action: () => pickCaptureSlot(i) },
          { label: 'Put a library capture in slot ' + i + '\u2026', disabled: !state.connected, action: () => openLibraryPicker('capture', anchor, i) },
          '-',
          { label: 'Info\u2026', disabled: !state.connected, action: () => openCaptureInfo(i, anchor) },
        ]); },
      }, el('span', { class: 'n', text: i }), el('span', { class: 't', text: state.captureNames.get(i) || ('Capture ' + i) }), usageBadge('capture', i)));
    }
    const fromLib = state.capture.on && state.capture.fromLibrary;
    const lib = !fromLib && state.capture.on && state.currentCapture.inBank === false;
    out.push(el('div', { class: 'section' },
      el('div', { class: 'section-head' }, el('h3', { text: 'Captures on the pedal' }),
        el('button', { class: 'btn ghost small', dataset: { fk: 'usage-capture' }, disabled: !state.connected, 'aria-haspopup': 'dialog',
          title: usageKnown() ? 'Which presets use which slot (scanned ' + scanTime() + ')' : 'Scan the presets to see which slots they use',
          onclick: (e) => openUsage(e.currentTarget) }, 'Usage\u2026'),
        el('button', { class: 'btn ghost small', dataset: { fk: 'lib-capture' }, disabled: !state.connected,
          title: 'Pick a capture from the library stored on the pedal and load it into a slot',
          onclick: (e) => openLibraryPicker('capture', e.currentTarget) }, 'Load from library…')),
      fromLib ? el('p', { class: 'note', dataset: { fk: 'cap-from-lib' }, text: 'From the library: ' + (state.currentCapture.name || 'a capture') + '. This preset plays it straight from the pedal\u2019s library, not from a slot; picking a slot below replaces that.' }) : null,
      lib ? el('p', { class: 'note', text: 'Playing a library capture: ' + state.currentCapture.name + '. Manage the library from the Cortex Cloud tab or app.' }) : null,
      !state.capture.on ? el('p', { class: 'note', text: 'Turn the capture back on to pick a slot.' }) : null,
      slots));
    return out;
  }

  function inspCab(s) {
    const on = state.cabIR.on;
    const factory = selectedIRIsFactory();
    const irPreviewing = irAuditioning();
    const irLoad = ui.cabIRLoadActive;
    const irLoadBusy = Boolean(irLoad);
    const micPositionEditable = factory && on && !irPreviewing;
    const micPositionLockTitle = irPreviewing
      ? 'Stop the IR preview to change the microphone or position.'
      : 'Mic and position apply to factory cabs only';
    const out = [head(s, [], bypassSwitch('cab', on))];

    const MICS = CAB_MICS;
    const micRow = el('div', { class: 'params wide' },
      el('div', { class: 'choice' + (micPositionEditable ? '' : ' locked'), title: micPositionEditable ? null : micPositionLockTitle },
        el('span', { class: 'label', text: 'Mic' }),
        el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Mic' },
          MICS.map(m => el('button', {
            disabled: !micPositionEditable,
            class: sameName(state.cabIR.mic, m) ? 'on' : '', role: 'radio', 'aria-checked': String(sameName(state.cabIR.mic, m)),
            dataset: { fk: 'mic-' + m },
            onclick: () => { if (micPositionEditable && !irAuditioning() && !sameName(state.cabIR.mic, m)) { void setCabIRMicPosition(m, state.cabIR.position); } },
          }, m)))),
      el('div', { class: 'choice' + (micPositionEditable ? '' : ' locked'), title: micPositionEditable ? null : micPositionLockTitle },
        el('span', { class: 'label', text: 'Position' }),
        el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Mic position' },
          [1, 2, 3, 4, 5, 6].map(n => el('button', {
            disabled: !micPositionEditable,
            class: Number(state.cabIR.position) === n ? 'on' : '', role: 'radio', 'aria-checked': String(Number(state.cabIR.position) === n),
            dataset: { fk: 'pos-' + n },
            onclick: () => { if (micPositionEditable && !irAuditioning() && Number(state.cabIR.position) !== n) { void setCabIRMicPosition(state.cabIR.mic, n); } },
          }, String(n))))));

    const knobs = el('div', { class: 'params' },
      knobControl({
        fk: 'cab-level', known: () => cabTone.known('level'), place: cabTone.place, label: 'Level', color: s.color, locked: !on, lockedTip: 'Cab / IR is bypassed',
        min: -96, max: 12, step: 0.1, defaultValue: 0, curve: 'db',
        get: () => Number(state.cabIR.levelDb),
        fmt: (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB',
        live: (v) => { state.cabIR.levelDb = v; },
        send: (v) => { setCabIRLevelDb(v); },
        commit: (v) => { render(); },
      }),
      knobControl({
        fk: 'cab-hp', known: () => cabTone.known('highPass'), place: cabTone.place, label: 'High pass', color: s.color, locked: !on, lockedTip: 'Cab / IR is bypassed',
        min: 20, max: 800, step: 1, scale: 'log', defaultValue: 20,
        get: () => Number(state.cabIR.highPassHz),
        fmt: (v) => Math.round(v) + ' Hz',
        live: (v) => { state.cabIR.highPassHz = v; },
        send: (v) => { setCabIRHighPassHz(v); },
        commit: (v) => { render(); },
      }),
      knobControl({
        fk: 'cab-lp', known: () => cabTone.known('lowPass'), place: cabTone.place, label: 'Low pass', color: s.color, locked: !on, lockedTip: 'Cab / IR is bypassed',
        min: 1000, max: 20000, step: 1, scale: 'log', defaultValue: 20000,
        get: () => Number(state.cabIR.lowPassHz),
        fmt: (v) => (v >= 10000 ? (v / 1000).toFixed(1) + ' kHz' : Math.round(v) + ' Hz'),
        parse: (str) => /k/i.test(str) ? parseFloat(str) * 1000 : parseFloat(str),
        live: (v) => { state.cabIR.lowPassHz = v; },
        send: (v) => { setCabIRLowPassHz(v); },
        commit: (v) => { render(); },
      }));

    out.push(el('div', { class: 'section' }, el('h3', { text: 'Tone' }),
      on && state.cabIR.fromLibrary && !cabTone.allKnown() ? el('p', { class: 'note', dataset: { fk: 'cab-unknown' }, text: 'The pedal doesn\u2019t report the level and filters of a cab that plays straight from its library. Click a \u201c?\u201d to type a value.' }) : null,
      knobs));
    out.push(el('div', { class: 'section' }, el('h3', { text: 'Microphone' }),
      irPreviewing
        ? el('p', { class: 'note', text: 'Stop the IR preview to change the microphone or position.' })
        : factory ? null : el('p', { class: 'note', text: 'Mic and position only apply to the factory cabs.' }),
      micRow));

    const cur = activeIRSlot();
    const slots = el('div', {
      class: 'slots' + (on ? '' : ' disabled') + (irLoadBusy ? ' loading' : ''),
      role: 'listbox', 'aria-label': 'IR slots', 'aria-busy': String(irLoadBusy),
    });
    for (let i = 1; i <= irSlotCount(); i++) {
      const name = state.irNames.get(i) || ('IR ' + i);
      const loadingThisSlot = Boolean(irLoad && irLoad.slot === i && irLoad.phase !== 'choosing');
      slots.append(el('button', {
        class: 'slot' + (i === cur ? ' on' : '') + (irAudition.active && i === cur ? ' preview-muted' : '') + (loadingThisSlot ? ' ir-loading' : ''),
        role: 'option', 'aria-selected': String(i === cur), 'aria-busy': String(loadingThisSlot),
        title: loadingThisSlot ? 'Loading ' + irLoad.name + ' into this IR slot' : null,
        dataset: { fk: 'irslot-' + i }, disabled: !state.connected || irLoadBusy,
        oncontextmenu: (e) => { const anchor = e.currentTarget; contextMenu(e, [
          { label: i === cur ? 'Loaded in this preset' : 'Load into this preset', disabled: !state.connected || i === cur, action: () => anchor.click() },
          { label: 'Put a library cab in slot ' + i + '\u2026', disabled: !state.connected, action: () => openLibraryPicker('cab', anchor, i) },
        ]); },
        onclick: () => {
          if (i === cur || presetUnreadRefuses()) return;
          Object.assign(state.currentIR, { shortName: name, fullName: name, inBank: true, slot: i });
          selectCabIRSlot(i);
          if (ui.demo) demo.pickIR(i);
          render();
        },
      }, el('span', { class: 'n', text: i }), el('span', { class: 't', text: name }),
        loadingThisSlot ? el('span', { class: 'slot-load-pending', text: '…', 'aria-label': 'Loading' }) : usageBadge('cab', i)));
    }
    const cabFromLib = on && state.cabIR.fromLibrary;
    const loadStatus = irLoad
      ? (irLoad.phase === 'choosing'
        ? 'Choose a slot for ' + irLoad.name + '…'
        : irLoad.phase === 'sending'
          ? 'Loading ' + irLoad.name + ' into IR slot ' + irLoad.slot + '…'
          : 'Activating IR slot ' + irLoad.slot + '…')
      : ui.cabIRLoadPaused ? 'The last IR change was not confirmed. Reconnect before loading another IR.' : '';
    const irQueueCount = ui.cabIRLoadQueue.length;
    out.push(el('div', { class: 'section' }, el('div', { class: 'section-head' }, el('h3', { text: 'Cabs and IRs on the pedal' })),
      cabFromLib ? el('p', { class: 'note', dataset: { fk: 'cab-from-lib' }, text: 'From the library: ' + (state.currentIR.shortName || 'a cab') + '. This preset plays it straight from the pedal\u2019s library, not from a slot.' }) : null,
      loadStatus ? el('p', { class: 'note ir-load-status', role: 'status', 'aria-live': 'polite', text: loadStatus + (irLoad && irQueueCount ? ' ' + irQueueCount + ' more queued.' : '') }) : null,
      !on ? el('p', { class: 'note', text: 'Turn the cab back on to pick a slot.' }) : null, slots));
    out.push(el('div', { class: 'section cab-library-section' },
      el('div', { class: 'section-divider' }, el('h3', { text: 'From the library' })),
      el('p', { class: 'library-hint', text: 'Click a cab or IR to choose a slot. Preview auditions it without changing any slot.' }),
      irLibrarySection()));
    return out;
  }

  function inspGate(s) {
    const gate = NanoLive.gate, raw = gate.raw;
    const unknown = () => gate.percent === null;
    return [
      head(s, [], bypassSwitch('gate', state.gate.on)),
      el('div', { class: 'section' },
        el('p', { class: 'note', text: 'The adaptive gate sits at the input, before everything else in the chain.' }),
        unknown() ? el('p', { class: 'note', dataset: { fk: 'gate-unknown' }, text: raw === null
          ? 'The pedal did not report this preset\u2019s gate amount. The preset keeps it until you set a new one here.'
          : 'This preset\u2019s gate amount (' + raw + ' on the pedal) is outside the range this editor knows (108\u2013208 for 0\u2013100%), so it can\u2019t be shown as a percentage. The preset keeps it until you set a new one here.' }) : null,
        el('div', { class: 'params' }, knobControl({
          fk: 'gate-red', label: 'Reduction', color: s.color, locked: !state.gate.on, lockedTip: 'Gate is off',
          min: 0, max: 100, step: 1, defaultValue: 50,
          get: () => Number(state.gate.params[0].value),
          unknown,
          fmt: (v) => unknown() ? (gate.raw === null ? '?' : 'raw ' + gate.raw) : Math.round(v) + '%',
          live: (v) => { gate.setPercent(v); noteExpressionLocalOverride('gate', 'range', v); },
          send: (v) => { gate.setPercent(Math.round(v)); setGateReduction(Math.round(v)); },
          commit: () => render(),
        }))),
    ];
  }

  // ------------------------------------------------------------------ expression pedal
  // Per-preset assignments, read with type 60 → 61 and written as a whole set with type 62 (each 62 replaces
  // the set; docs/INVESTIGATION.md §10). The protocol (state.exp, EXP_RANGES / EXP_BYPASS, expSaveFrame) is
  // upstream's, from core.js; this is the panel, in parity with the native app's ExpressionPanel (same labels,
  // same order, same bytes). Upstream keeps ranges in % and sends Math.round(% × 2.55); the panel keeps the exact
  // raw value as a fractional % (raw × 100 / 255) so a knob step is one raw step and capture volume can show dB.
  const rawOfPct = (pct) => Math.round(clamp(Number(pct) || 0, 0, 100) * 255 / 100);
  const pctOfRaw = (raw) => clamp(Number(raw) || 0, 0, 255) * 100 / 255;
  // Capture volume's raw ↔ dB curve (the same as the native app's Capture.rawToDb / dbToRaw).
  const capRawToDb = (raw) => { const r = clamp(raw, 0, 255); return r <= 128 ? (r / 128) * 24 - 24 : ((r - 128) / 127) * 12; };
  const capDbToRaw = (db) => { const d = clamp(db, -24, 12); return d <= 0 ? Math.round((d + 24) / 24 * 128) : Math.round(128 + d / 12 * 127); };

  // Upstream's decoder rounds the 0–255 values to whole %; re-read them exactly.
  const coreDecodeExp = window.decodeExpAssignments;
  window.decodeExpAssignments = function (data) {
    const out = coreDecodeExp.apply(this, arguments);
    try {
      const f = framePayloadFields(data);
      EXP_RANGES.forEach(r => {
        const rec = f[r.save - 1] && f[r.save - 1][0] && f[r.save - 1][0].wire === 2 ? parseProtoFields(f[r.save - 1][0].raw) : null;
        if (!rec) return;
        const num = (n) => (rec[n] && rec[n][0] ? rec[n][0].value : 0);
        Object.assign(out.ranges[r.key], { min: pctOfRaw(num(2)), max: pctOfRaw(num(3)) });
      });
    } catch { /* keep upstream's rounded values */ }
    return out;
  };

  const EXP_RANGE_TITLES = { gain: 'Gain', bass: 'Bass', mid: 'Mid', treble: 'Treble', level: 'Capture volume', gate: 'Gate reduction' };
  const EXP_SWITCH_MODES = [['heelToe', 'Heel-toe'], ['switch', 'Switch'], ['stop', 'Stop']];
  const expStageKey = (t) => t.block || (t.key === 'gate' ? 'gate' : t.key === 'cab' ? 'cab' : 'capture');
  // In field order (the native app's ExpTarget.all): sweeps 4–13, 21; switches 14–20, 22.
  const expTargets = () => [
    ...EXP_RANGES.slice().sort((a, b) => a.save - b.save).map(t => ({ id: 'range-' + t.key, kind: 'range', t, entry: () => state.exp.ranges[t.key] })),
    ...EXP_BYPASS.slice().sort((a, b) => a.save - b.save).map(t => ({ id: 'bypass-' + t.key, kind: 'bypass', t, entry: () => state.exp.bypass[t.key] })),
  ];
  function expName(x) {
    if (x.kind === 'range') return x.t.block ? stage(x.t.block).title + ' amount' : EXP_RANGE_TITLES[x.t.key];
    return (x.t.block ? stage(x.t.block).title : x.t.key === 'gate' ? 'Gate' : x.t.key === 'cab' ? 'Cab / IR' : 'Capture') + ' on/off';
  }
  // What the target currently holds: the effect in an FX slot, the capture, the cab, the gate.
  function expSub(x) {
    const b = x.t.block && state.blocks[x.t.block];
    if (b) return b.unknownId ? 'Unknown effect' : b.model === 'None' ? 'Empty slot' : b.model;
    if (x.t.key === 'gate') return 'Noise gate';
    if (x.t.key === 'cab') return state.currentIR.shortName || 'Cab / IR';
    return state.currentCapture.name || 'Capture';
  }
  const expAssigned = () => (state.exp.loaded ? expTargets().filter(x => x.entry() && x.entry().on) : []);
  window.__exp = { assigned: () => expAssigned().map(x => x.id), commit: () => expCommit() };

  // After a preset (re)load and on connect: read the new preset's set. `force` re-reads the same preset
  // (Discard, a reload in demo mode). Skipped while the usage scan walks the presets.
  function followExp(force = false) {
    if (!state.connected || ui.scanning || ui.backupBusy || ui.restoreBusy) return;
    if (force || state.exp.preset !== state.selectedPreset || !state.exp.loaded) requestExpAssignments();
  }

  // One 62 per committed edit (knobs commit on release, so a drag sends one); a queued, unsent 62 is
  // replaced by the newer one. The pedal answers 63 and reports the preset dirty (115); Save commits it.
  function expCommit() {
    if (!state.connected || !state.exp.loaded || state.exp.preset !== state.selectedPreset) return;   // the set of another preset
    const frame = expSaveFrame();
    if (frame.length - 2 > 255) { toast('Too many expression assignments for one message'); render(); return; }
    writeC304('Save expression assignments (preset ' + state.exp.preset + ')', frame, 'exp-save');
    render();
  }
  // Assign `x`; when it replaces `old` of the same kind, the row keeps its settings (as in the native app).
  function expAssign(x, old = null) {
    const kept = old && old.kind === x.kind ? Object.assign({}, old.entry()) : null;
    if (old) old.entry().on = false;
    if (x.kind === 'range') state.exp.ranges[x.t.key] = Object.assign(defaultExpRange(), kept || {}, { on: true });
    else state.exp.bypass[x.t.key] = Object.assign(defaultExpBypass(), kept || {}, { on: true });
    expCommit();
  }
  function expRemove(x) { x.entry().on = false; expCommit(); }
  function expClearAll() {
    expAssigned().forEach(x => { x.entry().on = false; });
    expCommit();
  }
  // The Add menu, and each card's target menu (`old` = the card's current target).
  function openExpTargets(anchor, old = null) {
    const free = expTargets().filter(x => !(x.entry() && x.entry().on));
    pickerPopover({
      anchor, color: 'var(--accent)', label: old ? 'Change the target' : 'Assign the expression pedal', placeholder: 'Search knobs and blocks',
      items: free.map(x => ({ name: expName(x), cat: x.kind === 'range' ? 'Sweep (heel → toe)' : 'Switch on / off', sub: expSub(x), x })),
      isCurrent: () => false,
      emptyText: (q) => 'Nothing matches “' + q + '”.',
      onPick: (m) => expAssign(m.x, old),
    });
  }

  const expSwitch = (fk, label, on, color, onclick) => el('div', { class: 'choice' },
    el('span', { class: 'label', text: label }),
    el('button', { class: 'switch' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(!!on), 'aria-label': label,
      disabled: !state.connected, dataset: { fk }, onclick }, el('span', { class: 'track' })));

  function expCard(x) {
    const v = x.entry();
    const k = x.t.key;
    const color = stage(expStageKey(x.t)).color;
    const controls = [];
    if (x.kind === 'range') {
      const db = k === 'level';
      ['min', 'max'].forEach(end => controls.push(knobControl({
        fk: 'exp-' + (end === 'min' ? 'heel' : 'toe') + '-' + k, label: end === 'min' ? 'Heel' : 'Toe', color,
        min: 0, max: 255, step: 1, defaultValue: end === 'min' ? 0 : 255,
        get: () => rawOfPct(v[end]),
        fmt: (raw) => (db ? (capRawToDb(raw) > 0 ? '+' : '') + capRawToDb(raw).toFixed(1) + ' dB' : Math.round(raw / 255 * 100) + '%'),
        parse: (str) => (db ? capDbToRaw(parseFloat(str)) : parseFloat(str) / 100 * 255),
        live: (raw) => { v[end] = pctOfRaw(raw); },
        commit: (raw) => { v[end] = pctOfRaw(raw); expCommit(); },
      })));
      controls.push(expSwitch('exp-invert-' + x.id, 'Invert', v.inverted, color, () => { v.inverted = !v.inverted; expCommit(); }));
    } else {
      controls.push(el('div', { class: 'choice' },
        el('span', { class: 'label', text: 'Switches' }),
        el('div', { class: 'seg', role: 'radiogroup', 'aria-label': expName(x) + ': switches', style: '--c:' + color },
          EXP_SWITCH_MODES.map(([mode, label]) => el('button', {
            class: v.mode === mode ? 'on' : '', role: 'radio', 'aria-checked': String(v.mode === mode),
            dataset: { fk: 'exp-mode-' + k + '-' + mode },
            onclick: () => { if (v.mode !== mode) { v.mode = mode; if (mode === 'switch') v.latch = false; expCommit(); } },
          }, label)))));
      if (v.mode === 'switch') {
        controls.push(expSwitch('exp-latch-' + k, 'Latch', v.latch, color, () => { v.latch = !v.latch; expCommit(); }));
      } else {
        controls.push(knobControl({
          fk: 'exp-delay-' + k, label: 'Delay', color,
          min: 0, max: 2000, step: 1, defaultValue: 600,
          get: () => Number(v.delay),
          fmt: (n) => Math.round(n) + ' ms',
          live: (n) => { v.delay = Math.round(n); },
          commit: (n) => { v.delay = Math.round(n); expCommit(); },
        }));
      }
      if (v.mode !== 'stop') controls.push(expSwitch('exp-invert-' + x.id, 'Invert', v.inverted, color, () => { v.inverted = !v.inverted; expCommit(); }));
    }
    return el('div', { class: 'exp-row', style: '--c:' + color, dataset: { fk: 'exp-row-' + x.id } },
      el('button', { class: 'exp-target', 'aria-haspopup': 'listbox', title: 'Assign this row to another target', disabled: !state.connected,
        dataset: { fk: 'exp-target-' + x.id }, onclick: (e) => openExpTargets(e.currentTarget, x) },
        el('span', { class: 'txt' }, el('span', { class: 'exp-name', text: expName(x) }), el('span', { class: 'exp-sub', title: expSub(x), text: expSub(x) })),
        el('span', { class: 'chev', text: '▾' })),
      el('div', { class: 'exp-controls' }, ...controls),
      el('button', { class: 'btn ghost small exp-remove', disabled: !state.connected, dataset: { fk: 'exp-remove-' + x.id }, title: 'Remove this assignment', onclick: () => expRemove(x) }, 'Remove'));
  }

  function inspExp() {
    const rows = expAssigned();
    const loaded = state.connected && state.exp.loaded && state.exp.preset === state.selectedPreset;
    const n = state.selectedPreset;
    const out = [el('div', { class: 'insp-head' },
      el('h1', { text: 'Expression pedal' }),
      state.connected ? el('span', { class: 'exp-preset', text: 'Preset ' + n + ' · ' + presetName(n) }) : null)];
    const body = !state.connected ? el('p', { class: 'empty-block', text: 'Connect the pedal to see this preset’s expression assignments.' })
      : !loaded ? el('p', { class: 'empty-block', dataset: { fk: 'exp-loading' }, text: /did not send|failed/i.test(state.exp.status) ? state.exp.status : 'Reading the assignments from the pedal…' })
      : !rows.length ? el('p', { class: 'empty-block', dataset: { fk: 'exp-empty' }, text: 'No expression assignments. Plug an expression pedal into EXP/MIDI and assign a knob here.' })
      : el('div', { class: 'exp-list' }, ...rows.map(expCard));
    out.push(el('div', { class: 'section' },
      el('div', { class: 'section-head' }, el('h3', { text: 'Assignments' }),
        el('button', { class: 'btn ghost small', dataset: { fk: 'exp-add' }, disabled: !loaded || rows.length === expTargets().length, 'aria-haspopup': 'listbox',
          title: 'Assign a knob or a block on/off to the expression pedal', onclick: (e) => openExpTargets(e.currentTarget) }, 'Add assignment'),
        el('button', { class: 'btn ghost small', dataset: { fk: 'exp-clear' }, disabled: !loaded || !rows.length,
          title: 'Remove every assignment from this preset', onclick: () => expClearAll() }, 'Clear all')),
      el('p', { class: 'note', text: 'Sweeps follow the pedal from heel to toe; switches turn a block on or off. Edits are live on the pedal: Save (' + keyLabel('⌘S') + ') keeps them in the preset.' }),
      body));
    return out;
  }

  // ------------------------------------------------------------------ knob
  // Vertical drag (Shift = fine), wheel, arrow keys (Shift = ×10),
  // double-click to reset, click the value to type one.
  const A0 = -135, A1 = 135, R = 21, C = 27;
  const polar = (deg) => { const r = (deg - 90) * Math.PI / 180; return [C + R * Math.cos(r), C + R * Math.sin(r)]; };
  const arcPath = (d0, d1) => {
    if (Math.abs(d1 - d0) < 0.01) return '';
    const [x0, y0] = polar(Math.min(d0, d1)), [x1, y1] = polar(Math.max(d0, d1));
    const large = Math.abs(d1 - d0) > 180 ? 1 : 0;
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };

  function knobControl(o) {
    const { min, max } = o;
    const step = o.step || 0.1;
    const log = o.scale === 'log';
    // 'db' curve: spend most of the travel on the useful top end (-30..+12).
    const db = o.curve === 'db';
    const toNorm = (v) => {
      v = clamp(v, min, max);
      if (log) return Math.log(v / min) / Math.log(max / min);
      if (db) { const k = (max - min); const x = (v - min) / k; return Math.sqrt(x); }
      return (v - min) / (max - min);
    };
    const fromNorm = (n) => {
      n = clamp(n, 0, 1);
      if (log) return min * Math.pow(max / min, n);
      if (db) return min + n * n * (max - min);
      return min + n * (max - min);
    };
    const snap = (v) => roundToStep(clamp(v, min, max), step);
    const zero = min < 0 && max > 0 ? toNorm(0) : 0;

    const BASE_KNOB_TIP = 'Drag or scroll to adjust. Shift for fine control. Double-click to reset.';
    const tip = o.locked ? (o.title ? o.lockedTip + ' — ' + o.title : o.lockedTip) : (o.title ? BASE_KNOB_TIP + ' ' + o.title : BASE_KNOB_TIP);
    const root = el('div', {
      class: 'knob' + (o.locked ? ' locked' : '') + (o.cls ? ' ' + o.cls : ''),
      style: '--c:' + o.color,
      tabindex: o.locked ? '-1' : '0',
      role: 'slider',
      'aria-label': o.label,
      'aria-valuemin': min, 'aria-valuemax': max,
      title: tip,
      dataset: { fk: o.fk },
    });
    const svg = sv('svg', { viewBox: '0 0 54 54', 'aria-hidden': 'true' });
    const bg = sv('path', { class: 'arc-bg', d: arcPath(A0, A1), fill: 'none', 'stroke-width': 4, 'stroke-linecap': 'round' });
    const arc = sv('path', { class: 'arc', fill: 'none', 'stroke-width': 4, 'stroke-linecap': 'round' });
    const cap = sv('circle', { class: 'cap', cx: C, cy: C, r: 15, 'stroke-width': 1 });
    const ptr = sv('line', { class: 'ptr', 'stroke-width': 2.2, 'stroke-linecap': 'round' });
    svg.append(bg, arc, cap, ptr);
    const label = el('div', { class: 'label', text: o.label, ...(o.title ? { title: o.title } : {}) });
    let val = el('div', { class: 'val' });
    const badge = o.badge ? el('span', { class: 'knob-tag', text: o.badge, ...(o.title ? { title: o.title } : {}) }) : null;
    root.append(label, svg, val, ...(badge ? [badge] : []));

    // The knob belongs to the preset it was drawn for: once another one loads, nothing begun here may be sent to it. One
    // drawn while a preset loads still shows the last one's value, so nothing may start from it: the read redraws it.
    const preset = NanoLive.presetToken(), read = NanoLive.presetSettled(), place = o.place && o.place();
    const late = () => !read || NanoLive.presetToken() !== preset || Boolean(o.place && o.place() !== place);
    // `known`: whether the pedal has reported the value. While it hasn't, the knob shows "?" and has nothing to turn from,
    // but a value can be typed (double-click: the default). One drawn as "?" stays so until it is redrawn.
    const blank = () => Boolean(o.known && !o.known()), drawnBlank = blank();

    let current = snap(o.get());
    const draw = () => {
      const shown = blank() ? o.defaultValue : current, text = blank() ? '?' : o.fmt(current);
      const n = toNorm(shown);
      const deg = A0 + n * (A1 - A0);
      const zdeg = A0 + zero * (A1 - A0);
      arc.setAttribute('d', arcPath(zdeg, deg));
      const rr = (deg - 90) * Math.PI / 180;
      ptr.setAttribute('x1', (C + 5 * Math.cos(rr)).toFixed(2));
      ptr.setAttribute('y1', (C + 5 * Math.sin(rr)).toFixed(2));
      ptr.setAttribute('x2', (C + 12.5 * Math.cos(rr)).toFixed(2));
      ptr.setAttribute('y2', (C + 12.5 * Math.sin(rr)).toFixed(2));
      if (val.tagName !== 'INPUT') val.textContent = text;
      root.setAttribute('aria-valuenow', shown);
      root.setAttribute('aria-valuetext', text === '?' ? 'not known' : text);
    };
    draw();
    if (o.locked) return root;

    // `send` is deliberately separate from `commit`: live controls can write every
    // snapped value through the coalescing BLE queue without rebuilding the inspector
    // during a drag. `commit` runs a moment later, so it must not set the value again: the pedal may have reported a
    // newer one by then. Expression-assignment knobs omit `send` because their type-62
    // message replaces the whole assignment set and should still be committed once.
    const setLive = (v, { force = false, chosen = false } = {}) => {
      if (late()) { if (!read) toast(presetUnread()); render(); return false; }
      if (!chosen && (drawnBlank || blank())) { toast(o.label + ' isn\u2019t known. Click the \u201c?\u201d to type a value.'); return false; }
      const next = snap(v);
      // `unknown`: the knob only rests here, its value isn't the pedal's, so choosing this very value is a change too.
      if (!force && next === current && !blank() && !(o.unknown && o.unknown())) return false;
      current = next;
      o.live && o.live(current);
      if (o.send) o.send(current);
      else edit = NanoLive.edits.begin('knob:' + o.fk, commitNow);   // written when it settles
      draw();
      return true;
    };
    let pendingCommit = null;
    let changedSinceCommit = false, edit;
    const commitNow = () => {
      clearTimeout(pendingCommit);
      pendingCommit = null;
      if (!changedSinceCommit) return;
      changedSinceCommit = false;
      if (late()) { render(); return; }
      o.commit(current);
      if (!o.send) NanoLive.edits.done('knob:' + o.fk, edit);
    };
    const commitSoon = () => {
      clearTimeout(pendingCommit);
      pendingCommit = setTimeout(commitNow, 160);
    };

    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      ui.knobDragging = true;
      ui.renderAfterKnob = false;
      root.focus({ preventScroll: true });
      const startY = e.clientY;
      const startN = toNorm(current);
      let moved = false;
      document.body.style.cursor = 'ns-resize';
      const move = (ev) => {
        const dy = startY - ev.clientY;
        if (!moved && Math.abs(dy) < 2) return;
        moved = true;
        const scale = ev.shiftKey ? 0.1 : 1;
        if (setLive(fromNorm(startN + (dy / 180) * scale))) changedSinceCommit = true;
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        window.removeEventListener('blur', up);
        document.body.style.cursor = '';
        ui.knobDragging = false;
        const renderAfter = ui.renderAfterKnob;
        ui.renderAfterKnob = false;
        if (moved) commitNow();
        if (renderAfter) render();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
      window.addEventListener('blur', up, { once: true });
    });

    svg.addEventListener('dblclick', () => {
      if (o.defaultValue === undefined) return;
      if (!setLive(o.defaultValue, { force: true, chosen: true })) return;
      changedSinceCommit = true;
      commitNow();
    });

    root.addEventListener('wheel', (e) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      const n = toNorm(current) + dir * (e.shiftKey ? 0.002 : 0.012);
      let next = fromNorm(n);
      if (snap(next) === current) next = current + dir * step; // always move at least one step
      if (setLive(next)) changedSinceCommit = true;
      commitSoon();
    }, { passive: false });

    root.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return; // let ⌘↑/⌘↓, ⌘S etc. reach the app
      const big = e.shiftKey || e.key === 'PageUp' || e.key === 'PageDown';
      const dn = big ? 0.1 : 0.01;
      let handled = true;
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === 'PageUp') {
        const next = fromNorm(toNorm(current) + dn); if (setLive(snap(next) === current ? current + step : next)) changedSinceCommit = true;
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'PageDown') {
        const next = fromNorm(toNorm(current) - dn); if (setLive(snap(next) === current ? current - step : next)) changedSinceCommit = true;
      } else if (e.key === 'Home') { if (setLive(min)) changedSinceCommit = true; }
      else if (e.key === 'End') { if (setLive(max)) changedSinceCommit = true; }
      else if (e.key === 'Enter') { startEdit(); }
      else handled = false;
      if (handled) { e.preventDefault(); e.stopPropagation(); if (e.key !== 'Enter') commitSoon(); }
    });

    function startEdit() {
      if (val.tagName === 'INPUT') return;
      ui.editing = true;
      const input = el('input', { class: 'val', value: blank() || (o.unknown && o.unknown()) ? '' : o.fmt(current).replace(/[^0-9.+\-k]/gi, ''), 'aria-label': o.label + ' value' });
      val.replaceWith(input);
      val = input;
      input.focus();
      input.select();
      let done = false, typed = false;
      input.addEventListener('input', () => { typed = true; });
      const finish = (apply) => {
        if (done) return;
        done = true;
        ui.editing = false;
        if (!late()) current = snap(o.get());   // what the pedal reported while the field was open
        if (apply && typed) {
          const parsed = o.parse ? o.parse(input.value) : parseFloat(input.value);
          if (Number.isFinite(parsed)) { if (setLive(parsed, { chosen: true })) changedSinceCommit = true; commitNow(); }
        }
        const back = el('div', { class: 'val' });
        input.replaceWith(back);
        val = back;
        back.addEventListener('click', startEdit);
        draw();
        root.focus({ preventScroll: true });
        render();
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
      });
      input.addEventListener('blur', () => finish(true));
    }
    val.addEventListener('click', startEdit);
    return root;
  }

  // ------------------------------------------------------------------ model picker
  let pop = null;
  function closePopover() { if (pop) { pop.remove(); pop = null; } }

  // Right-click menus. `items`: [{ label, action, disabled, danger }] or '-' for a separator.
  let ctx = null;
  function closeContextMenu() { if (ctx) { ctx.remove(); ctx = null; document.removeEventListener('keydown', ctxKey, true); } }
  function ctxKey(e) { if (e.key === 'Escape') { e.preventDefault(); closeContextMenu(); } }
  function contextMenu(e, items) {
    e.preventDefault(); e.stopPropagation();
    closeContextMenu(); closePopover();
    const menu = el('div', { class: 'ctx', role: 'menu' }, ...items.map(it => it === '-' ? el('div', { class: 'sep' }) : el('button', {
      class: 'ctx-item' + (it.danger ? ' danger' : ''), role: 'menuitem', disabled: it.disabled ? 'true' : null,
      onclick: () => { closeContextMenu(); it.action(); },
    }, it.label)));
    menu.style.visibility = 'hidden';
    const bg = el('div', { class: 'ctx-bg', oncontextmenu: (ev) => { ev.preventDefault(); if (ui.stageContextNativePending) { ui.stageContextNativePending = false; return; } closeContextMenu(); }, onmousedown: (ev) => { if (ev.target === bg) closeContextMenu(); } }, menu);
    document.body.append(bg); ctx = bg;
    requestAnimationFrame(() => {
      if (ctx !== bg) return;
      const bounds = bg.getBoundingClientRect();
      const margin = 8;
      const maxWidth = Math.max(0, bounds.width - margin * 2);
      const maxHeight = Math.max(0, bounds.height - margin * 2);
      menu.style.setProperty('--ctx-max-width', maxWidth + 'px');
      menu.style.setProperty('--ctx-max-height', maxHeight + 'px');
      const r = menu.getBoundingClientRect();
      const pointerX = e.clientX - bounds.left;
      const pointerY = e.clientY - bounds.top;
      const maxLeft = Math.max(margin, bounds.width - r.width - margin);
      const maxTop = Math.max(margin, bounds.height - r.height - margin);
      const left = pointerX + r.width > bounds.width - margin ? pointerX - r.width : pointerX;
      const top = pointerY + r.height > bounds.height - margin ? pointerY - r.height : pointerY;
      menu.style.left = Math.min(Math.max(left, margin), maxLeft) + 'px';
      menu.style.top = Math.min(Math.max(top, margin), maxTop) + 'px';
      menu.style.visibility = '';
      document.addEventListener('keydown', ctxKey, true);
      const first = menu.querySelector('button:not(:disabled)'); if (first) first.focus();
    });
  }
  window.__contextMenu = contextMenu;
  window.__closePopover = closePopover;

  // Searchable popover list, used for effect models and the pedal's library.
  // items: { name, cat, sub?, subNode? }; onPick(item) runs after the popover closed. `sub` is searched and
  // shown as the row tooltip; `subNode` (nodes, e.g. kind icons + author) is shown under the name.
  function pickerPopover({ anchor, label, color, placeholder, items: all, isCurrent, emptyText, onPick }) {
    if (pop) { closePopover(); return; }
    const search = el('input', { class: 'search', type: 'search', placeholder, 'aria-label': placeholder, spellcheck: 'false' });
    const list = el('div', { class: 'pop-list', role: 'listbox' });
    pop = el('div', { class: 'pop', role: 'dialog', 'aria-label': label, style: '--c:' + color }, search, list);
    document.body.append(pop);

    const r = anchor.getBoundingClientRect();
    const top = Math.min(r.bottom + 6, window.innerHeight - 40 - Math.min(460, window.innerHeight * 0.7));
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 328)) + 'px';
    pop.style.top = Math.max(8, top) + 'px';

    let items = [];
    let hl = Math.max(0, all.findIndex(isCurrent));
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      items = all.filter(m => !q || m.name.toLowerCase().includes(q) || m.cat.toLowerCase().includes(q) || (m.sub || '').toLowerCase().includes(q));
      hl = Math.max(0, Math.min(hl, items.length - 1));
      const kids = [];
      let lastCat = null;
      items.forEach((m, i) => {
        if (m.cat !== lastCat) { kids.push(el('div', { class: 'pop-group', text: m.cat })); lastCat = m.cat; }
        // Nodes can only live in one place, so each draw clones the item's subtitle.
        const subKids = m.subNode && [].concat(m.subNode).map(n => n.cloneNode(true));
        kids.push(el('div', {
          class: 'pop-item' + (i === hl ? ' hl' : '') + (isCurrent(m) ? ' cur' : '') + (subKids ? ' two' : ''),
          role: 'option', 'aria-selected': String(i === hl), dataset: { i }, title: m.sub || null,
          onmousemove: () => { if (hl !== i) { hl = i; draw(); } },
          onclick: () => pick(i),
        }, subKids ? el('div', { class: 'txt' }, el('span', { class: 'name', text: m.name }), el('span', { class: 'sub' }, subKids)) : m.name));
      });
      if (!items.length) kids.push(el('div', { class: 'pop-none', text: emptyText(search.value) }));
      list.replaceChildren(...kids);
      const h = list.querySelector('.hl');
      if (h) h.scrollIntoView({ block: 'nearest' });
    };
    const pick = (i) => {
      const m = items[i];
      if (!m) return;
      closePopover();
      onPick(m);
    };
    search.addEventListener('input', () => { hl = 0; draw(); });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); hl = Math.min(items.length - 1, hl + 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); hl = Math.max(0, hl - 1); draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); pick(hl); }
      else if (e.key === 'Escape') { e.preventDefault(); closePopover(); anchor.focus(); }
      e.stopPropagation();
    });
    draw();
    search.focus();
  }

  // Pre FX 2 takes no Pitch effect: the official app does not offer one there and the pedal refuses them (NanOS 2.3.0).
  // The models stay in the block's list, so a Pitch effect the pedal reports there still shows; upstream's
  // "the Nano did not take …" message remains the safety net.
  const pickerOffers = (key, m) => !(key === 'pre2' && m.category === 'Pitch');
  function openModelPicker(key, anchor) {
    const b = state.blocks[key];
    pickerPopover({
      anchor, color: stage(key).color, label: 'Choose an effect for ' + b.title, placeholder: 'Search effects',
      items: b.models.filter(m => pickerOffers(key, m) || m.name === b.model)
        .map(m => ({ name: m.name, cat: m.name === 'None' ? 'Empty slot' : (m.category || 'Other') })),
      isCurrent: (m) => !b.unknownId && m.name === b.model,
      emptyText: (q) => 'No effects match “' + q + '”.',
      onPick: (m) => {
        chooseModel(key, m.name);
        const btn = document.querySelector('[data-fk="picker-' + key + '"]');
        if (btn) btn.focus({ preventScroll: true });
      },
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (pop && !pop.contains(e.target) && !e.target.closest('.picker-btn, [data-fk="usage-capture"], [data-fk="metro-levels"], [data-fk="exp-add"], .exp-target')) closePopover();
  });

  // ------------------------------------------------------------------ veil, status, log
  function renderVeil() {
    const v = $('veil');
    if (state.connected) { v.hidden = true; return; }
    v.hidden = false;
    const bt = !!navigator.bluetooth && !window.__FORCE_DEMO; // the web preview can't reach a pedal
    const busy = ui.connecting || /requesting|connecting/i.test(ui.connText);
    const kbd = (t) => el('kbd', { text: t });
    v.replaceChildren(el('div', { class: 'veil-card', role: 'dialog', 'aria-labelledby': 'veilTitle' },
      el('div', { class: 'eyebrow', text: 'Bluetooth' }),
      el('h2', { id: 'veilTitle', text: bt ? 'Connect your Nano Cortex' : 'Bluetooth isn’t available here' }),
      bt ? el('ol', { class: 'steps' },
        el('li', {}, el('b', { text: 'Power on the pedal.' }), ' Close Cortex Cloud on your phone; the pedal takes one connection at a time.'),
        el('li', {}, el('b', { text: 'Make it visible.' }), ' After a power-up, hold ', kbd('EXIT'), ' + ', kbd('CAPTURE'), ' for a second until the Gain ring lights up. After a plain disconnect it stays reachable.'),
        el('li', {}, el('b', { text: 'Connect.' }), ' Allow Bluetooth if your Mac asks; the app picks the pedal by itself.'))
        : el('p', { text: 'This window can’t reach Bluetooth devices. You can still explore the editor with demo data.' }),
      ui.connectError ? el('p', { class: 'err' }, ui.connectError, ui.connectHelp ? [' ', linkEl(LINKS.troubleshooting, 'Troubleshooting', 'veil-troubleshoot')] : null) : null,
      el('div', { class: 'row' },
        bt ? el('button', { class: 'btn primary', disabled: busy, onclick: doConnect, dataset: { fk: 'veil-connect' } }, busy ? 'Connecting…' : 'Connect') : null,
        el('button', { class: 'btn' + (bt ? '' : ' primary'), onclick: () => demo.start(), dataset: { fk: 'veil-demo' } }, 'Explore with demo data')),
      el('p', { class: 'veil-help' }, 'New here? ', linkEl(LINKS.manual, 'Read the manual', 'veil-manual'))));
  }

  const renderStatusSoon = debounce(() => renderStatus(), 60);
  function renderStatus() {
    // Left: the one connection indicator (the header has none): what we're talking to, or that we're connecting.
    const ble = state.connected;
    const busy = !ble && (ui.connecting || /requesting|connecting/i.test(ui.connText));
    $('bleLed').className = 'led' + (ble ? ' on' : busy ? ' busy' : '');
    $('bleText').textContent = ui.demo ? 'Demo data, nothing is sent' : ble ? 'Connected to Nano Cortex' + (state.firmware ? ' · firmware ' + state.firmware : '') : busy ? 'Connecting…' : 'No pedal';
    // Only speaks up when the pedal itself reports something worth knowing.
    const note = ble && ui.presetUnknown ? 'Current preset unknown: Refresh to read it' : ble && pedalDirtyForUI() ? 'Pedal reports unsaved changes' : '';
    $('pcText').textContent = note;
    $('pcText').parentElement.hidden = !note;
    // "Sent: <protocol label>" is a developer detail; progress like "Saving preset 3…" is for everyone.
    $('lastAction').textContent = devTools || !/^Sent: /.test(ui.lastAction) ? ui.lastAction : '';
    $('drawerBtn').classList.toggle('on', ui.drawerOpen);
    $('recBtn').classList.toggle('on', rec.on);
    $('recBtn').textContent = rec.on ? 'Recording ' + rec.events.length : 'Record';
  }

  function renderLog() {
    const v = $('logView');
    const atBottom = v.scrollTop + v.clientHeight >= v.scrollHeight - 8;
    v.replaceChildren(...ui.logs.slice(-300).map(l => el('div', { class: l.cls }, el('span', { class: 'ts', text: l.ts }), l.text)));
    if (atBottom) v.scrollTop = v.scrollHeight;
  }

  function toggleDrawer() {
    if (!ui.drawerOpen && !devTools) return;   // the Activity drawer is a developer tool
    ui.drawerOpen = !ui.drawerOpen;
    $('drawer').classList.toggle('open', ui.drawerOpen);
    if (ui.drawerOpen) { renderLog(); const v = $('logView'); v.scrollTop = v.scrollHeight; }
    renderStatus();
  }

  // ------------------------------------------------------------------ developer tools
  // Settings → General → Advanced → Developer tools (settings.devTools, off by default). Off hides the Activity
  // drawer and ⌘L, Record, the "Sent: …" status text, Raw settings and the hashes (everything marked .dev-only),
  // and the shell drops View → Classic Editor, Reload Current and Developer Tools. The log itself is always kept
  // (ui.logs, and the shell's log file: Help → Show Log File).
  function applyDevTools() {
    document.body.classList.toggle('dev-tools', devTools);
    if (!devTools) {
      if (rec.on) toggleRecording(true);   // stops and saves it to the recordings folder, with the usual toast
      if (ui.drawerOpen) toggleDrawer();
    }
    renderStatus();
  }
  function setDevTools(on) {
    devTools = !!on;
    pref.set('devTools', devTools);
    applyDevTools();
    if (shellBridge && shellBridge.setDevTools) shellBridge.setDevTools(devTools).catch(() => {});
  }
  window.__devTools = { get on() { return devTools; }, set: setDevTools };

  // ------------------------------------------------------------------ updates (desktop app)
  // The shell (src/updates.js) checks GitHub Releases and sends events here; this draws the modal and sends the
  // answers back. Without the shell (the UX test) __updates.event() drives it and the answers collect in
  // __updates.actions.
  //   events: checking | none | error {message} | available {version, notes, url, mode: 'install' | 'notify'}
  //           | progress {percent} | downloaded {version}
  const upd = { box: null, stage: '', version: '', actions: [] };
  function updAnswer(what) {
    upd.actions.push(what);
    if (shellBridge && shellBridge.updateAction) shellBridge.updateAction(what, upd.version).catch(() => {});
  }
  function closeUpdate() {
    const b = upd.box;
    if (!b) return;
    upd.box = null; upd.stage = '';
    b.bg.remove();
    document.removeEventListener('keydown', b.onKey, true);
  }
  // Esc and a click outside mean "not now": Remind me later, or Later once downloaded. Nothing while downloading.
  function updDismiss() {
    if (upd.stage === 'available') { updAnswer('later'); closeUpdate(); }
    else if (upd.stage === 'downloaded') { updAnswer('later'); closeUpdate(); toast('The update installs when you quit.'); }
  }
  function updateModal() {
    if (upd.box) return upd.box;
    const title = el('h2', { dataset: { fk: 'upd-title' } });
    const notes = el('p', { class: 'upd-notes', dataset: { fk: 'upd-notes' } });
    const more = el('p', { class: 'upd-more' });
    const bar = el('div', { class: 'upd-bar' }, el('span'));
    const pct = el('span', { class: 'upd-pct', dataset: { fk: 'upd-pct' } });
    const progress = el('div', { class: 'upd-progress', dataset: { fk: 'upd-progress' }, hidden: true }, bar, pct);
    const row = el('div', { class: 'row' });
    const dialog = el('div', { class: 'modal upd-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'updTitle', dataset: { fk: 'upd-modal' } }, title, notes, more, progress, row);
    title.id = 'updTitle';
    const bg = el('div', { class: 'modal-bg', onclick: (e) => { if (e.target === bg) updDismiss(); } }, dialog);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); updDismiss(); return; }
      if (e.key === 'Tab') {
        const f = [...bg.querySelectorAll('button:not(:disabled), a[href]')];
        const i = f.indexOf(document.activeElement);
        e.preventDefault();
        if (f.length) f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      }
      e.stopPropagation();
    };
    document.addEventListener('keydown', onKey, true);
    document.body.append(bg);
    upd.box = { bg, title, notes, more, progress, bar, pct, row, onKey };
    return upd.box;
  }
  const updButtons = (b, list) => {
    b.row.replaceChildren(...list.map(([id, label, primary]) => el('button', { class: 'btn' + (primary ? ' primary' : ''), dataset: { fk: 'upd-' + id }, onclick: () => updClick(id) }, label)));
    const p = b.row.querySelector('.primary');
    if (p) p.focus();
  };
  function updClick(id) {
    if (id === 'download') {
      updAnswer('download');
      if (upd.mode === 'install') { upd.stage = 'downloading'; updateEvent({ type: 'progress', percent: 0 }); }
      else closeUpdate();   // the release page opens in the browser
    } else if (id === 'skip') { updAnswer('skip'); closeUpdate(); }
    else if (id === 'later') updDismiss();
    else if (id === 'restart') { updAnswer('restart'); upd.stage = 'restarting'; upd.box.row.replaceChildren(); }
  }
  function updateEvent(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'checking') { toast('Checking for updates\u2026'); return; }
    if (ev.type === 'none') { toast('You\u2019re up to date.'); return; }
    if (ev.type === 'error') {
      closeUpdate();
      toast((ev.during === 'download' ? 'The update couldn\u2019t be downloaded: ' : ev.during === 'install' ? 'The update couldn\u2019t be installed: '
        : 'Couldn\u2019t check for updates: ') + ev.message);
      return;
    }
    if (ev.type === 'available') {
      Object.assign(upd, { stage: 'available', version: String(ev.version), mode: ev.mode === 'install' ? 'install' : 'notify' });
      const b = updateModal();
      b.title.textContent = 'Version ' + upd.version + ' is available';
      b.notes.textContent = ev.notes || '';
      b.notes.hidden = !ev.notes;
      b.more.replaceChildren(linkEl(ev.url || LINKS.releases, 'Full release notes', 'upd-notes-link'));
      b.more.hidden = false;
      b.progress.hidden = true;
      updButtons(b, [['skip', 'Skip this version'], ['later', 'Remind me later'],
        upd.mode === 'install' ? ['download', 'Download and install', true] : ['download', 'Download', true]]);
      return;
    }
    if (ev.type === 'progress') {
      if (!upd.box) return;
      upd.stage = 'downloading';
      const p = Math.max(0, Math.min(100, Math.round(ev.percent || 0)));
      upd.box.progress.hidden = false;
      upd.box.bar.firstChild.style.width = p + '%';
      upd.box.pct.textContent = 'Downloading\u2026 ' + p + '\u202f%';
      upd.box.row.replaceChildren();
      return;
    }
    if (ev.type === 'downloaded') {
      Object.assign(upd, { stage: 'downloaded', version: String(ev.version) });
      const b = updateModal();
      b.title.textContent = 'Version ' + upd.version + ' is ready';
      b.notes.hidden = !b.notes.textContent;
      b.more.hidden = !b.more.textContent;
      b.progress.hidden = true;
      updButtons(b, [['later', 'Later'], ['restart', 'Restart to update', true]]);
    }
  }
  window.__updates = { event: updateEvent, close: closeUpdate, get stage() { return upd.stage; }, actions: upd.actions };
  if (shellBridge && shellBridge.onUpdate) shellBridge.onUpdate(updateEvent);

  // ------------------------------------------------------------------ toast + modal
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  // cls: extra class on the dialog. enterSubmits: false lets Enter reach controls in `content` (a settings sheet)
  // instead of meaning "the primary button".
  // asked: "Asked by <assistant>." as the first line (AI assistants' confirmations, pro/agent.js).
  function modal({ title, body, buttons, content, wide, focus, cls, enterSubmits = true, asked }) {
    return new Promise((resolve) => {
      const prev = document.activeElement;
      const close = (id) => { bg.remove(); document.removeEventListener('keydown', onKey, true); if (prev) prev.focus({ preventScroll: true }); resolve(id); };
      const btns = buttons.map(b => el('button', { class: 'btn' + (b.primary ? ' primary' : ''), onclick: () => close(b.id) }, b.label));
      const bg = el('div', { class: 'modal-bg', onclick: (e) => { if (e.target === bg) close(null); } },
        el('div', { class: 'modal' + (wide ? ' wide' : '') + (cls ? ' ' + cls : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          asked ? el('p', { class: 'modal-asked', dataset: { fk: 'modal-asked' }, text: asked }) : null,
          el('h2', { text: title }), body ? el('p', { text: body }) : null, content || null,
          el('div', { class: 'row' }, btns)));
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); return; }
        if (e.key === 'Enter' || e.key === ' ') {
          const i = btns.indexOf(document.activeElement);
          if (i >= 0) { e.preventDefault(); e.stopPropagation(); close(buttons[i].id); return; }
          if (e.key === 'Enter' && !enterSubmits && typingTarget(e.target)) return;   // a typed value commits on Enter (Settings → Device)
          if (e.key === 'Enter' && enterSubmits) { // Enter anywhere else in the dialog = the primary action
            e.preventDefault(); e.stopPropagation();
            close((buttons.find(b => b.primary) || buttons[buttons.length - 1]).id); return;
          }
        }
        if (e.key === 'Tab') { // keep focus inside
          const f = [...bg.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)')];
          const i = f.indexOf(document.activeElement);
          e.preventDefault();
          f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
        }
        e.stopPropagation();
      };
      document.addEventListener('keydown', onKey, true);
      document.body.append(bg);
      if (focus) { focus.focus(); if (focus.select) focus.select(); }
      else (btns.find((_, i) => buttons[i].primary) || btns[btns.length - 1]).focus();
    });
  }

  function showShortcuts() {
    const m = '⌘';   // keyLabel() below turns it into Ctrl+ on Windows and Linux
    const rows = [
      [m + 'S', 'Save to the current preset'],
      ['\u21e7' + m + 'S', 'Save as a new preset, in another slot'],
      ['\u21e7' + m + 'E', 'Export the current preset to JSON'],
      ['\u21e7' + m + 'O', 'Import a preset JSON as unsaved live edits'],
      ['\u21e7' + m + 'B', 'Back up all 64 presets (muted)'],
      ['\u21e7' + m + 'R', 'Restore from a pedal backup (muted)'],
      [m + ',', 'Settings'],
      [m + '1  /  ' + m + '2  /  ' + m + '3', 'Editor / Library / Cortex Cloud tab'],
      ['Right-click', 'A preset: load, rename, save here, delete. A chain node: bypass, change effect, clear. A slot: load, put a library item here, capture info'],
      [m + '↑  /  ' + m + '↓', 'Previous / next preset'],
      ['1 – 8', 'Select a stage in the chain'],
      ['←  /  →', 'Previous / next stage'],
      ['B', 'Bypass or turn on the selected stage'],
      ['E', 'Expression pedal assignments'],
      ['M', 'Change the effect in the selected slot'],
      [m + 'F', 'Filter presets'],
      ...(devTools ? [[m + 'L', 'Show Bluetooth activity'], ['Record', 'In the status bar: record every packet, then save it as JSON']] : []),
      ['T', 'Tuner (Esc closes it)'],
      ['N', 'Metronome (Space starts and stops it)'],
      ['Drag, scroll, arrows', 'Adjust a knob. Hold Shift for fine control'],
      ['Double-click a knob', 'Reset it'],
      ['Click a value', 'Type an exact value'],
    ];
    modal({
      title: 'Keyboard shortcuts', wide: true,
      content: el('div', {}, el('div', { class: 'keys' }, rows.flatMap(([k, d]) => [el('kbd', { text: keyLabel(k) }), el('span', { text: d })])),
        el('p', { class: 'keys-foot' }, linkEl(LINKS.manual, 'Full manual\u2026', 'keys-manual'))),
      buttons: [{ id: 'ok', label: 'Done', primary: true }],
    });
  }

  // ------------------------------------------------------------------ device page + capture info
  // Decoded from the phone app (trace 2026-10-09, docs/INVESTIGATION.md §11). Not in the upstream editor.
  //   46 {1:3 3:unixTime} → 47 {1:1 3:1 4:"" 5:firmware 6:serial 7:hash}            device info
  //   65 {1:3}            → 66 {1:1 3:1 5:name 6:brightness … 15:muteIn 16:muteOut 17:usbDb(f32) …} global settings
  //   67 {1:1 4:brightness 14:usbDb(f32)} → 68 {1:1 3:1}                           write (the app sends both)
  //   67 {1:1 12:muteIn} → 68 {1:1 3:1}; 67 {1:1 13:muteOut} → 68 {1:1 3:1}    monitoring writes (one field, explicit 0/1)
  //   17 {3:captureSlot−1 5:1} → 18 {1:6 3:1 7:{1,2 author} 8:"" 9:hash 10:name 11:record}   capture details
  //   91 {1:3}            → 92 {1:3 3:1 5:"2.2.1+06d34443" 6:serial 7:name}        keep-alive; full firmware + name
  // Settings writes are global: no Save, and the pedal reports nothing dirty (no 115 after them in the trace).
  const DEV_MSG = { ALIVE_REQ: 91, ALIVE: 92, INFO_REQ: 46, INFO: 47, SETTINGS_REQ: 65, SETTINGS: 66, SET: 67, SET_ACK: 68, CAPTURE_REQ: 17, CAPTURE: 18 };
  const DEV_MONITOR = Object.freeze({
    muteInput: { writeField: 12, readField: 15, tag: 0x60, label: 'Mute Input', note: 'Mutes the Guitar Input. USB input remains available.' },
    muteOutput: { writeField: 13, readField: 16, tag: 0x68, label: 'Mute Outputs 1L/2R', note: 'Mutes processed audio to Outputs 1L/2R. USB playback remains available.' },
  });
  const USB_DB = { min: -20, max: 0, step: 0.5 };
  const dev = { info: null, alive: null, settings: null, reading: false, redraw: null, capWait: null,
    monitorPending: {}, monitorAcks: [], monitorReadTimer: null, muteInputRevision: 0,
    settingsRequestedForConnection: false, settingsSeq: 0, settingsAt: 0, reportedMuteOutput: null, reportedMuteOutputRaw: null, muteConfirmActive: false };
  window.__dev = dev;
  // Tuner and Mute Input: the pedal still reports the input muted after the tuner closes, but its audio path needs a
  // fresh off → on edge to mute again (seen on a pedal, #14). So: note the mute when the tuner opens; when it closes,
  // wait for the tuner-off write, let the pedal settle 200 ms, then send off and, 100 ms after that write, on again,
  // unless the user changed the mute meanwhile.
  let tunerMuteSnapshot = null;
  const coreOpenTuner = window.openTuner;
  window.openTuner = function () {
    tunerMuteSnapshot = state.connected && dev.settings ? { muted: Boolean(dev.settings.muteInput), revision: dev.muteInputRevision } : null;
    return coreOpenTuner.apply(this, arguments);
  };
  const coreCloseTuner = window.closeTuner;
  window.closeTuner = function () {
    const wasOpen = state.tuner.open;
    const snapshot = wasOpen ? tunerMuteSnapshot : null;
    if (wasOpen) tunerMuteSnapshot = null;
    const result = coreCloseTuner.apply(this, arguments);
    if (snapshot && snapshot.muted && state.connected) {
      // Writes leave in order, so an empty queue means the tuner-off write (if any) has gone out.
      waitUntil(() => !gattWriteQueue.length && !gattWritePumpRunning, 3000)
        .then(() => new Promise(r => setTimeout(r, 200)))
        .then(() => rearmInputMute(snapshot));
    }
    return result;
  };
  function rearmInputMute(snapshot) {
    if (!state.connected || state.tuner.open || !dev.settings || dev.muteInputRevision !== snapshot.revision) return;
    const off = writeMonitorSetting('muteInput', false);
    const revision = dev.muteInputRevision;
    if (!off) return;
    off.then((sent) => {
      if (!sent) return;
      setTimeout(() => {
        if (!state.connected || state.tuner.open || dev.muteInputRevision !== revision) return;
        writeMonitorSetting('muteInput', true);
      }, 100);
    });
  }
  // Varint that stays exact past 2^31 (the Unix time is close to it).
  const varint = (n) => { const out = []; n = Math.max(0, Math.floor(n)); while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
  // A typed frame whose body may pass 255 bytes: bit 0 of the flags byte is the length's ninth bit.
  const longFrame = (payload, type) => { const body = [...payload, type & 0xFF, (type >> 8) & 0xFF, 0, 0]; return Uint8Array.from([body.length & 0xFF, 0xC0 | ((body.length >> 8) & 1), ...body]); };
  const typeOf = (d) => (d[d.length - 4] | (d[d.length - 3] << 8) | (d[d.length - 2] << 16) | (d[d.length - 1] << 24)) >>> 0;
  const bodyOf = (d) => parseProtoFields(Array.from(d.slice(2, d.length - 4)));
  const pf = {
    int: (f, n) => (f[n] && f[n][0] && f[n][0].wire === 0 ? f[n][0].value : undefined),
    str: (f, n) => (f[n] && f[n][0] && f[n][0].wire === 2 ? new TextDecoder().decode(Uint8Array.from(f[n][0].raw)) : ''),
    f32: (f, n) => (f[n] && f[n][0] && f[n][0].wire === 5 ? new DataView(Uint8Array.from(f[n][0].raw).buffer).getFloat32(0, true) : undefined),
    sub: (f, n) => (f[n] && f[n][0] && f[n][0].wire === 2 ? parseProtoFields(Array.from(f[n][0].raw)) : {}),
    strs: (f, n) => (f[n] || []).filter(x => x.wire === 2).map(x => new TextDecoder().decode(Uint8Array.from(x.raw))),
  };

  function readDevice() {
    if (!state.connected) return;
    dev.reading = true;
    requestDeviceSettings();
    writeC304('Read device info', buildFrame([0x08, 0x03, 0x18, ...varint(Date.now() / 1000)], DEV_MSG.INFO_REQ));
    writeC304('Keep-alive', buildFrame([0x08, 0x03], DEV_MSG.ALIVE_REQ));
    if (dev.redraw) dev.redraw();
  }
  function requestDeviceSettings() {
    if (!state.connected) return Promise.resolve(false);
    return writeC304('Read device settings', buildFrame([0x08, 0x03], DEV_MSG.SETTINGS_REQ));
  }
  function requestMonitorRead() {
    if (dev.muteConfirmActive) return;
    clearTimeout(dev.monitorReadTimer);
    dev.monitorReadTimer = setTimeout(() => {
      dev.monitorReadTimer = null;
      requestDeviceSettings();
    }, 20);
  }
  // One write carries both values, like the app: the one not being changed is resent as it is.
  // Coalesced while a slider is dragged (only the latest queued write goes out).
  function writeDeviceSettings(change) {
    const s = dev.settings;
    if (!state.connected || !s) return;
    Object.assign(s, change);
    const b = clamp(Math.round(s.brightness), 0, 255);
    const db = clamp(Math.round(s.usbDb / USB_DB.step) * USB_DB.step, USB_DB.min, USB_DB.max);
    Object.assign(s, { brightness: b, usbDb: db });
    writeC304('Device settings: LED brightness ' + b + ', USB playback ' + db.toFixed(1) + ' dB',
      buildFrame([0x08, 0x01, 0x20, ...varint(b), 0x75, ...float32LE(db)], DEV_MSG.SET), 'device-settings');
  }

  // Monitoring writes are deliberately independent of the brightness/USB write coalescer:
  // each click is a complete, ordered command and never waits for a pedal reply.
  let activeRestoreUnmuteAbort = null;
  let activeRestoreMuteLost = null;
  let restoreUnmutingNow = false;
  function writeMonitorSetting(key, value, opts = {}) {
    const spec = DEV_MONITOR[key], s = dev.settings;
    if (!state.connected || !s || !spec) return;
    // Hard safety guard: while Phase D restore is running, NEVER allow Settings (or external callers)
    // to unmute Outputs 1L/2R — block the write and immediately abort the restore!
    if (ui.restoreBusy && key === 'muteOutput' && !value && !(opts && opts.fromRestore)) {
      log('SAFETY: Blocked Mute Guitar Output OFF attempt while restore is running; aborting restore immediately.');
      toast('Unmuting is blocked during restore — aborting restore for safety.');
      s.muteOutput = true;
      if (dev.redraw) dev.redraw();
      if (typeof activeRestoreUnmuteAbort === 'function') {
        try { activeRestoreUnmuteAbort(); } catch { /* ignore */ }
      }
      return Promise.resolve(false);
    }
    if (key === 'muteInput') dev.muteInputRevision++;
    const previous = Boolean(s[key]);
    const prior = dev.monitorPending[key];
    const seq = (prior ? prior.seq : 0) + 1;
    const pending = { key, value: Boolean(value), previous, seq };
    dev.monitorPending[key] = pending;
    s[key] = pending.value;
    const frame = buildFrame([0x08, 0x01, spec.tag, pending.value ? 1 : 0], DEV_MSG.SET);
    const ack = { ...pending, sent: false };
    dev.monitorAcks.push(ack);
    const writePromise = writeC304('Device monitoring: ' + spec.label + ' ' + (pending.value ? 'ON' : 'OFF'), frame);
    writePromise.then((ok) => {
      ack.sent = ok;
      if (!ok) {
        const i = dev.monitorAcks.indexOf(ack);
        if (i >= 0) dev.monitorAcks.splice(i, 1);
      }
      if (ok || dev.monitorPending[key] !== pending) return;
      delete dev.monitorPending[key];
      s[key] = previous;
      if (key === 'muteInput') renderMuteButton();
      if (dev.redraw) dev.redraw();
    });
    if (key === 'muteInput') renderMuteButton();
    return writePromise;
  }
  dev.writeMonitorSetting = writeMonitorSetting;

  function onDeviceInfo(d) {
    const f = bodyOf(d);
    dev.info = { firmware: pf.str(f, 5), serial: pf.str(f, 6), hash: pf.str(f, 7), name: pf.str(f, 4) };
    if (/^\d+\.\d+/.test(dev.info.firmware)) state.firmware = dev.info.firmware;
    log('Device info: firmware ' + (dev.info.firmware || '?') + ', serial ' + (dev.info.serial || '?'));
    dev.reading = !dev.settings;
    if (dev.redraw) dev.redraw();
    renderStatusSoon();
  }
  function onDeviceSettings(d) {
    const f = bodyOf(d);
    const raw = Object.keys(f).map(Number).filter(n => n !== 1 && n !== 3).sort((a, b) => a - b).map(n => {
      const x = f[n][0];
      const v = x.wire === 0 ? String(x.value) : x.wire === 5 ? String(Math.round(pf.f32(f, n) * 100) / 100) : x.wire === 2 ? JSON.stringify(pf.str(f, n)) : hex(x.raw);
      return n + '=' + v;
    });
    // Protobuf leaves out zeros, so an absent field reads 0. A pending local
    // write wins over an older unsolicited/readback report until its value is seen.
    const next = { name: pf.str(f, 5), brightness: pf.int(f, 6) || 0, usbDb: pf.f32(f, 17) || 0, raw };
    for (const [key, spec] of Object.entries(DEV_MONITOR)) {
      const reported = Boolean(pf.int(f, spec.readField) || 0);
      const pending = dev.monitorPending[key];
      if (pending && reported !== pending.value) next[key] = pending.value;
      else {
        next[key] = reported;
        if (pending) delete dev.monitorPending[key];
      }
    }
    const rawMuteField = pf.int(f, DEV_MONITOR.muteOutput.readField);
    const rawMuteValue = rawMuteField === undefined ? 0 : rawMuteField;
    dev.settingsSeq++;
    dev.settingsAt = Date.now();
    dev.reportedMuteOutputRaw = rawMuteValue;
    dev.reportedMuteOutput = rawMuteValue === 1 ? true : rawMuteValue === 0 ? false : null;
    // P0 (1): Never leave confirmed Mute ON latched if a later type-66 reports OFF (0) or invalid (!== 1)!
    if (ui.restoreBusy && !restoreUnmutingNow && rawMuteValue !== 1) {
      dev.restoreMuteConfirmedOn = false;
      if (typeof activeRestoreMuteLost === 'function') {
        try { activeRestoreMuteLost(rawMuteValue); } catch { /* ignore */ }
      }
    }
    dev.settings = next;
    renderMuteButton();
    renderBackupRecoveryBanner();
    renderRestoreRecoveryBanner();
    log('Device settings: "' + dev.settings.name + '", LED brightness ' + dev.settings.brightness + ', USB playback ' + dev.settings.usbDb.toFixed(1) + ' dB, input mute ' + (dev.settings.muteInput ? 'on' : 'off') + ', output mute ' + (dev.settings.muteOutput ? 'on' : 'off'));
    dev.reading = !dev.info;
    if (dev.redraw) dev.redraw();
  }
  function onAlive(d) {
    const f = bodyOf(d);
    dev.alive = { firmware: pf.str(f, 5), serial: pf.str(f, 6), name: pf.str(f, 7) };
    if (ui.previewing || irAudition.active) {
      const accepted = Boolean(f[3] && f[3][0] && f[3][0].value === 1);
      log('Live preview keep-alive ' + (accepted ? 'acknowledged.' : 'was not accepted.'));
    }
    if (dev.redraw) dev.redraw();
  }
  function onSettingsAck(d) {
    const ok = pf.int(bodyOf(d), 3) === 1;
    log('Device settings ' + (ok ? 'confirmed' : 'REFUSED: ' + hex(d)));
    const ack = dev.monitorAcks[0];
    // A type-68 has no setting discriminator. Do not consume a monitoring
    // record until its own queued write has completed; this keeps an earlier
    // brightness/USB ACK from being mistaken for a mute ACK.
    if (!ack || !ack.sent) return;
    dev.monitorAcks.shift();
    const pending = dev.monitorPending[ack.key];
    if (!ok) {
      if (pending && pending.seq === ack.seq) {
        delete dev.monitorPending[ack.key];
        if (dev.settings) dev.settings[ack.key] = ack.previous;
        if (ack.key === 'muteInput') renderMuteButton();
        if (dev.redraw) dev.redraw();
      }
      return;
    }
    requestMonitorRead();
  }
  function onCaptureDetails(d) {
    const f = bodyOf(d);
    const rec = pf.sub(f, 11);           // byte-identical to state field 34 for the active capture
    const by = pf.sub(f, 7), recBy = pf.sub(rec, 4);
    const desc = NanoText.storedDescription(pf.str(f, 8)) || pf.str(rec, 5);   // 18.8, else the record's own field 5
    const info = {
      ok: pf.int(f, 3) === 1,
      name: pf.str(f, 10) || pf.str(rec, 2),
      author: pf.str(by, 2) || pf.str(by, 1) || pf.str(recBy, 2) || pf.str(recBy, 1),
      description: NanoText.captureDescription(desc),   // "", blank, "null" or a bare Cloud ID: none
      cloudId: NanoText.captureCloudId(desc),           // the description is the capture's Cortex Cloud ID
      hash: pf.str(f, 9) || pf.str(rec, 1),
      type: pf.str(rec, 6), instrument: pf.str(rec, 10), tags: pf.strs(rec, 7),
    };
    log('Capture details: "' + info.name + '" by ' + (info.author || '?') + (info.ok ? '' : ' (status ' + pf.int(f, 3) + ')'));
    const w = dev.capWait; dev.capWait = null;
    if (w) w(info);
  }

  // Typed replies. 47/18 are long enough to set the length's ninth bit (flags 0xC1), which the core's frameType()
  // doesn't accept, so they are caught here before the core; 66 also goes on to the core (MIDI channel, field 8).
  const capReassemble = NanoTransfer.makeReassembler();
  const coreOnC305ForDevice = window.onC305;
  window.onC305 = function (event, ...rest) {
    try {
      const v = event && event.target && event.target.value;
      const d = v && v.buffer ? new Uint8Array(v.buffer.slice(0)) : null;
      if (d && d.length >= 6) {
        const flags = d[1];
        if ((flags & 0xC0) === 0xC0) {
          const t = typeOf(d);
          if (t === DEV_MSG.CAPTURE || t === DEV_MSG.INFO) {
            if (rec.on) recordEvent('rx', d);
            log('RX C305: ' + hex(d.slice(0, 24)) + (d.length > 24 ? ' ...' : ''));
            if (t === DEV_MSG.CAPTURE) onCaptureDetails(d); else onDeviceInfo(d);
            return;
          }
        } else if (dev.capWait && state.stateMode === 'idle') {
          // A capture-details reply split over several notifications (a smaller MTU than the 512 seen so far).
          const whole = capReassemble(d);
          if (whole && whole.length >= 4 && typeOf(whole) === DEV_MSG.CAPTURE) { onCaptureDetails(Uint8Array.from([0, 0xC0, ...whole])); return; }
        }
      }
    } catch (err) { log('ERROR: device reply: ' + err.message); }
    return coreOnC305ForDevice.apply(this, [event, ...rest]);
  };
  const coreTypedForDevice = window.handleTypedMessage;
  window.handleTypedMessage = function (data) {
    const t = frameType(data);
    if (t === DEV_MSG.INFO) { onDeviceInfo(data); return true; }
    if (t === DEV_MSG.SET_ACK) { onSettingsAck(data); return true; }
    if (t === DEV_MSG.ALIVE) { onAlive(data); return true; }
    if (t === DEV_MSG.CAPTURE) { onCaptureDetails(data); return true; }
    if (t === DEV_MSG.SETTINGS) { try { onDeviceSettings(data); } catch (err) { log('ERROR: settings parse: ' + err.message); } }
    return coreTypedForDevice.apply(this, arguments);
  };

  // Settings → Device. Built when the tab opens; the reads go out then.
  function devicePage() {
    const page = el('div', { class: 'dev-page', dataset: { fk: 'device-page' } });
    let dragging = false;
    const draw = () => {
      if (dragging) return;   // the reply to a read mid-drag must not yank the slider
      const on = state.connected, s = on ? dev.settings : null, i = (on && dev.info) || {}, k = (on && dev.alive) || {};
      const val = (t, fk, title, mono) => el('span', { class: 'dev-val' + (mono ? ' mono' : ''), text: t || (on && dev.reading ? 'Reading…' : '—'), title: title || null, dataset: { fk } });
      const can = on && !!s;   // each write carries both values, so nothing is sent before a settings read succeeded
      const pct = (v) => Math.round(v / 255 * 100) + '%';
      const bri = el('input', { type: 'range', min: '0', max: '255', step: '1', value: String(s ? s.brightness : 153), 'aria-label': 'LED brightness', dataset: { fk: 'dev-brightness' }, disabled: can ? null : 'true' });
      const briVal = el('span', { class: 'dev-num', text: s ? pct(s.brightness) : '' });
      bri.addEventListener('pointerdown', () => { dragging = true; });
      bri.addEventListener('input', () => { writeDeviceSettings({ brightness: Number(bri.value) }); briVal.textContent = pct(Number(bri.value)); });
      for (const ev of ['change', 'pointerup', 'pointercancel']) bri.addEventListener(ev, () => { dragging = false; });
      const usb = el('input', { type: 'range', min: String(USB_DB.min), max: String(USB_DB.max), step: String(USB_DB.step), value: String(s ? s.usbDb : -6), 'aria-label': 'USB playback volume', dataset: { fk: 'dev-usb' }, disabled: can ? null : 'true' });
      const usbNum = el('input', { class: 'num', type: 'text', inputmode: 'decimal', spellcheck: 'false', value: s ? s.usbDb.toFixed(1) : '', 'aria-label': 'USB playback volume in dB', dataset: { fk: 'dev-usb-num' }, disabled: can ? null : 'true' });
      usb.addEventListener('pointerdown', () => { dragging = true; });
      usb.addEventListener('input', () => { writeDeviceSettings({ usbDb: Number(usb.value) }); usbNum.value = dev.settings.usbDb.toFixed(1); });
      for (const ev of ['change', 'pointerup', 'pointercancel']) usb.addEventListener(ev, () => { dragging = false; });
      const typed = () => {
        const n = parseFloat(String(usbNum.value).replace(',', '.'));
        if (!Number.isFinite(n) || n === dev.settings.usbDb) { usbNum.value = dev.settings.usbDb.toFixed(1); return; }
        writeDeviceSettings({ usbDb: n });
        usbNum.value = dev.settings.usbDb.toFixed(1); usb.value = String(dev.settings.usbDb);
      };
      usbNum.addEventListener('change', typed);
      usbNum.addEventListener('focus', () => usbNum.select());
      usbNum.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); typed(); usbNum.select(); } });
      const muteInput = toggleSwitch('dev-mute-input', 'Mute Input', !!(s && s.muteInput), (v) => writeMonitorSetting('muteInput', v), !can);
      const muteOutput = toggleSwitch('dev-mute-output', 'Mute Outputs 1L/2R', !!(s && s.muteOutput), (v) => writeMonitorSetting('muteOutput', v), !can);
      const again = el('button', { class: 'btn small', dataset: { fk: 'dev-read' }, disabled: on ? null : 'true', onclick: () => readDevice() }, 'Read again');
      const raw = el('details', { class: 'dev-raw', dataset: { fk: 'dev-raw' } }, el('summary', { text: 'Raw settings' }),
        el('p', { class: 'set-note', text: s ? '66: ' + s.raw.join('  ') : 'Not read yet.' }),
        el('p', { class: 'set-note', text: 'Read only. Other fields are not mapped to settings yet.' }));
      const setting = (title, note, ...ctl) => el('div', { class: 'dev-setting' },
        el('div', { class: 'dev-text' }, el('div', { class: 'dev-title', text: title }), el('div', { class: 'dev-note', text: note })),
        el('div', { class: 'dev-ctl' }, ...ctl));
      const hash = i.hash || '';
      page.replaceChildren(...[
        on ? null : setNote('Connect the pedal to see and change its settings.', 'dev-offline'),
        el('section', {}, el('h3', { text: 'About' }),
          setRow('Name', val((s && s.name) || k.name, 'dev-name')),
          setRow('Firmware', val(k.firmware || i.firmware || (on ? state.firmware : ''), 'dev-firmware')),
          setRow('Serial', val(i.serial || k.serial, 'dev-serial', null, true)),
          devOnly(setRow('Hash', val(hash.length > 16 ? hash.slice(0, 8) + '…' + hash.slice(-6) : hash, 'dev-hash', hash, true)))),
        el('section', {},
          setting('LED brightness', 'The pedal’s LEDs. The manual’s default is 60%.', bri, briVal),
          setting('USB playback volume', 'Audio from the computer over USB. Default −6.0 dB.', usb, usbNum, el('span', { class: 'set-unit', text: 'dB' }))),
        el('section', {},
          el('h3', { text: 'Monitoring' }),
          ui.restoreBusy ? setNote('A backup restore is running — Mute Guitar Output cannot be turned off until it finishes (attempting to unmute aborts the restore).', 'dev-restore-mute-note') : null,
          setting('Mute Guitar Input', DEV_MONITOR.muteInput.note, muteInput),
          setting('Mute Guitar Output', DEV_MONITOR.muteOutput.note, muteOutput)),
        el('section', { class: 'dev-only' }, raw),
        el('div', { class: 'dev-foot' }, setNote('Global settings: they apply on the pedal right away, not per preset.'), again)].filter(Boolean));
    };
    dev.redraw = draw;
    draw();
    readDevice();
    return page;
  }

  // Capture info: "Info…" in the capture node's and the capture slots' context menus. A popover like the native
  // app's: slot, name, author, kind icons, tag chips, description, hash with Copy. slot is 1-based.
  // A capture whose description is just its Cortex Cloud ID gets "Open in Cortex Cloud" there instead: the shell
  // (nanoShell.openCloudCapture → src/main.js) loads that capture's page in the Cloud tab. Nothing goes to the pedal.
  // Without the shell (the web preview) there is no Cloud tab, so no button. The UX test sets its own opener.
  let openCloudCapture = shellBridge && shellBridge.openCloudCapture ? (id) => shellBridge.openCloudCapture(id) : null;
  window.__setCloudCaptureOpener = (fn) => { openCloudCapture = typeof fn === 'function' ? fn : null; };
  const slotLabel = (slot) => Math.ceil(slot / 5) + 'ABCDE'[(slot - 1) % 5];
  const shortHash = (h) => (h && h.length > 16 ? h.slice(0, 8) + '…' + h.slice(-6) : h || '');
  async function openCaptureInfo(slot, anchor) {
    if (!state.connected || !slot) return;
    closePopover();
    const box = el('div', { class: 'cap-body' }, el('p', { class: 'cap-note', text: 'Reading slot ' + slotLabel(slot) + ' from the pedal…' }));
    const p = el('div', { class: 'pop cap-info', role: 'dialog', 'aria-label': 'Capture info', dataset: { fk: 'cap-info' }, style: '--c:' + stage('capture').color },
      el('div', { class: 'cap-eyebrow', text: 'Capture ' + slotLabel(slot), title: 'Slot ' + slot }),
      el('div', { class: 'cap-name', text: state.captureNames.get(slot) || ('Capture ' + slot), dataset: { fk: 'cap-name' } }), box);
    pop = p;
    document.body.append(p);
    const place = () => {
      const r = anchor && anchor.isConnected ? anchor.getBoundingClientRect() : { left: window.innerWidth / 2 - 170, bottom: 120 };
      p.style.left = Math.max(8, Math.min(r.left, window.innerWidth - p.offsetWidth - 8)) + 'px';
      p.style.top = Math.max(8, Math.min(r.bottom + 6, window.innerHeight - p.offsetHeight - 8)) + 'px';
    };
    place();
    const info = await new Promise((resolve) => {
      const done = (i) => { clearTimeout(timer); resolve(i); };
      const timer = setTimeout(() => { if (dev.capWait === done) dev.capWait = null; resolve(null); }, 4000);
      dev.capWait = done;
      writeC304('Capture details slot ' + slot, buildFrame([0x18, ...varint(slot - 1), 0x28, 0x01], DEV_MSG.CAPTURE_REQ));
    });
    if (pop !== p) return;   // closed meanwhile
    if (!info) { box.replaceChildren(el('p', { class: 'cap-note', text: 'The pedal did not answer. Try again.' })); place(); return; }
    if (info.name) p.querySelector('.cap-name').textContent = info.name;
    const kind = (table, word) => {
      if (!word) return null;
      const k = CAPTURE_KINDS[table][String(word).toLowerCase()];
      if (k === null) return null;   // "default" / "instrument_not_set": unknown
      return el('span', { class: 'cap-kind', dataset: { fk: 'cap-' + table } }, kindIcon(table, word), k ? k.label : String(word).replace(/_/g, ' '));
    };
    const kinds = [kind('type', info.type), kind('instrument', info.instrument)].filter(Boolean);
    const copy = el('button', { class: 'btn ghost small', dataset: { fk: 'cap-copy' }, disabled: info.hash ? null : 'true', onclick: async () => {
      try { await navigator.clipboard.writeText(info.hash); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy failed'; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    } }, 'Copy');
    // replaceChildren() would turn a left-out part (null) into the text "null": that was the "null" under the tags.
    box.replaceChildren(...[
      info.author ? el('div', { class: 'cap-by', dataset: { fk: 'cap-author' } }, 'by ' + info.author) : null,
      kinds.length ? el('div', { class: 'cap-kinds' }, kinds) : null,
      info.tags.length ? el('div', { class: 'chips', dataset: { fk: 'cap-tags' } }, info.tags.map(t => el('span', { class: 'chip', text: t }))) : null,
      info.description ? el('p', { class: 'cap-desc', text: info.description, dataset: { fk: 'cap-desc' } }) : null,
      info.cloudId && openCloudCapture ? el('button', {
        class: 'btn ghost small cap-cloud', type: 'button', dataset: { fk: 'cap-cloud-link' },
        title: 'Open this capture\u2019s page in the Cortex Cloud tab',
        onclick: () => {
          const id = info.cloudId;
          closePopover();
          log('Opening capture ' + id + ' in Cortex Cloud');
          Promise.resolve(openCloudCapture(id)).catch(() => {});
        },
      }, 'Open in Cortex Cloud') : null,
      el('div', { class: 'cap-hash dev-only' }, el('span', { class: 'k', text: 'Hash' }), el('span', { class: 'v', text: shortHash(info.hash) || '—', title: info.hash || null, dataset: { fk: 'cap-hash' } }), copy),
    ].filter(Boolean));
    place();
  }
  window.__openCaptureInfo = openCaptureInfo;

  // ------------------------------------------------------------------ settings
  // ⌘, (Ctrl+, elsewhere), the app menu, or Settings in the status bar. Every change applies at once;
  // Done just closes the sheet.
  let settingsOpen = false;
  function toggleSwitch(fk, label, on, onChange, disabled) {
    const b = el('button', { class: 'switch' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(!!on), dataset: { fk }, disabled: disabled ? 'true' : null,
      onclick: () => { const v = !b.classList.contains('on'); b.classList.toggle('on', v); b.setAttribute('aria-checked', String(v)); onChange(v); },
    }, el('span', { class: 'track' }), el('span', { text: label }));
    return b;
  }
  const setRow = (label, ...ctl) => el('div', { class: 'set-row' }, el('span', { class: 'set-label', text: label }), el('div', { class: 'set-ctl' }, ...ctl));
  const setNote = (text, fk) => el('p', { class: 'set-note', text, dataset: fk ? { fk } : null });
  const devOnly = (node) => { node.classList.add('dev-only'); return node; };

  // Extra Settings tabs: { id, label, build() → element, available?(), closed?() }, before About.
  const settingsPages = [];
  // Rows other files add to General → Advanced: () → nodes, built each time Settings opens (the AI assistants switch,
  // pro/agent.js).
  const generalRows = [];
  // tab: 'general' (default), 'device', 'about' or an extra page's id.
  async function openSettings(tab) {
    if (settingsOpen) return;
    if (document.querySelector('.modal-bg')) return;   // another dialog is up
    closePopover(); closeContextMenu();
    if (metro.open) toggleMetro();
    settingsOpen = true;
    const shellInfo = shellBridge ? await shellBridge.getSettings().catch(() => null) : null;
    const desktopOnly = 'Only in the desktop app.';

    // Appearance
    const current = accentOf(pref.get('accent', ACCENTS[0].hex));
    const swatches = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Accent colour' });
    const drawSwatches = (sel) => swatches.replaceChildren(...ACCENTS.map(a => el('button', {
      class: 'swatch' + (a.id === sel.id ? ' on' : ''), role: 'radio', 'aria-checked': String(a.id === sel.id), 'aria-label': a.name, title: a.name,
      style: '--sw:' + a.hex, dataset: { fk: 'accent-' + a.id },
      onclick: () => { drawSwatches(setAccent(a.hex)); swatches.querySelector('.on').focus(); },
    })));
    drawSwatches(current);
    const iconWord = isMac ? 'Dock icon' : 'Window icon';
    const dock = toggleSwitch('set-dock', iconWord + ' follows the accent', pref.get('dockFollowsAccent', true), (v) => {
      pref.set('dockFollowsAccent', v);
      if (shellBridge) shellBridge.setAccent(pref.get('accent', ACCENTS[0].hex), v).catch(() => {});
    }, !shellBridge);

    // Metronome (same "metronome" key as the overlay)
    // Sounds: per role a menu (the built-in voices, the custom sample when set, "Custom sample…"), ▶, and with a custom
    // sample its file name and Reset. Picking a built-in while a sample is set also drops the sample.
    const playIcon = () => { const i = sv('svg', { width: '10', height: '10', viewBox: '0 0 10 10', 'aria-hidden': 'true' }); i.append(sv('path', { d: 'M2.2 1.3v7.4L8.6 5z', fill: 'currentColor' })); return i; };
    const soundMsg = el('p', { class: 'set-note snd-msg', hidden: true, dataset: { fk: 'set-sound-msg' } });
    const showSoundMsg = (text) => { soundMsg.textContent = text || ''; soundMsg.hidden = !text; };
    const soundRow = (role, label) => {
      const ctl = el('div', { class: 'set-ctl' });
      const draw = (focus) => {
        const custom = metro.samples[role];
        const sel = el('select', { class: 'select', 'aria-label': label + ' sound', dataset: { fk: 'set-sound-' + role } },
          VOICE_IDS.map(id => el('option', { value: id, selected: !custom && id === metro.sounds[role] }, VOICES[id].name)),
          custom ? el('option', { value: 'custom', selected: true }, 'Custom') : null,
          el('hr'),
          el('option', { value: 'pick', disabled: samples.bridge ? null : 'true' }, 'Custom sample\u2026'));
        sel.addEventListener('change', async () => {
          const v = sel.value;
          sel.disabled = true;
          if (v === 'pick') { const r = await pickSample(role); if (!r.canceled) showSoundMsg(r.error); }
          else if (VOICE_IDS.includes(v)) { await resetSample(role); metro.sounds[role] = v; saveMetro(); showSoundMsg(''); }
          draw(true);
        });
        ctl.replaceChildren(sel,
          el('button', { class: 'btn small snd-play', title: 'Play', 'aria-label': 'Play ' + label, dataset: { fk: 'set-play-' + role }, onclick: () => previewSound(role) }, playIcon()),
          ...(custom ? [
            el('span', { class: 'set-unit snd-file', text: custom.name, title: custom.name, dataset: { fk: 'set-file-' + role } }),
            el('button', { class: 'btn small', dataset: { fk: 'set-reset-' + role }, onclick: async () => { await resetSample(role); showSoundMsg(''); draw(true); } }, 'Reset'),
          ] : []));
        if (focus) sel.focus();
      };
      draw(false);
      return el('div', { class: 'set-row', dataset: { fk: 'set-snd-' + role } }, el('span', { class: 'set-label', text: label }), ctl);
    };
    const out = el('select', { class: 'select', 'aria-label': 'Audio output', dataset: { fk: 'set-output' } });
    const drawOut = () => {
      out.replaceChildren(...[{ id: '', label: 'System default' }, ...metro.outputs].map(o => el('option', { value: o.id, text: o.label })));
      out.value = metro.outputs.some(o => o.id === metro.output) ? metro.output : '';
    };
    drawOut();
    out.addEventListener('pointerdown', async () => { if (!metro.outputs.length || metro.outputs.some(o => /^Output \d+$/.test(o.label))) { await listOutputs(true); drawOut(); } });
    out.addEventListener('change', (e) => { metro.output = e.target.value; saveMetro(); applyOutput(); renderMetro(); });
    const vol = el('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(metro.volume), 'aria-label': 'Click volume', dataset: { fk: 'set-volume' } });
    vol.addEventListener('input', () => { metro.volume = Number(vol.value); saveMetro(); renderMetro(); });
    const bpm = el('input', { class: 'num', type: 'number', min: '30', max: '300', step: '1', value: String(metro.bpm), 'aria-label': 'Default tempo', dataset: { fk: 'set-bpm' } });
    bpm.addEventListener('change', () => { setBpm(bpm.value, 'settings'); bpm.value = String(metro.bpm); });
    const follow = toggleSwitch('set-follow-tempo', 'Follow the preset tempo', metro.tempoFollowsPreset, setFollowPreset);
    const beats = el('select', { class: 'select', 'aria-label': 'Beats per bar', dataset: { fk: 'set-beats' },
      onchange: (e) => { metro.beats = clamp(Number(e.target.value) || 4, 1, 7); saveMetro(); renderMetro(); } },
      [1, 2, 3, 4, 5, 6, 7].map(n => el('option', { value: n, selected: n === metro.beats }, String(n))));
    // Advanced metronome defaults: these write the overlay's advanced setup (same key), like the tempo above.
    const opensIn = el('select', { class: 'select', 'aria-label': 'Metronome opens in', dataset: { fk: 'set-opens' },
      onchange: (e) => { metro.opensIn = e.target.value === 'advanced' ? 'advanced' : 'simple'; saveMetro(); } },
      [['simple', 'Simple'], ['advanced', 'Advanced']].map(([v, t]) => el('option', { value: v, selected: v === metro.opensIn }, t)));
    const curPat = patternOf(metro.adv);
    const patSel = el('select', { class: 'select', 'aria-label': 'Default pattern', dataset: { fk: 'set-pattern' },
      onchange: (e) => applyPattern(e.target.value) },
      METRO_PATTERNS.map(p => el('option', { value: p.id, selected: !!curPat && curPat.id === p.id }, p.name)),
      curPat ? null : el('option', { value: 'custom', disabled: true, selected: true }, 'Custom'));
    const subSel = el('select', { class: 'select', 'aria-label': 'Default subdivision', dataset: { fk: 'set-subdiv' },
      onchange: (e) => updateAdv({ sub: Number(e.target.value) }) },
      SUBDIVS.map(d => el('option', { value: d.n, selected: d.n === metro.adv.sub }, d.name)));
    const ciSel = el('select', { class: 'select', 'aria-label': 'Default count-in', dataset: { fk: 'set-countin' },
      onchange: (e) => updateAdv({ countIn: Number(e.target.value) }) },
      [[0, 'Off'], [1, '1 bar'], [2, '2 bars']].map(([v, t]) => el('option', { value: v, selected: v === metro.adv.countIn }, t)));
    const lvls = levelSliders('set-lvl-');

    // Connection: the shell remembers the pedal the picker chose and can request it again at launch.
    const pedal = shellInfo && shellInfo.pedal;
    const pedalLine = setNote(!shellBridge ? 'The browser can\u2019t reconnect by itself: Web Bluetooth needs a click for every connection. The desktop app can.'
      : pedal ? 'Remembered: ' + pedal.name + (pedal.at ? ', since ' + new Date(pedal.at).toLocaleDateString() : '') + '.'
      : 'No pedal remembered yet. Connect once and it is remembered.', 'set-pedal');
    const forget = el('button', { class: 'btn small', dataset: { fk: 'set-forget' }, disabled: !pedal ? 'true' : null, onclick: async () => {
      await shellBridge.forgetPedal();
      forget.disabled = true; pedalLine.textContent = 'Forgotten. The next Connect picks any Nano Cortex nearby and remembers it.';
    } }, 'Forget pedal');
    const auto = toggleSwitch('set-autoconnect', 'Reconnect to the last pedal at launch', shellBridge && pref.get('autoConnect', false), (v) => pref.set('autoConnect', v), !shellBridge);

    // Advanced
    const updSwitch = toggleSwitch('set-autoupdate', 'Check for updates automatically', shellInfo ? shellInfo.autoUpdate !== false : false,
      (v) => { if (shellBridge && shellBridge.setAutoUpdate) shellBridge.setAutoUpdate(v).catch(() => {}); }, !shellBridge);
    const devSwitch = toggleSwitch('set-devtools', 'Developer tools', devTools, setDevTools);
    const drawerAtLaunch = toggleSwitch('set-drawer', 'Show the Activity drawer at launch', pref.get('drawerAtLaunch', false), (v) => pref.set('drawerAtLaunch', v));
    const reveal = el('button', { class: 'btn small', dataset: { fk: 'set-reveal' }, disabled: !shellBridge ? 'true' : null,
      title: shellInfo ? shellInfo.recordingsDir : desktopOnly, onclick: () => shellBridge.revealRecordings() }, 'Show recordings folder');

    const general = el('div', { class: 'settings' },
      el('section', {}, el('h3', { text: 'Appearance' }),
        setRow('Accent colour', swatches),
        setRow('', dock), !shellBridge ? setNote(iconWord + ': ' + desktopOnly.toLowerCase()) : null),
      el('section', {}, el('h3', { text: 'Metronome' }),
        setRow('Output', out),
        setRow('Volume', vol),
        setRow('Default tempo', bpm, el('span', { class: 'set-unit', text: 'BPM' })),
        setRow('', follow),
        setNote('When on and connected, the metronome plays the preset\u2019s tempo and follows preset changes; changing the metronome\u2019s tempo writes it to the preset (Save keeps it).'),
        setRow('Beats per bar', beats),
        setRow('Opens in', opensIn),
        setRow('Pattern', patSel, el('span', { class: 'set-unit', text: 'Advanced mode' })),
        setRow('Subdivision', subSel),
        setRow('Count-in', ciSel),
        ...lvls.map(x => setRow(x.label + ' level', x.r, x.val)),
        el('h4', { class: 'set-sub', text: 'Sounds' }),
        ...SOUND_ROLES.map(([role, label]) => soundRow(role, label)),
        soundMsg),
      el('section', {}, el('h3', { text: 'Connection' }),
        setRow('', auto),
        setRow('', pedalLine, shellBridge ? forget : null)),
      el('section', {}, el('h3', { text: 'Advanced' }),
        setRow('', updSwitch),
        setNote(shellBridge ? 'Checks GitHub for new versions.' : desktopOnly, 'set-autoupdate-note'),
        ...generalRows.flatMap(f => f() || []),
        setRow('', devSwitch),
        setNote('Shows the Activity log, session recording and protocol details. For troubleshooting and development.', 'set-devtools-note'),
        devOnly(setRow('', drawerAtLaunch)),
        devOnly(setRow('Recordings', reveal, el('span', { class: 'set-unit', text: shellInfo ? shellInfo.recordingsDir : desktopOnly })))));

    // About: who made it, where it lives, and the quiet support link. Every link opens in the browser.
    const version = (shellInfo && shellInfo.version) || LINKS.version || '';
    const about = el('div', { class: 'about-page', dataset: { fk: 'about-page' } },
      el('section', {},
        el('div', { class: 'about-name' }, 'Nano Cortex Editor ', el('span', { class: 'about-ver', text: version, dataset: { fk: 'about-version' } })),
        setNote('Made by AJs Creations. Unofficial, free and open source.')),
      el('section', {}, el('h3', { text: 'Links' }),
        el('ul', { class: 'about-links' },
          el('li', {}, linkEl(LINKS.repo, 'GitHub repository', 'about-repo')),
          el('li', {}, linkEl(LINKS.manual, 'Manual', 'about-manual')),
          el('li', {}, linkEl(LINKS.mac, 'Native macOS edition', 'about-mac')),
          el('li', {}, linkEl(LINKS.support, 'Buy me a coffee', 'about-support')))),
      el('section', {},
        setNote('Neural DSP and Nano Cortex are trademarks of Neural DSP Technologies Oy; this project is not affiliated with or endorsed by Neural DSP.', 'about-trademark'),
        setNote('MIT licence, \u00a9 2026 AJs Creations. The Bluetooth protocol layer comes from the community Nano Cortex Editor by DrD85 and nano-cortex-web-editor by choldy (both MIT).', 'about-license')));

    // Tabs: General (the sections above), Device (the pedal's own settings, read when the tab opens), the pages other
    // files add (through addSettingsPage) and About.
    let devPage = null;
    const extras = settingsPages.filter(p => !p.available || p.available()).map(p => ({ ...p, node: p.build() }));
    const panes = el('div', { class: 'settings-panes' }, general, ...extras.map(p => p.node), about);
    const tabs = el('div', { class: 'seg settings-tabs', role: 'tablist', 'aria-label': 'Settings' });
    const showTab = (id) => {
      for (const b of tabs.children) { const on = b.dataset.tab === id; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
      general.hidden = id !== 'general';
      about.hidden = id !== 'about';
      for (const p of extras) p.node.hidden = id !== p.id;
      if (id === 'device') { if (!devPage) panes.append(devPage = devicePage()); else readDevice(); }
      if (devPage) devPage.hidden = id !== 'device';
    };
    const tabIds = ['general', 'device', ...extras.map(p => p.id), 'about'];
    tabs.append(...[['general', 'General'], ['device', 'Device'], ...extras.map(p => [p.id, p.label]), ['about', 'About']].map(([id, label]) =>
      el('button', { role: 'tab', 'aria-selected': 'false', dataset: { tab: id, fk: 'set-tab-' + id }, onclick: () => showTab(id) }, label)));
    const startTab = tab !== 'general' && tabIds.includes(tab) ? tab : 'general';
    showTab(startTab);
    const content = el('div', { class: 'settings-body' }, tabs, panes);
    await modal({
      title: 'Settings', wide: true, cls: 'settings-modal', content, enterSubmits: false,
      focus: startTab !== 'general' ? tabs.querySelector('[data-tab="' + startTab + '"]') : swatches.querySelector('.on'),
      buttons: [{ id: 'ok', label: 'Done', primary: true }],
    });
    for (const p of extras) if (p.closed) p.closed();
    dev.redraw = null;
    settingsOpen = false;
    render();
  }
  window.__openSettings = openSettings;
  if (shellBridge && shellBridge.onOpenSettings) shellBridge.onOpenSettings(openSettings);

  // ------------------------------------------------------------------ keyboard
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('.modal-bg')) return;
    const typing = typingTarget(e.target);

    if (modKey(e) && e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); doSaveAs(); return; }
    if (modKey(e) && e.shiftKey && e.key.toLowerCase() === 'e') { e.preventDefault(); doExportPreset(); return; }
    if (modKey(e) && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); doImportPreset(); return; }
    if (modKey(e) && e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); void doBackupPedal(); return; }
    if (modKey(e) && e.key.toLowerCase() === 's') { e.preventDefault(); doSave(); return; }
    if (modKey(e) && e.key.toLowerCase() === 'l') { e.preventDefault(); if (devTools) toggleDrawer(); return; }
    if (modKey(e) && e.key === ',') { e.preventDefault(); openSettings(); return; }
    if (modKey(e) && e.key.toLowerCase() === 'f') { e.preventDefault(); const f = $('presetFilter'); f.focus(); f.select(); return; }
    if (modKey(e) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      if (state.connected && !presetUnknownRefuses()) goToPreset(state.selectedPreset + (e.key === 'ArrowUp' ? -1 : 1));   // (next to which one?)
      return;
    }
    if (e.key === 'Escape') { if (pop) closePopover(); else if (state.tuner.open) { closeTuner(); renderTuner(); } else if (metro.open) toggleMetro(); else if (typing) e.target.blur(); return; }
    if (metro.open && e.key === ' ' && !typing) { e.preventDefault(); if (metro.tab === 'pedal') togglePedalMetro(); else if (metro.running) stopMetro(); else startMetro(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key.toLowerCase() === 't') { e.preventDefault(); if (metro.open) { if (metro.tab === 'pedal') tempoTap(); else tapTempo(); } else toggleTuner(); return; }
    if (e.key.toLowerCase() === 'n') { e.preventDefault(); toggleMetro(); return; }
    if (state.tuner.open || metro.open) return; // overlays own the keyboard while they're up
    if (e.target.closest && e.target.closest('.knob')) return; // knobs own their arrows

    // Every shortcut below calls preventDefault so the same keypress can't also
    // type into whatever it focuses (e.g. M focusing the effect search box).
    if (/^[1-8]$/.test(e.key)) { e.preventDefault(); select(STAGES[Number(e.key) - 1].key); focusNode(); return; }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (e.target.closest && e.target.closest('.preset-list')) return;
      const i = STAGES.findIndex(s => s.key === ui.selected);
      const n = (i + (e.key === 'ArrowRight' ? 1 : -1) + STAGES.length) % STAGES.length;
      e.preventDefault(); select(STAGES[n].key); focusNode(); return;
    }
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); if (stage(ui.selected)) toggleStage(ui.selected); return; }
    if (k === 'e') { e.preventDefault(); if (state.connected) openExpPanel(); return; }
    if (k === 'm' && state.blocks[ui.selected]) {
      e.preventDefault();
      const btn = document.querySelector('[data-fk="picker-' + ui.selected + '"]');
      if (btn) openModelPicker(ui.selected, btn);
      return;
    }
    if (e.key === '?') { e.preventDefault(); showShortcuts(); }
  });
  function openExpPanel() { select('exp'); requestExpAssignments(); }
  $('expBtn').addEventListener('click', () => openExpPanel());
  const focusNode = () => requestAnimationFrame(() => {
    const n = document.querySelector('[data-fk="node-' + ui.selected + '"]');
    if (n) n.focus({ preventScroll: true });
  });

  // preset list keyboard
  $('presetList').addEventListener('keydown', (e) => {
    if (!state.connected) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const rows = [...document.querySelectorAll('.preset-row')].map(r => Number(r.dataset.n));
      if (!rows.length) return;
      const i = rows.indexOf(ui.pendingPreset || state.selectedPreset);
      const next = rows[Math.max(0, Math.min(rows.length - 1, (i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1))))];
      ui.pendingPreset = next;
      document.querySelectorAll('.preset-row').forEach(r => r.classList.toggle('active', Number(r.dataset.n) === next));
      const row = document.querySelector('.preset-row[data-n="' + next + '"]');
      if (row) row.scrollIntoView({ block: 'nearest' });
      goToPresetSoon(next, row && row.seen, ++picks);
    }
  });

  // ------------------------------------------------------------------ single-preset JSON export & import (nano-preset)
  let presetFileBridge = (op, arg) => (shellBridge && shellBridge.presetFile
    ? shellBridge.presetFile(op, arg)
    : Promise.resolve({ ok: false, error: 'Preset file export and import require the desktop app.' }));
  let presetFormatCache = null;

  async function ensurePresetFormat() {
    if (presetFormatCache) return presetFormatCache;
    if (!window.NanoPresetFormat || !window.NanoPresetIO) throw new Error('Preset format support is not loaded.');
    let res = await presetFileBridge('format', {});
    if ((!res || !res.ok) && window.nanoLibrary && typeof window.nanoLibrary.format === 'function') {
      res = await window.nanoLibrary.format();
    }
    if (!res || !res.ok || !res.presetSchema || !res.backupSchema || !res.effects) {
      throw new Error((res && res.error) || 'Could not load the preset format schemas.');
    }
    const checker = NanoPresetFormat.createChecker({
      presetSchema: res.presetSchema,
      backupSchema: res.backupSchema,
      effects: res.effects,
    });
    presetFormatCache = { checker, effects: res.effects, presetSchema: res.presetSchema, backupSchema: res.backupSchema };
    return presetFormatCache;
  }

  function buildPedalSnapshot() {
    return {
      captureSlots: state.captureNames,
      cabSlots: state.irNames,
      libraryFactory: state.library.factory || [],
      libraryUser: state.library.user || [],
      irFactory: state.library.irFactory || [],
      irUser: state.library.irUser || [],
      currentCapture: state.currentCapture,
      activeCaptureSlot: activeCaptureSlot(),
      currentCab: {
        slot: activeIRSlot(),
        name: state.currentIR.shortName || '',
        mic: state.cabIR.mic || '',
        position: Number(state.cabIR.position) || 0,
      },
      currentEffects: Object.fromEntries(NanoPresetIO.SLOTS.map((s) => [s, { model: state.blocks[s].model, on: actualStageEnabled(s) }])),
      micsByCab: state.cabIR.micsByCab || {},
      tempoLocked: Boolean(tempo23() && scr.extClock),
      tempoRange: tempo23() ? { min: METRO_BPM[0], max: METRO_BPM[1], decimals: true } : { min: 30, max: 300, decimals: false },
    };
  }

  function buildImportEnv(link, sound, { extraLock = null, skipReadBack = false } = {}) {
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const env = {
      isLocked() {
        if (!state.connected || ui.links !== link) return 'disconnected';
        if (!stillOn(sound)) return 'preset-switched';
        if (typeof extraLock === 'function') {
          const reason = extraLock();
          if (reason) return reason;
        }
        return '';
      },
      setFileBusy(on) { state.fileBusy = Boolean(on); },
      async setGate(on, raw) {
        if (env.isLocked()) return false;
        const okOn = await runTrackedWrite(() => setStageOn('gate', on), { allowNoop: true });
        if (!okOn || env.isLocked()) return false;
        if (raw >= 108 && raw <= 208) {
          const pct = raw - 108;
          NanoLive.gate.setPercent(pct);
          noteExpressionLocalOverride('gate', 'range', pct);
          return runTrackedWrite(() => setGateReduction(pct));
        }
        NanoLive.gate.setRaw(raw);
        const encodedBytes = encodeVarint(clamp(Math.round(raw), 0, 255));
        const payload = new Uint8Array([0x00, 0xC0, 0x18, 0x0B, 0x20, ...encodedBytes, 0x28, 0x00, 0x1A, 0x00, 0x00, 0x00]);
        payload[0] = payload.length - 2;
        return runTrackedWrite(() => writeC304('Gate reduction raw ' + raw, payload, 'gate-reduction'));
      },
      setAmp(k, raw) {
        if (env.isLocked()) return Promise.resolve(false);
        state.amp[k] = raw;
        noteExpressionLocalOverride(k, 'range', raw);
        return runTrackedWrite(() => setAmpKnob(k, raw));
      },
      async setCaptureSlot(slot) {
        if (env.isLocked()) return false;
        if (slot === 0) return runTrackedWrite(() => setStageOn('capture', false), { allowNoop: true });
        if (state.capture.on && !state.capture.fromLibrary && activeCaptureSlot() === slot) return true;
        const prevSlot = activeCaptureSlot(), prevOn = state.capture.on, prevCap = { ...state.currentCapture };
        const ok = await runTrackedWrite(() => setCapture(slot));
        if (env.isLocked()) return false;
        if (!ok) {
          state.capture.on = prevOn; state.capture.selectedSlot = prevSlot; state.currentCapture = prevCap; render();
          return false;
        }
        if (ui.demo) demo.pickCapture(slot);
        render();
        return true;
      },
      setCaptureVolume(db) {
        if (env.isLocked()) return Promise.resolve(false);
        state.captureVolumeDb = db;
        noteExpressionLocalOverride('level', 'range', db);
        return runTrackedWrite(() => setCaptureVolumeDb(db));
      },
      async setCabSlot(slot) {
        if (env.isLocked()) return false;
        if (slot === 0) return runTrackedWrite(() => setStageOn('cab', false), { allowNoop: true });
        if (state.cabIR.on && !state.cabIR.fromLibrary && activeIRSlot() === slot) return true;
        const prevSlot = activeIRSlot(), prevOn = state.cabIR.on, prevIR = { ...state.currentIR }, prevMic = state.cabIR.mic, prevPos = state.cabIR.position;
        const ok = await runTrackedWrite(() => selectCabIRSlot(slot));
        if (env.isLocked()) return false;
        if (!ok) {
          state.cabIR.on = prevOn; state.cabIR.selectedSlot = prevSlot; state.currentIR = prevIR; state.cabIR.mic = prevMic; state.cabIR.position = prevPos; render();
          return false;
        }
        if (ui.demo) demo.pickIR(slot);
        render();
        return true;
      },
      async confirmCabSlot(slot, cabName) {
        await waitUntil(() => env.isLocked() || (gattWriteQueue.length === 0 && !gattWritePumpRunning), 3000);
        if (env.isLocked()) return false;
        await waitUntil(() => env.isLocked() || state.stateMode === 'idle', 2000);
        if (env.isLocked()) return false;
        const beforeReads = NanoLive.stateReads;
        const beforeRawSeq = lastRawStateSeq;
        const ok = await NanoLive.readCurrentState(3000);
        if (!ok || NanoLive.stateReads <= beforeReads || env.isLocked()) return false;
        // Verify raw field 12 (slot) + raw field 33 (cab identity) straight from the confirming wire reply
        // BEFORE any pendingIRSlotTarget or optimistic UI override.
        if (lastRawStateSeq > beforeRawSeq && lastRawStateReply) {
          const raw = lastRawStateReply;
          if (raw.preset !== null && raw.preset !== sound.n) return false;
          return Boolean(raw.cabOn && raw.cabSlot === slot && raw.irPresent && sameName(raw.irShortName, cabName));
        }
        // Real pedal must produce a raw wire state reply to authorize a persistent shared cab mic write.
        if (!ui.demo) return false;
        const actualDemoSlot = demo.currentIRSlot ? demo.currentIRSlot() : 0;
        const actualDemoName = actualDemoSlot ? (state.irNames.get(actualDemoSlot) || '') : '';
        return Boolean(actualStageEnabled('cab') && actualDemoSlot === slot && sameName(actualDemoName, cabName));
      },
      async setCabMic(mic, position) {
        if (env.isLocked()) return false;
        return runTrackedWrite(() => setCabIRMicPosition(mic, position));
      },
      async setCabTone(tone) {
        if (env.isLocked()) return false;
        const a = await runTrackedWrite(() => setCabIRLevelDb(tone.levelDb));
        if (!a || env.isLocked()) return false;
        const b = await runTrackedWrite(() => setCabIRHighPassHz(tone.highPassHz));
        if (!b || env.isLocked()) return false;
        return runTrackedWrite(() => setCabIRLowPassHz(tone.lowPassHz));
      },
      getBlockOn(slot) { return actualStageEnabled(slot); },
      setBlockOn(slot, on) {
        if (env.isLocked()) return Promise.resolve(false);
        return runTrackedWrite(() => setStageOn(slot, on), { allowNoop: true });
      },
      async clearBlock(slot) {
        if (env.isLocked()) return false;
        const b = state.blocks[slot];
        if (!b) return true;
        // Switch off on the pedal honestly without fabricating empty model state if firmware keeps the previous model.
        if (b.on || stageEnabled(slot)) return runTrackedWrite(() => setStageOn(slot, false), { allowNoop: true });
        return true;
      },
      async setBlockModel(slot, modelName) {
        if (env.isLocked()) return false;
        const b = state.blocks[slot];
        const prev = b ? {
          model: b.model, params: structuredClone(b.params), paramsLoaded: b.paramsLoaded,
          paramsFromCache: b.paramsFromCache, paramsFreshAt: b.paramsFreshAt,
          paramsFreshByIndex: b.paramsFreshByIndex, paramsFreshByIndexModel: b.paramsFreshByIndexModel,
          paramsFreshByIndexPreset: b.paramsFreshByIndexPreset,
          importedModel: b.importedModel, importedPreset: b.importedPreset,
        } : null;
        // readBack = false: NEVER ask the pedal for parameters during import (especially for switched-off blocks!).
        const ok = await runTrackedWrite(() => setFXModel(slot, modelName, false));
        if (env.isLocked()) return false;
        if (!ok && b && prev) {
          Object.assign(b, prev);
          render();
          return false;
        }
        if (ok && b) {
          b.paramsFreshAt = 0;
          b.paramsFreshByIndex = null;
        }
        return ok;
      },
      async setBlockParam(slot, paramPlan) {
        if (env.isLocked()) return false;
        const b = state.blocks[slot];
        const p = b && b.params && b.params.find((q) => sameName(q.name, paramPlan.name));
        if (!p) return false;
        const prevValue = p.value;
        p.value = coerceParamValue(p, paramPlan.value);
        // A file's raw value is exact: write that, not the rounded value's.
        const exact = Boolean(paramPlan.exact);
        if (exact) { p.pedalRaw = paramPlan.raw; p.pedalValue = p.value; }
        noteExpressionLocalOverride(slot, 'param', p);
        const ok = await runTrackedWrite(() => setFXParam(slot, p, null, false, exact));
        if (env.isLocked()) return false;
        if (!ok) {
          p.value = prevValue;
          // Never allow a failed parameter write to be treated as known for future export.
          b.importedModel = '';
          b.importedPreset = 0;
          b.paramsLoaded = false;
          b.paramsFreshAt = 0;
          b.paramsFreshByIndex = null;
          render();
          return false;
        }
        return true;
      },
      markBlockParamsKnown(slot, modelName) {
        if (env.isLocked()) return;
        const b = state.blocks[slot];
        if (!b) return;
        // Remember for subsequent exports without faking a fresh pedal read-back reply (paramsFreshAt stays 0).
        b.importedModel = modelName;
        b.importedPreset = state.selectedPreset;
        b.paramsPreset = state.selectedPreset;
        saveCurrentFxParamCache(slot);
      },
      async setTempo(bpm) {
        if (env.isLocked() || !NanoLive.presetSettled()) return false;
        const edits = NanoLive.edits, asked = Date.now();
        if (bpm === state.presetTempo && tempo.live === null && !edits.open('tempo')) return true;
        tempoCommit(bpm);
        await waitUntil(() => env.isLocked() || !edits.pending('tempo'), 3000);
        return !env.isLocked() && !edits.open('tempo') && edits.get('tempo').takenAt >= asked;
      },
      async setExpression(exprPlan) {
        if (env.isLocked()) return false;
        state.exp.preset = state.selectedPreset;
        state.exp.loaded = true;
        EXP_RANGES.forEach((r) => {
          const s = exprPlan.sweeps[r.key];
          state.exp.ranges[r.key] = s
            ? { on: true, inverted: Boolean(s.inverted), min: pctOfRaw(s.heelRaw), max: pctOfRaw(s.toeRaw) }
            : defaultExpRange();
        });
        EXP_BYPASS.forEach((b) => {
          const sw = exprPlan.switches[b.key];
          state.exp.bypass[b.key] = sw
            ? { on: true, mode: sw.mode, inverted: Boolean(sw.inverted), delay: sw.delayMs, latch: Boolean(sw.latch) }
            : defaultExpBypass();
        });
        const frame = expSaveFrame();
        if (frame.length - 2 > 255) return false;
        return runTrackedWrite(() => writeC304('Save expression assignments (preset ' + state.exp.preset + ')', frame, 'exp-save'));
      },
      async readBack({ expression, expectCabTone, expectOnFxSlots } = {}) {
        await waitUntil(() => env.isLocked() || (gattWriteQueue.length === 0 && !gattWritePumpRunning), 3000);
        await Promise.race([ui.bypassWriteChain, pause(skipReadBack ? 1500 : 2000)]);
        if (env.isLocked()) return { ok: false, actual: null };
        if (skipReadBack) return { ok: !env.isLocked(), actual: null };
        await pause(350);   // let any slot-select confirmatory state read kick off
        await waitUntil(() => env.isLocked() || state.stateMode === 'idle', 2000);
        if (env.isLocked()) return { ok: false, actual: null };

        const readStartedAt = Date.now();
        const beforeReads = NanoLive.stateReads;
        const beforeRawSeq = lastRawStateSeq;
        if (!ui.demo) cabTone.forget();
        state.protocol.skipFXModelApply = false;
        const lastAsked = Math.max(0, ...Object.values(typeof modelAsked !== 'undefined' ? modelAsked : {}).map((a) => (a && a.at) || 0));
        while (Date.now() <= lastAsked) await pause(2);
        const ok = await NanoLive.readCurrentState(4000);
        const gotFreshState = Boolean(ok && NanoLive.stateReads > beforeReads && (ui.demo || lastRawStateSeq > beforeRawSeq));
        if (env.isLocked()) return { ok: false, actual: null };

        if (expectCabTone && !ui.demo && cabTone.freshAt < readStartedAt) {
          requestCabIRParamRefresh();
          await waitUntil(() => env.isLocked() || (cabTone.freshAt >= readStartedAt && cabTone.allKnown()), 1500);
        }
        if (expectOnFxSlots && expectOnFxSlots.length && !ui.demo && !env.isLocked()) {
          await waitUntil(() => env.isLocked() || expectOnFxSlots.every((s) => {
            const b = state.blocks[s];
            const fresh = freshWireParamsForBlock(b, readStartedAt);
            return fresh !== null && fresh.length >= (b.params ? b.params.length : 0);
          }), 2500);
        }
        if (expression && !env.isLocked()) {
          state.exp.loaded = false;
          state.exp.freshAt = 0;
          requestExpAssignments();
          await waitUntil(() => env.isLocked() || (state.exp.freshAt >= readStartedAt && state.exp.loaded && state.exp.preset === state.selectedPreset), 2000);
        }
        if (env.isLocked()) return { ok: false, actual: null };
        render();
        return { ok: gotFreshState, actual: gotFreshState ? snapshotActualForReadBack({ readStartedAt, beforeRawSeq }) : null };
      },
      markUnsaved() {
        if (!env.isLocked()) {
          state.presetDirty = true;
          render();
        }
      },
    };
    return env;
  }

  // Headless export helper for MCP (export_current_preset / save_preset_to_library from_current):
  // reuses exact ownership, pinned-target, settled-state, and zero off-FX read guards without any native file dialog.
  // Honours caller-pinned { pinnedLink, pinnedSound } captured before any async work (never re-pins to a newer preset).
  async function exportCurrentPresetData({ includeRaw = true, includeExpression = true, meta = null, pinnedLink, pinnedSound } = {}) {
    const busyWhy = presetIOBusyReason();
    if (busyWhy) return { ok: false, error: busyWhy, busy: true };
    if (!state.connected) return { ok: false, error: 'The editor is not connected to a Nano Cortex.' };
    if (ui.presetUnknown || NanoLive.presetToken() === null) return { ok: false, error: pedalUnread() || presetUnread() };
    if (NanoLive.edits.pending() || gattWriteQueue.length || gattWritePumpRunning) {
      return { ok: false, error: 'Wait a moment while edits finish syncing to the pedal before exporting.' };
    }

    const link = pinnedLink !== undefined ? pinnedLink : ui.links;
    const sound = pinnedSound || currentSound();
    if (link !== ui.links) return { ok: false, error: 'The connection to the pedal changed before export started.' };
    if (!stillOn(sound)) return { ok: false, error: 'The pedal switched presets before export started.' };
    const pinnedName = storedName(sound.n), pinnedEmpty = presetEmpty(sound.n);
    ui.presetIOBusy = true;
    renderHead();
    try {
      const unread = await refuseStart();
      if (unread) return { ok: false, error: unread };
      const checkPinned = () => {
        if (!state.connected || link !== ui.links) return 'The connection to the pedal changed before export finished.';
        if (!stillOn(sound)) return 'The pedal switched presets before export finished.';
        if (!NanoLive.presetSettled()) return presetUnread();
        return '';
      };
      { const err = checkPinned(); if (err) return { ok: false, error: err }; }

      const { checker, effects } = await ensurePresetFormat();
      if (!state.library.loaded) await ensureLibrary();
      { const err = checkPinned(); if (err) return { ok: false, error: err }; }

      if (includeExpression && !(state.exp && state.exp.loaded && state.exp.preset === sound.n)) {
        requestExpAssignments();
        await waitUntil(() => !state.connected || link !== ui.links || !stillOn(sound) || (state.exp && state.exp.loaded && state.exp.preset === sound.n), 2000);
        { const err = checkPinned(); if (err) return { ok: false, error: err }; }
      }

      const serialized = NanoPresetIO.serializePreset({
        state,
        presetNumber: sound.n,
        presetName: pinnedName,
        presetEmpty: pinnedEmpty,
        activeCaptureSlot: activeCaptureSlot(),
        activeIRSlot: activeIRSlot(),
        selectedIRIsFactory: selectedIRIsFactory(),
        cabToneKnown: cabTone.known,
        gateRaw: NanoLive.gate.raw,
        gatePercent: NanoLive.gate.percent,
        gateExactRaw: NanoLive.gate.exactRaw,
        appVersion: LINKS.version || null,
        isDemo: ui.demo,
        includeRaw: includeRaw !== false,
        includeExpression: includeExpression !== false,
        meta,
        effects,
        checker,
        captureCloudIdFn: window.NanoText ? NanoText.captureCloudId : null,
      });
      if (!serialized.ok) return { ok: false, error: serialized.error };
      return {
        ok: true,
        number: sound.n,
        name: serialized.suggestedName,
        data: serialized.data,
        json: serialized.json,
        notices: serialized.notices || [],
        warnings: serialized.warnings || [],
        unreadSlots: serialized.unreadSlots || [],
      };
    } finally {
      ui.presetIOBusy = false;
      render();
    }
  }

  // Headless import runner for MCP `import_preset`: claims ui.presetIOBusy synchronously, enforces caller-pinned
  // link+sound captured BEFORE any async lookup (never re-pins to a newer preset/connection), stops any audition,
  // runs the caller's confirmation callback, re-verifies pinned target, applies live edits only (applyCabMic is
  // ALWAYS false), and reads back fresh state.
  async function runAgentImport({ validated, options = {}, confirm, pinnedLink, pinnedSound }) {
    const busyWhy = presetIOBusyReason();
    if (busyWhy) return { ok: false, error: busyWhy, busy: true };
    if (!state.connected) return { ok: false, error: 'The editor is not connected to a Nano Cortex.' };
    if (ui.presetUnknown || NanoLive.presetToken() === null) return { ok: false, error: pedalUnread() || presetUnread() };

    const link = pinnedLink !== undefined ? pinnedLink : ui.links;
    const sound = pinnedSound || currentSound();
    const checkPinned = (phase) => {
      if (!state.connected || link !== ui.links) return 'The connection to the pedal was lost ' + phase + ', so nothing was sent.';
      if (!stillOn(sound)) return 'The pedal switched to another preset ' + phase + ', so nothing was sent.';
      return '';
    };
    { const err = checkPinned('before import started'); if (err) return { ok: false, error: err }; }

    const pinnedLabel = presetName(sound.n);
    ui.presetIOBusy = true;
    renderHead();
    try {
      const unread = await refuseStart();
      if (unread) return { ok: false, error: unread };
      { const err = checkPinned('while waiting for the pedal'); if (err) return { ok: false, error: err }; }
      if (!NanoLive.presetSettled()) return { ok: false, error: presetUnread() };
      if (!(await stopAnyAudition('importing a preset'))) return { ok: false, error: 'Could not stop the active preview before importing.' };
      { const err = checkPinned('while stopping the preview'); if (err) return { ok: false, error: err }; }

      const format = await ensurePresetFormat();
      if (!state.library.loaded) await ensureLibrary();
      { const err = checkPinned('before import started'); if (err) return { ok: false, error: err }; }

      const plan = NanoPresetIO.planImport({
        preset: validated.preset,
        pedal: buildPedalSnapshot(),
        effects: format.effects,
        formatWarnings: validated.warnings || [],
      });

      const approved = await confirm({ plan, sound, pinnedLabel });
      if (!approved) return { canceled: true };

      { const err = checkPinned('while the dialog was open'); if (err) return { ok: false, error: err }; }

      ui.lastAction = 'Importing “' + plan.preset.name + '”…';
      render();
      const result = await NanoPresetIO.applyImportPlan({
        plan,
        options: {
          missingCapture: options.missingCapture || 'keep',
          missingCab: options.missingCab || 'keep',
          applyCabMic: false,
          applyExpression: Boolean(options.applyExpression),
        },
        env: buildImportEnv(link, sound),
      });
      return { ...result, plan, sound };
    } finally {
      state.fileBusy = false;
      ui.presetIOBusy = false;
      ui.lastAction = '';
      render();
    }
  }

  function presetIOBusyReason() {
    if (ui.restoreBusy) return 'A pedal restore is already in progress.';
    if (ui.backupBusy) return 'A pedal backup is already in progress.';
    if (ui.presetIOBusy || state.fileBusy) return 'A preset export or import is already in progress.';
    if (saveRunning || state.saveBusy || ui.presetReorderBusy || ui.scanning || ui.uploading || NanoTransfer.busy || ui.cabIRLoadActive) {
      return 'Wait for the current pedal operation to finish first.';
    }
    return '';
  }

  function freshWireParamsForBlock(b, readStartedAt) {
    if (!b || !b.paramsLoaded || b.paramsFromCache) return null;
    if (b.paramsFreshAt < readStartedAt || b.paramsFreshByIndexModel !== b.model || b.paramsFreshByIndexPreset !== state.selectedPreset) return null;
    const map = b.paramsFreshByIndex;
    if (!(map instanceof Map)) return null;
    const out = [];
    for (const p of (b.params || [])) {
      const wireIdx = p.wireIndex === undefined ? p.index : p.wireIndex;
      const at = map.get(wireIdx);
      if (typeof at === 'number' && at >= readStartedAt) out.push({ name: p.name, value: p.value });
    }
    return out;
  }

  function snapshotActualForReadBack({ readStartedAt = 0, beforeRawSeq = -1 } = {}) {
    const rawWire = beforeRawSeq >= 0 && lastRawStateSeq > beforeRawSeq && lastRawStateReply && lastRawStateReply.at >= readStartedAt
      ? lastRawStateReply
      : null;
    const effects = {};
    for (const slot of NanoPresetIO.SLOTS) {
      const b = state.blocks[slot];
      const on = actualStageEnabled(slot);
      // Require per-index fresh wire replies whenever a wire reply arrived or on a real pedal;
      // a 1-float partial reply must NEVER stamp unreceived indices fresh!
      const wireFresh = freshWireParamsForBlock(b, readStartedAt);
      const useDemoSynthetic = ui.demo && !wireFresh && !(b.paramsFreshAt >= readStartedAt);
      const paramsFresh = useDemoSynthetic
        ? Boolean(!demo.hooks.dropFxReply && on)
        : Boolean(wireFresh !== null);
      const params = useDemoSynthetic
        ? (b.params || []).map((p) => ({ name: p.name, value: p.value }))
        : (wireFresh || []);
      effects[slot] = { model: b.model, on, paramsFresh, params };
    }
    const expFresh = Boolean(state.exp && state.exp.freshAt >= readStartedAt && state.exp.loaded && state.exp.preset === state.selectedPreset);
    const sweeps = {};
    const switches = {};
    if (expFresh) {
      for (const [coreKey] of NanoPresetIO.SWEEP_KEYS) {
        const r = state.exp.ranges && state.exp.ranges[coreKey];
        if (r && r.on) sweeps[coreKey] = { heelRaw: rawOfPct(r.min), toeRaw: rawOfPct(r.max), inverted: Boolean(r.inverted) };
      }
      for (const k of NanoPresetIO.SWITCH_KEYS) {
        const sw = state.exp.bypass && state.exp.bypass[k];
        if (sw && sw.on) switches[k] = { mode: sw.mode, inverted: Boolean(sw.inverted), delayMs: Math.round(Number(sw.delay) || 0), latch: Boolean(sw.latch) };
      }
    }
    const cabToneFresh = ui.demo
      ? Boolean(!state.cabIR.fromLibrary && !demo.hooks.dropCabReply)
      : Boolean(cabTone.freshAt >= readStartedAt && cabTone.allKnown());
    // When a real wire reply was received, read cab identity, mic, and position strictly from raw wire fields
    // so absent field 33 or invalid position never carries over prior mic or optimistic UI position.
    let cabOn, cabName, cabMic, cabPos, cabMicVerified;
    if (rawWire) {
      cabOn = rawWire.cabOn;
      cabName = rawWire.irPresent ? rawWire.irShortName : '';
      cabMic = rawWire.mic;
      cabPos = rawWire.position || 0;
      cabMicVerified = rawWire.micVerified;
    } else if (ui.demo) {
      cabOn = actualStageEnabled('cab');
      cabName = state.currentIR.shortName || (activeIRSlot() ? state.irNames.get(activeIRSlot()) : '') || '';
      cabMic = state.cabIR.mic || '';
      const p = Number(state.cabIR.position);
      cabPos = Number.isInteger(p) && p >= 1 && p <= 6 ? p : 0;
      cabMicVerified = Boolean(!demo.hooks.dropCabMic && cabMic && cabPos >= 1 && cabPos <= 6);
    } else {
      cabOn = actualStageEnabled('cab');
      cabName = '';
      cabMic = '';
      cabPos = 0;
      cabMicVerified = false;
    }
    return {
      name: storedName(state.selectedPreset) || presetName(state.selectedPreset),
      gate: { on: actualStageEnabled('gate'), raw: NanoLive.gate.raw },
      amp: { ...state.amp },
      capture: {
        on: actualStageEnabled('capture'),
        name: rawWire
          ? (rawWire.capPresent ? rawWire.capName : '')
          : (state.currentCapture.name || (activeCaptureSlot() ? state.captureNames.get(activeCaptureSlot()) : '') || ''),
        volumeDb: state.captureVolumeDb || 0,
        volumeRaw: NanoPresetIO.captureDbToRaw(state.captureVolumeDb || 0),
      },
      cab: {
        on: cabOn,
        slot: rawWire ? rawWire.cabSlot : (activeIRSlot() || 0),
        relinkedFromUnlinked: Boolean(ui.demo && demo.hooks.simulateCabRelink && demo.hooks.simulateCabRelink === state.selectedPreset),
        name: cabName,
        mic: cabMic,
        position: cabPos,
        micVerified: cabMicVerified,
        toneKnown: cabToneFresh,
        levelDb: state.cabIR.levelDb,
        highPassHz: state.cabIR.highPassHz,
        lowPassHz: state.cabIR.lowPassHz,
        levelRaw: Number.isFinite(Number(state.cabIR.levelDb)) ? NanoPresetIO.cabLevelDbToRaw(state.cabIR.levelDb) : null,
        hpRaw: Number.isFinite(Number(state.cabIR.highPassHz)) ? NanoPresetIO.cabFilterHzToRaw(state.cabIR.highPassHz, 20, 800) : null,
        lpRaw: Number.isFinite(Number(state.cabIR.lowPassHz)) ? NanoPresetIO.cabFilterHzToRaw(state.cabIR.lowPassHz, 1000, 20000) : null,
      },
      effects,
      tempo: state.presetTempo,
      expression: { fresh: expFresh, sweeps, switches },
    };
  }

  // Runs a write function while tracking every writeC304 call it triggers; returns false if any write failed or was dropped.
  async function runTrackedWrite(fn, { allowNoop = false } = {}) {
    const done = trackEditWrites();
    let result, writes;
    try { result = await fn(); } catch { result = false; } finally { writes = await done(); }
    if (result === false) return false;
    if (!writes.every(Boolean)) return false;
    if (!writes.length && !allowNoop && result !== true) return false;
    return true;
  }

  async function doExportPreset() {
    // Synchronously check busy/connection and claim ownership + pin target BEFORE the first await!
    const busyWhy = presetIOBusyReason();
    if (busyWhy) { toast(busyWhy); return { ok: false, error: busyWhy, busy: true }; }
    if (!state.connected) { const why = 'Connect your Nano Cortex first'; toast(why); return { ok: false, error: why }; }
    if (ui.presetUnknown || NanoLive.presetToken() === null) { const why = pedalUnread() || presetUnread(); toast(why); return { ok: false, error: why }; }
    if (NanoLive.edits.pending() || gattWriteQueue.length || gattWritePumpRunning) {
      const why = 'Wait a moment while edits finish syncing to the pedal before exporting.';
      toast(why);
      return { ok: false, error: why };
    }

    const link = ui.links, sound = currentSound();
    const pinnedName = storedName(sound.n), pinnedEmpty = presetEmpty(sound.n);
    ui.presetIOBusy = true;
    renderHead();
    try {
      const unread = await refuseStart();
      if (unread) return { ok: false, error: unread };
      if (!state.connected || link !== ui.links || !stillOn(sound) || !NanoLive.presetSettled()) {
        const why = !state.connected || link !== ui.links
          ? 'The connection to the pedal changed before export finished.'
          : !stillOn(sound) ? 'The pedal switched presets before export finished.' : presetUnread();
        toast(why);
        return { ok: false, error: why };
      }

      const { checker, effects } = await ensurePresetFormat();
      if (!state.library.loaded) await ensureLibrary();
      if (!state.connected || link !== ui.links || !stillOn(sound) || !NanoLive.presetSettled()) {
        const why = !state.connected || link !== ui.links
          ? 'The connection to the pedal changed before export finished.'
          : 'The pedal switched presets before export finished.';
        toast(why);
        return { ok: false, error: why };
      }

      const serialized = NanoPresetIO.serializePreset({
        state,
        presetNumber: sound.n,
        presetName: pinnedName,
        presetEmpty: pinnedEmpty,
        activeCaptureSlot: activeCaptureSlot(),
        activeIRSlot: activeIRSlot(),
        selectedIRIsFactory: selectedIRIsFactory(),
        cabToneKnown: cabTone.known,
        gateRaw: NanoLive.gate.raw,
        gatePercent: NanoLive.gate.percent,
        gateExactRaw: NanoLive.gate.exactRaw,
        appVersion: LINKS.version || null,
        isDemo: ui.demo,
        effects,
        checker,
        captureCloudIdFn: window.NanoText ? NanoText.captureCloudId : null,
      });
      if (!serialized.ok) {
        await modal({ title: 'Could not export preset', body: serialized.error, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: serialized.error };
      }

      const saved = await presetFileBridge('export', { suggestedName: serialized.suggestedName, json: serialized.json });
      if (!saved || saved.canceled) return { canceled: true };
      if (!saved.ok) {
        await modal({ title: 'Could not export preset', body: saved.error || 'The file could not be written.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: saved.error || 'write failed' };
      }
      log('Exported preset ' + sound.n + ' “' + serialized.suggestedName + '” to ' + saved.name
        + (serialized.notices.length ? ' (' + serialized.notices.join(' ') + ')' : ''));
      toast('Exported “' + serialized.suggestedName + '” to ' + saved.name
        + (serialized.notices.length ? ' — ' + serialized.notices[0] : ''));
      return { ok: true, name: saved.name, suggestedName: serialized.suggestedName, notices: serialized.notices };
    } catch (err) {
      log('ERROR: export preset: ' + err.message);
      await modal({ title: 'Could not export preset', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return { ok: false, error: err.message };
    } finally {
      ui.presetIOBusy = false;
      render();
    }
  }

  function canSendToPedal() {
    const busyWhy = presetIOBusyReason();
    if (busyWhy) return { ok: false, reason: busyWhy };
    if (!state.connected) return { ok: false, reason: 'Connect your Nano Cortex to send presets to the pedal.' };
    if (ui.presetUnknown || NanoLive.presetToken() === null) return { ok: false, reason: pedalUnread() || presetUnread() };
    if (!NanoLive.presetSettled()) return { ok: false, reason: presetUnread() };
    return { ok: true, reason: '' };
  }

  async function confirmAndApplyValidatedPreset({ validated, format, link, sound, pinnedLabel, checkPinned, switchToEditorOnApply = false, expressionDefaultOn = true, allowPersistentCabMic = true }) {
    if (!state.library.loaded) await ensureLibrary();
    { const err = checkPinned('before import started'); if (err) { toast(err); return { ok: false, error: err }; } }

    const plan = NanoPresetIO.planImport({
      preset: validated.preset,
      pedal: buildPedalSnapshot(),
      effects: format.effects,
      formatWarnings: validated.warnings || [],
    });

    // Confirmation summary before writing a single byte (shared by file Import, Library Send to Pedal, and MCP import_preset)
    let capChoiceEl = null, cabChoiceEl = null, applyMicEl = null, applyExpEl = null;
    const bodyNodes = [
      el('p', {
        text: 'Apply “' + plan.preset.name + '” to Preset ' + sound.n + ' · “' + pinnedLabel + '” as unsaved live edits. Nothing is saved on the pedal until you click Save or Save as'
          + (allowPersistentCabMic && plan.cab.micChange ? ' (unless you also opt in below to update the shared cab slot’s microphone persistently).' : '.'),
      }),
    ];
    if (isDirtyNow()) {
      bodyNodes.push(el('p', { class: 'note', text: 'Preset ' + sound.n + ' currently has unsaved edits; importing will replace them.' }));
    }

    // Loudness jump notices (same thresholds as MCP import_preset)
    const loudNotices = window.NanoLibraryCore ? NanoLibraryCore.computeLoudnessNotices({
      plan,
      currentAmpLevelRaw: state.amp && state.amp.level,
      currentCaptureVolumeDb: state.captureVolumeDb || 0,
      currentCabLevelDb: state.cabIR && state.cabIR.levelDb,
      cabLevelKnown: cabTone.known('level'),
    }) : [];
    if (loudNotices.length) {
      bodyNodes.push(el('div', { class: 'preset-io-section', dataset: { fk: 'import-loudness' } },
        el('h4', { text: 'Loudness change' }),
        el('ul', { class: 'preset-io-list warn' }, ...loudNotices.map((m) => el('li', { text: m })))));
    }

    if (plan.capture.action === 'missing') {
      capChoiceEl = el('select', { class: 'select', dataset: { fk: 'import-missing-capture-choice' }, 'aria-label': 'Missing capture handling' },
        el('option', { value: 'keep', text: 'Keep current capture' }),
        el('option', { value: 'bypass', text: 'Switch capture off' }));
      const capCloudUuid = window.NanoLibraryCore ? NanoLibraryCore.normalizedCloudUuid(plan.capture.cloudId) : null;
      bodyNodes.push(el('div', { class: 'preset-io-choice', dataset: { fk: 'import-missing-capture' } },
        el('p', { text: plan.capture.message }),
        capChoiceEl,
        capCloudUuid && openCloudCapture ? el('button', {
          type: 'button',
          class: 'btn ghost small',
          dataset: { fk: 'import-missing-capture-cloud' },
          style: 'margin-top:8px',
          onclick: () => { Promise.resolve(openCloudCapture(capCloudUuid)).catch(() => {}); },
        }, 'Open Capture on Cortex Cloud') : null));
    }
    if (plan.cab.action === 'missing') {
      cabChoiceEl = el('select', { class: 'select', dataset: { fk: 'import-missing-cab-choice' }, 'aria-label': 'Missing cab handling' },
        el('option', { value: 'keep', text: 'Keep current cab / IR' }),
        el('option', { value: 'bypass', text: 'Switch cab / IR off' }));
      bodyNodes.push(el('div', { class: 'preset-io-choice', dataset: { fk: 'import-missing-cab' } },
        el('p', { text: plan.cab.message }), cabChoiceEl));
    }
    if (allowPersistentCabMic && plan.cab.micChange) {
      const mc = plan.cab.micChange;
      applyMicEl = el('input', { type: 'checkbox', dataset: { fk: 'import-apply-cab-mic' } });
      bodyNodes.push(el('label', { class: 'preset-io-opt' },
        applyMicEl,
        el('span', { text: 'Also update persistent cab slot ' + mc.slot + ' (“' + mc.cabName + '”) microphone to ' + mc.mic + ', position ' + mc.position + ' (changes slot ' + mc.slot + ' for every preset using it)' })));
    }
    if (!expressionDefaultOn && plan.expression && plan.expression.action === 'apply') {
      applyExpEl = el('input', { type: 'checkbox', checked: false, dataset: { fk: 'import-apply-expression' } });
      bodyNodes.push(el('label', { class: 'preset-io-opt' },
        applyExpEl,
        el('span', { text: 'Also apply expression pedal assignments as live edits (off by default)' })));
    }
    const allNotes = [
      ...(!allowPersistentCabMic && plan.cab.micChange
        ? ['Shared cab slot ' + plan.cab.micChange.slot + ' microphone will NOT be changed by Send to Pedal (change it in the Cab / IR inspector if wanted).']
        : []),
      ...plan.warnings,
      ...plan.skipped,
    ];
    if (allNotes.length) {
      bodyNodes.push(el('div', { class: 'preset-io-section', dataset: { fk: 'import-warnings' } },
        el('h4', { text: 'Notes & warnings' }),
        el('ul', { class: 'preset-io-list warn' }, ...allNotes.map((w) => el('li', { text: w })))));
    }

    const choice = await modal({
      title: 'Import “' + plan.preset.name + '”?',
      wide: true,
      content: el('div', { dataset: { fk: 'preset-import-modal' } }, ...bodyNodes),
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Import as live edits', primary: true }],
    });
    if (choice !== 'ok') return { canceled: true };

    const missingCapture = capChoiceEl ? capChoiceEl.value : 'keep';
    const missingCab = cabChoiceEl ? cabChoiceEl.value : 'keep';
    const applyCabMic = allowPersistentCabMic ? Boolean(applyMicEl && applyMicEl.checked) : false;
    const applyExpression = applyExpEl ? Boolean(applyExpEl.checked) : Boolean(expressionDefaultOn);

    { const err = checkPinned('while the dialog was open'); if (err) { toast(err); return { ok: false, error: err }; } }

    ui.lastAction = 'Importing “' + plan.preset.name + '”…';
    render();
    const result = await NanoPresetIO.applyImportPlan({
      plan,
      options: { missingCapture, missingCab, applyCabMic, applyExpression },
      env: buildImportEnv(link, sound),
    });

    if (!result.ok) {
      log('Import stopped (' + result.aborted + '): ' + result.message);
      const hasPersistent = Array.isArray(result.persistentChanges) && result.persistentChanges.length > 0;
      const abortTail = hasPersistent
        ? 'The preset itself was not saved, but a persistent cab-slot change went out before stopping: ' + result.persistentChanges.join('; ') + '.'
        : 'Nothing was saved.';
      const content = el('div', { dataset: { fk: 'import-aborted' } },
        el('p', { text: result.message }),
        el('p', { class: 'note', text: result.applied.length + ' setting' + (result.applied.length === 1 ? '' : 's') + ' sent before stopping; ' + result.remaining.length + ' not sent. ' + abortTail }));
      await modal({ title: 'Import stopped', wide: true, content, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return result;
    }

    log('Imported preset “' + result.presetName + '” as unsaved live edits (' + result.applied.length + ' steps'
      + (result.skipped.length ? ', ' + result.skipped.length + ' skipped' : '')
      + (result.failed.length ? ', ' + result.failed.length + ' failed' : '')
      + (result.diffs.length ? ', ' + result.diffs.length + ' read-back diff(s)' : '') + ')');

    if (switchToEditorOnApply) setViewTab('editor');

    if (result.skipped.length || result.failed.length || result.diffs.length) {
      const sections = [
        el('p', { text: '“' + result.presetName + '” was applied to Preset ' + sound.n + ' as unsaved live edits. Choose Save, Save as, or Discard when ready.' }),
      ];
      if (result.skipped.length) {
        sections.push(el('div', { class: 'preset-io-section' },
          el('h4', { text: 'Skipped' }),
          el('ul', { class: 'preset-io-list warn' }, ...result.skipped.map((s) => el('li', { text: s })))));
      }
      if (result.failed.length) {
        sections.push(el('div', { class: 'preset-io-section' },
          el('h4', { text: 'Could not apply' }),
          el('ul', { class: 'preset-io-list err' }, ...result.failed.map((s) => el('li', { text: s })))));
      }
      if (result.diffs.length) {
        sections.push(el('div', { class: 'preset-io-section' },
          el('h4', { text: 'Differed on read-back' }),
          el('ul', { class: 'preset-io-list warn' }, ...result.diffs.map((s) => el('li', { text: s })))));
      }
      await modal({
        title: 'Imported “' + result.presetName + '” with notes',
        wide: true,
        content: el('div', { dataset: { fk: 'import-report' } }, ...sections),
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
    } else {
      toast('Imported “' + result.presetName + '” as unsaved edits. Save, Save as, or Discard when ready.');
    }
    return result;
  }

  async function sendLibraryPresetToPedal(presetDocOrOpts, optsArg = {}) {
    // Synchronously check busy/connection and claim ownership + pin link/sound BEFORE ANY await (including library lookup)!
    const busyWhy = presetIOBusyReason();
    if (busyWhy) { toast(busyWhy); return { ok: false, error: busyWhy, busy: true }; }
    if (!state.connected) { const why = 'Connect your Nano Cortex first'; toast(why); return { ok: false, error: why }; }
    if (ui.presetUnknown || NanoLive.presetToken() === null) { const why = pedalUnread() || presetUnread(); toast(why); return { ok: false, error: why }; }

    const loadPreset = presetDocOrOpts && typeof presetDocOrOpts.loadPreset === 'function' ? presetDocOrOpts.loadPreset : null;
    const pinnedLink = presetDocOrOpts && presetDocOrOpts.pinnedLink !== undefined ? presetDocOrOpts.pinnedLink : ui.links;
    const pinnedSound = (presetDocOrOpts && presetDocOrOpts.pinnedSound) || currentSound();
    const link = pinnedLink, sound = pinnedSound;
    const pinnedLabel = presetName(sound.n);
    ui.presetIOBusy = true;
    renderHead();
    try {
      const checkPinned = (phase) => {
        if (!state.connected || link !== ui.links) return 'The connection to the pedal was lost ' + phase + ', so nothing was sent.';
        if (!stillOn(sound)) return 'The pedal switched to another preset ' + phase + ', so nothing was sent.';
        return '';
      };

      let presetDoc = loadPreset ? null : presetDocOrOpts;
      let warnings = (optsArg && Array.isArray(optsArg.warnings)) ? optsArg.warnings : [];
      if (loadPreset) {
        const loaded = await loadPreset();
        { const err = checkPinned('while loading the preset from the library'); if (err) { toast(err); return { ok: false, error: err }; } }
        if (!loaded || !loaded.ok || !loaded.preset) {
          const why = (loaded && loaded.error) || 'Could not load preset from library.';
          toast(why);
          return { ok: false, error: why };
        }
        presetDoc = loaded.preset;
        warnings = Array.isArray(loaded.warnings) ? loaded.warnings : [];
      }

      const unread = await refuseStart();
      if (unread) return { ok: false, error: unread };
      { const err = checkPinned('while waiting for the pedal'); if (err) { toast(err); return { ok: false, error: err }; } }
      if (!NanoLive.presetSettled()) {
        const why = presetUnread();
        toast(why);
        return { ok: false, error: why };
      }
      if (!(await stopAnyAudition('sending a library preset'))) return { ok: false, error: 'audition active' };
      { const err = checkPinned('while stopping the preview'); if (err) { toast(err); return { ok: false, error: err }; } }

      let format;
      try { format = await ensurePresetFormat(); } catch (err) {
        await modal({ title: 'Could not send preset', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: err.message };
      }
      { const err = checkPinned('while loading preset format'); if (err) { toast(err); return { ok: false, error: err }; } }

      const validated = NanoPresetIO.validatePresetFile(JSON.stringify(presetDoc), format.checker);
      if (!validated.ok) {
        const shown = validated.errors.slice(0, 12);
        const content = el('div', { dataset: { fk: 'import-errors' } },
          el('p', { text: 'This library preset is not valid, so nothing was sent to the pedal:' }),
          el('ul', { class: 'preset-io-list err' }, ...shown.map((e) => el('li', { text: (e.path ? e.path + ': ' : '') + e.message }))));
        await modal({ title: 'Cannot send preset', wide: true, content, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, errors: validated.errors };
      }
      if (warnings.length && !validated.warnings.length) validated.warnings = warnings;

      return await confirmAndApplyValidatedPreset({
        validated,
        format,
        link,
        sound,
        pinnedLabel,
        checkPinned,
        switchToEditorOnApply: true,
        expressionDefaultOn: false,
        allowPersistentCabMic: false,
      });
    } finally {
      state.fileBusy = false;
      ui.presetIOBusy = false;
      ui.lastAction = '';
      render();
    }
  }

  async function doImportPreset() {
    // Synchronously check busy/connection and claim import ownership + pin target BEFORE the first await!
    const busyWhy = presetIOBusyReason();
    if (busyWhy) { toast(busyWhy); return { ok: false, error: busyWhy, busy: true }; }
    if (!state.connected) { const why = 'Connect your Nano Cortex first'; toast(why); return { ok: false, error: why }; }
    if (ui.presetUnknown || NanoLive.presetToken() === null) { const why = pedalUnread() || presetUnread(); toast(why); return { ok: false, error: why }; }

    const link = ui.links, sound = currentSound();
    const pinnedLabel = presetName(sound.n);
    ui.presetIOBusy = true;
    renderHead();
    try {
      const checkPinned = (phase) => {
        if (!state.connected || link !== ui.links) return 'The connection to the pedal was lost ' + phase + ', so nothing was sent.';
        if (!stillOn(sound)) return 'The pedal switched to another preset ' + phase + ', so nothing was sent.';
        return '';
      };

      const unread = await refuseStart();
      if (unread) return { ok: false, error: unread };
      { const err = checkPinned('while waiting for the pedal'); if (err) { toast(err); return { ok: false, error: err }; } }
      if (!NanoLive.presetSettled()) {
        const why = presetUnread();
        toast(why);
        return { ok: false, error: why };
      }
      if (!(await stopAnyAudition('importing a preset'))) return { ok: false, error: 'audition active' };
      { const err = checkPinned('while stopping the preview'); if (err) { toast(err); return { ok: false, error: err }; } }

      let format;
      try { format = await ensurePresetFormat(); } catch (err) {
        await modal({ title: 'Could not import preset', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: err.message };
      }

      const opened = await presetFileBridge('open', {});
      if (!opened || opened.canceled) return { canceled: true };
      if (!opened.ok) {
        await modal({ title: 'Could not open preset file', body: opened.error || 'The file could not be read.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: opened.error || 'open failed' };
      }
      if (opened.tooLarge) {
        const msg = '“' + opened.name + '” is larger than the 256 KB limit for a preset file.';
        await modal({ title: 'Cannot import preset', body: msg, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: msg };
      }

      const validated = NanoPresetIO.validatePresetFile(opened.bytes, format.checker);
      if (!validated.ok) {
        const shown = validated.errors.slice(0, 12);
        const more = validated.errors.length - shown.length;
        const content = el('div', { dataset: { fk: 'import-errors' } },
          el('p', { text: '“' + opened.name + '” is not a valid Nano Cortex preset file, so nothing was sent to the pedal:' }),
          el('ul', { class: 'preset-io-list err' },
            ...shown.map((e) => el('li', { text: (e.path ? e.path + ': ' : '') + e.message })),
            more > 0 ? el('li', { text: '… and ' + more + ' more problem' + (more === 1 ? '' : 's') + '.' }) : null));
        await modal({ title: 'Cannot import preset', wide: true, content, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, errors: validated.errors };
      }

      return await confirmAndApplyValidatedPreset({
        validated,
        format,
        link,
        sound,
        pinnedLabel,
        checkPinned,
        switchToEditorOnApply: false,
      });
    } finally {
      state.fileBusy = false;
      ui.presetIOBusy = false;
      ui.lastAction = '';
      render();
    }
  }

  window.__presetIO = {
    setBridge(fn) { presetFileBridge = fn; presetFormatCache = null; },
    exportPreset: doExportPreset,
    importPreset: doImportPreset,
    snapshotActualForReadBack,
    lastRawState: () => lastRawStateReply,
    lastRawStateSeq: () => lastRawStateSeq,
  };
  if (shellBridge && shellBridge.onPresetAction) {
    shellBridge.onPresetAction((action) => {
      if (action === 'export') void doExportPreset();
      else if (action === 'import') void doImportPreset();
      else if (action === 'backup') void doBackupPedal();
      else if (action === 'restore') void doRestoreFromBackup();
    });
  }

  // ------------------------------------------------------------------ Phase B: muted 64-preset backup
  let backupStorageOverride = null;
  let backupTiming = {};

  function getBackupStorage() {
    if (backupStorageOverride) return backupStorageOverride;
    if (window.nanoLibrary && typeof window.nanoLibrary.backupCreate === 'function') {
      return {
        create: (arg) => window.nanoLibrary.backupCreate(arg),
        save: (arg) => window.nanoLibrary.backupSave(arg),
        list: () => window.nanoLibrary.backupList(),
        get: (arg) => window.nanoLibrary.backupGet(arg),
        interrupted: () => window.nanoLibrary.backupInterrupted(),
        clearInterrupted: (arg) => window.nanoLibrary.backupClearInterrupted(arg),
      };
    }
    return null;
  }

  // Requests a fresh type 65 -> type 66 read-back and returns the exact raw field 16 byte (0 or 1; non-0/1 rejected).
  // Only accepts a type-66 reply that arrives strictly AFTER the type-65 request has been sent.
  async function readFreshMuteOutput({ timeoutMs = 3000, retries = 1 } = {}) {
    const link = ui.links;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (!state.connected || ui.links !== link) {
        return { ok: false, fresh: false, reportedMuteOutput: null, reportedMuteOutputRaw: null, error: 'Connection lost while reading Mute Guitar Output.' };
      }
      const reqSent = await requestDeviceSettings();
      if (!state.connected || ui.links !== link) {
        return { ok: false, fresh: false, reportedMuteOutput: null, reportedMuteOutputRaw: null, error: 'Connection lost while reading Mute Guitar Output.' };
      }
      if (!reqSent) continue;
      const afterReqSeq = dev.settingsSeq;
      const got = await waitUntil(() => !state.connected || ui.links !== link || dev.settingsSeq > afterReqSeq, timeoutMs);
      if (!state.connected || ui.links !== link) {
        return { ok: false, fresh: false, reportedMuteOutput: null, reportedMuteOutputRaw: null, error: 'Connection lost while reading Mute Guitar Output.' };
      }
      if (got && dev.settingsSeq > afterReqSeq) {
        return {
          ok: true,
          fresh: true,
          reportedMuteOutputRaw: dev.reportedMuteOutputRaw,
          reportedMuteOutput: dev.reportedMuteOutput,
        };
      }
    }
    return {
      ok: false,
      fresh: false,
      reportedMuteOutput: null,
      reportedMuteOutputRaw: null,
      error: 'Could not read a fresh Mute Guitar Output confirmation from the pedal.',
    };
  }

  // Writes Mute Guitar Output (type 67 field 13) and genuinely confirms a FRESH post-write read-back
  // from type 66 field 16 === (want ? 1 : 0). Strictly sends a post-write type-65 request and ONLY accepts
  // a type-66 report arriving AFTER that post-write type-65 request is sent; resets prior attempt state
  // before every retry so a dropped retry reply never falls back to a prior attempt's OFF report.
  async function setAndConfirmMuteOutput(want, { timeoutMs = 3000, retries = 1, fromRestore = false, guard = null, link: pinnedLink } = {}) {
    want = Boolean(want);
    const wantRaw = want ? 1 : 0;
    const link = pinnedLink !== undefined ? pinnedLink : ui.links;
    let lastFreshReply = false;
    let lastFreshRaw = null;
    let lastFreshBool = null;

    const checkGuard = async (attempt) => (typeof guard === 'function' ? String((await guard(attempt)) || '') : '');
    dev.muteConfirmActive = true;
    const prevUnmuting = restoreUnmutingNow;
    if (fromRestore && !want) restoreUnmutingNow = true;
    clearTimeout(dev.monitorReadTimer);
    dev.monitorReadTimer = null;
    try {
      for (let attempt = 0; attempt <= retries; attempt++) {
        // Invalidate any readback from a previous attempt before sending a new write!
        lastFreshReply = false;
        lastFreshRaw = null;
        lastFreshBool = null;

        // P0 (3) & P0 (4): Recheck cancel, dirty, origin, raw conflicts, and journal identity BEFORE every write attempt & retry!
        const gErr = await checkGuard(attempt);
        if (gErr) {
          return {
            ok: false,
            confirmed: false,
            fresh: false,
            aborted: true,
            reportedMuteOutput: null,
            reportedMuteOutputRaw: null,
            error: gErr,
          };
        }

        if (!state.connected || ui.links !== link || !dev.settings) {
          return {
            ok: false,
            confirmed: false,
            fresh: false,
            reportedMuteOutput: null,
            reportedMuteOutputRaw: null,
            error: 'Connection lost while setting Mute Guitar Output.',
          };
        }
        const writeP = writeMonitorSetting('muteOutput', want, { fromRestore: Boolean(fromRestore) });
        const sent = writeP ? await writeP : false;
        if (!state.connected || ui.links !== link) {
          return {
            ok: false,
            confirmed: false,
            fresh: false,
            reportedMuteOutput: null,
            reportedMuteOutputRaw: null,
            error: 'Connection lost while setting Mute Guitar Output.',
          };
        }
        if (!sent) continue;

        // Explicitly send the post-write type-65 request and capture afterReqSeq AFTER it is sent,
        // so any delayed pre-write type-66 arriving before type-65 goes out is strictly ignored!
        clearTimeout(dev.monitorReadTimer);
        dev.monitorReadTimer = null;
        const reqSent = await requestDeviceSettings();
        if (!state.connected || ui.links !== link) {
          return {
            ok: false,
            confirmed: false,
            fresh: false,
            reportedMuteOutput: null,
            reportedMuteOutputRaw: null,
            error: 'Connection lost while confirming Mute Guitar Output.',
          };
        }
        if (!reqSent) continue;

        const afterReqSeq = dev.settingsSeq;
        const got = await waitUntil(
          () => !state.connected || ui.links !== link || (dev.settingsSeq > afterReqSeq && dev.reportedMuteOutputRaw === wantRaw),
          timeoutMs
        );
        if (!state.connected || ui.links !== link) {
          return {
            ok: false,
            confirmed: false,
            fresh: false,
            reportedMuteOutput: null,
            reportedMuteOutputRaw: null,
            error: 'Connection lost while confirming Mute Guitar Output.',
          };
        }
        if (dev.settingsSeq > afterReqSeq) {
          lastFreshReply = true;
          lastFreshRaw = dev.reportedMuteOutputRaw;
          lastFreshBool = dev.reportedMuteOutput;
        }
        if (got && dev.settingsSeq > afterReqSeq && dev.reportedMuteOutputRaw === wantRaw) {
          return {
            ok: true,
            confirmed: true,
            fresh: true,
            reportedMuteOutput: dev.reportedMuteOutput,
            reportedMuteOutputRaw: dev.reportedMuteOutputRaw,
          };
        }
        if (dev.settingsSeq > afterReqSeq && dev.reportedMuteOutputRaw !== wantRaw) {
          const reqSent2 = await requestDeviceSettings();
          if (state.connected && ui.links === link && reqSent2) {
            const seq2 = dev.settingsSeq;
            await waitUntil(() => !state.connected || ui.links !== link || dev.settingsSeq > seq2, Math.min(800, timeoutMs));
            if (state.connected && ui.links === link && dev.settingsSeq > seq2) {
              lastFreshReply = true;
              lastFreshRaw = dev.reportedMuteOutputRaw;
              lastFreshBool = dev.reportedMuteOutput;
              if (dev.reportedMuteOutputRaw === wantRaw) {
                return {
                  ok: true,
                  confirmed: true,
                  fresh: true,
                  reportedMuteOutput: dev.reportedMuteOutput,
                  reportedMuteOutputRaw: dev.reportedMuteOutputRaw,
                };
              }
            }
          }
        }
      }
    } finally {
      restoreUnmutingNow = prevUnmuting;
      dev.muteConfirmActive = false;
    }
    delete dev.monitorPending.muteOutput;
    if (dev.settings && typeof dev.reportedMuteOutput === 'boolean') {
      dev.settings.muteOutput = dev.reportedMuteOutput;
      if (dev.redraw) dev.redraw();
    }
    return {
      ok: false,
      confirmed: false,
      fresh: lastFreshReply,
      reportedMuteOutput: lastFreshReply ? lastFreshBool : null,
      reportedMuteOutputRaw: lastFreshReply ? lastFreshRaw : null,
      error: 'Could not confirm Mute Guitar Output ' + (want ? 'ON' : 'OFF') + ' (type 66 field 16 === ' + wantRaw + ') from the pedal.',
    };
  }

  function renderBackupRecoveryBanner() {
    const notice = $('backupRecoveryNotice');
    if (!notice) return;
    const marker = ui.interruptedBackup;
    if (!marker) {
      notice.hidden = true;
      return;
    }
    const textEl = notice.querySelector('.txt');
    const restoreBtn = $('backupRecoveryRestore');
    const baseText = (window.NanoBackupRestore && NanoBackupRestore.INTERRUPTED_BANNER_TEXT)
      || 'A backup was interrupted — Mute Guitar Output may still be ON. Check/restore Mute before playing.';
    const extra = marker.originPreset ? ' (Origin preset: ' + marker.originPreset + '.)' : '';
    if (textEl) textEl.textContent = baseText + extra;
    if (restoreBtn) {
      const hasKnownOriginalMute = typeof marker.originalMuteOutput === 'boolean';
      const canRestore = Boolean(state.connected && dev.settings && !ui.backupBusy && !ui.restoreBusy && !ui.restoreRecoveryBusy && hasKnownOriginalMute);
      restoreBtn.hidden = false;
      restoreBtn.disabled = !canRestore;
      restoreBtn.textContent = !hasKnownOriginalMute
        ? 'Check Mute in Settings'
        : state.connected ? 'Restore Mute Output' : 'Reconnect to Restore Mute';
    }
    const dismissBtn = $('backupRecoveryDismiss');
    if (dismissBtn) dismissBtn.disabled = Boolean(ui.backupBusy || ui.restoreBusy || ui.restoreRecoveryBusy);
    notice.hidden = false;
  }

  async function refreshBackupRecoveryBanner() {
    const storage = getBackupStorage();
    if (!storage || typeof storage.interrupted !== 'function') {
      renderBackupRecoveryBanner();
      return null;
    }
    try {
      const res = await storage.interrupted();
      ui.interruptedBackup = res && res.ok && res.interrupted ? res.interrupted : null;
    } catch {
      // Keep existing state on transient error.
    }
    renderBackupRecoveryBanner();
    return ui.interruptedBackup;
  }

  if ($('backupRecoveryRestore')) {
    $('backupRecoveryRestore').addEventListener('click', async () => {
      const marker = ui.interruptedBackup;
      if (!marker || typeof marker.originalMuteOutput !== 'boolean' || !state.connected || !dev.settings || ui.backupBusy || ui.restoreBusy || ui.restoreRecoveryBusy) return;
      // R4 P0: Share exclusive recovery busy lock AND pin ui.links synchronously BEFORE first await;
      // NEVER pass fromRestore: true from backup recovery!
      const pinnedLink = ui.links;
      ui.restoreRecoveryBusy = true;
      renderBackupRecoveryBanner();
      renderRestoreRecoveryBanner();
      const btn = $('backupRecoveryRestore');
      btn.disabled = true;
      btn.textContent = 'Restoring…';
      try {
        const wantMute = marker.originalMuteOutput === true;
        const res = await setAndConfirmMuteOutput(wantMute, {
          fromRestore: false,
          link: pinnedLink,
          timeoutMs: backupTiming.muteTimeoutMs !== undefined ? backupTiming.muteTimeoutMs : 3000,
          retries: 1,
          guard: () => {
            if (!state.connected || ui.links !== pinnedLink || ui.backupBusy || ui.restoreBusy) {
              return 'Pedal disconnected, reconnected, or busy before restoring backup Mute.';
            }
            return '';
          },
        });
        if (!res.ok || !res.confirmed) {
          toast((res && res.aborted && res.error) || ('Could not confirm Mute Guitar Output ' + (wantMute ? 'ON' : 'OFF') + '. Check Settings → Device.'));
          return;
        }
        const storage = getBackupStorage();
        if (storage && storage.clearInterrupted) {
          await storage.clearInterrupted({ backupId: marker.backupId, muteRestored: true });
        }
        ui.interruptedBackup = null;
        toast('Mute Guitar Output restored to ' + (wantMute ? 'ON' : 'OFF') + '.');
      } catch (err) {
        toast('Could not restore Mute Guitar Output: ' + (err && err.message ? err.message : err));
      } finally {
        ui.restoreRecoveryBusy = false;
        renderBackupRecoveryBanner();
        renderRestoreRecoveryBanner();
      }
    });
  }

  if ($('backupRecoveryDismiss')) {
    $('backupRecoveryDismiss').addEventListener('click', async () => {
      if (ui.backupBusy || ui.restoreBusy || ui.restoreRecoveryBusy) return;
      const marker = ui.interruptedBackup;
      const storage = getBackupStorage();
      ui.restoreRecoveryBusy = true;
      renderBackupRecoveryBanner();
      renderRestoreRecoveryBanner();
      try {
        if (marker && storage && storage.clearInterrupted) {
          await storage.clearInterrupted({ backupId: marker.backupId, dismissed: true }).catch(() => {});
        }
        ui.interruptedBackup = null;
      } finally {
        ui.restoreRecoveryBusy = false;
        renderBackupRecoveryBanner();
        renderRestoreRecoveryBanner();
      }
    });
  }

  function backupBusyReason() {
    if (ui.restoreBusy) return 'A pedal restore is already in progress.';
    if (ui.restoreRecoveryBusy) return 'A restore or backup recovery action is already in progress.';
    if (ui.backupBusy) return 'A pedal backup is already in progress.';
    if (ui.presetIOBusy || state.fileBusy) return 'A preset export or import is already in progress.';
    if (saveRunning || state.saveBusy || ui.presetReorderBusy || ui.scanning || ui.uploading || NanoTransfer.busy || ui.cabIRLoadActive) {
      return 'Wait for the current pedal operation to finish before starting a backup.';
    }
    if (auditioning() || irAuditioning()) {
      return 'Stop the active preview / audition before starting a backup.';
    }
    return '';
  }

  function buildBackupPreflightEnv() {
    return {
      isConnected: () => Boolean(state.connected),
      isBusy: () => Boolean(backupBusyReason()),
      busyReason: () => backupBusyReason(),
      isListReady: () => Boolean(state.protocol.metadataLoaded && NanoLive.positionsKnown() && !ui.presetUnknown && NanoLive.presetToken() !== null),
      listUnknownReason: () => pedalUnread() || 'The preset list and positions are not known yet. Wait a moment or click Refresh.',
      isDirty: () => Boolean(isDirtyNow()),
      getMuteOutput: () => (!dev.monitorPending.muteOutput && dev.settings && typeof dev.reportedMuteOutput === 'boolean' ? dev.reportedMuteOutput : null),
      getSelectedPreset: () => Number(state.selectedPreset),
      isPresetEmpty: (n) => presetEmpty(n),
    };
  }

  function openBackupProgressModal(onCancel) {
    const statusText = el('p', { class: 'backup-prog-text', dataset: { fk: 'backup-progress-text' }, text: 'Preparing backup…' });
    const mutePill = el('p', { class: 'backup-mute-pill', dataset: { fk: 'backup-mute-pill' }, text: 'Mute Guitar Output: checking…' });
    const barFill = el('span', { dataset: { fk: 'backup-progress-bar' } });
    const countText = el('span', { class: 'upd-pct', dataset: { fk: 'backup-progress-count' }, text: '0 / 0' });
    const cancelBtn = el('button', {
      class: 'btn',
      dataset: { fk: 'backup-cancel-btn' },
      onclick: () => {
        cancelBtn.disabled = true;
        cancelBtn.textContent = 'Cancelling after current preset…';
        onCancel();
      },
    }, 'Cancel Backup');
    const bg = el('div', { class: 'modal-bg backup-progress-bg' },
      el('div', { class: 'modal wide backup-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Backing up Nano Cortex', dataset: { fk: 'backup-progress-modal' } },
        el('h2', { text: 'Backing Up Nano Cortex' }),
        mutePill,
        statusText,
        el('div', { class: 'upd-progress' }, el('div', { class: 'upd-bar' }, barFill), countText),
        el('div', { class: 'row' }, cancelBtn)));
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return; }
      e.stopPropagation();
    };
    document.addEventListener('keydown', onKey, true);
    document.body.append(bg);
    cancelBtn.focus();
    return {
      update({ done = 0, total = 0, message = '', muteText = '' } = {}) {
        if (message) statusText.textContent = message;
        if (muteText) mutePill.textContent = muteText;
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
        barFill.style.width = pct + '%';
        countText.textContent = total > 0 ? (done + ' / ' + total + ' (' + pct + '%)') : 'Reading…';
      },
      close() {
        document.removeEventListener('keydown', onKey, true);
        bg.remove();
      },
    };
  }

  async function doBackupPedal({ skipResultModal = false } = {}) {
    if (!window.NanoBackupRestore || !window.NanoPresetFormat || !window.NanoPresetIO) {
      const msg = 'Backup support is not loaded.';
      toast(msg);
      return { ok: false, error: msg };
    }
    const storage = getBackupStorage();
    if (!storage) {
      const msg = 'Backup storage requires the desktop app.';
      await modal({ title: 'Cannot start backup', body: msg, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return { ok: false, code: 'no_storage', error: msg };
    }

    // 1. Pre-flight check before showing confirmation modal
    const pf0 = NanoBackupRestore.checkPreflight(buildBackupPreflightEnv());
    if (!pf0.ok) {
      const content = el('div', { dataset: { fk: 'backup-blocked-modal' } },
        el('p', { text: pf0.message }));
      await modal({
        title: 'Cannot start backup',
        content,
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return { ok: false, code: pf0.code, error: pf0.message, blocked: true, switchedAny: false };
    }

    let format;
    try { format = await ensurePresetFormat(); } catch (err) {
      await modal({ title: 'Cannot start backup', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return { ok: false, code: 'format_unavailable', error: err.message, switchedAny: false };
    }

    // 2. MANDATORY Pre-flight confirmation modal (with explicit firmware cab-relink warning!)
    const originName = presetName(pf0.originPreset);
    const muteNote = pf0.originalMuteOutput
      ? 'Mute Guitar Output is already ON and will stay ON after the backup.'
      : 'Turns Mute Guitar Output ON (confirmed from the pedal before switching anything) and restores it to OFF afterward.';
    const preflightContent = el('div', { class: 'backup-preflight', dataset: { fk: 'backup-preflight-modal' } },
      el('p', { text: 'Back up all 64 presets, footswitch assignments, and slot references into Nano Cortex Library/backups/.' }),
      el('ul', { class: 'backup-steps' },
        el('li', { text: 'Reads the full 64-preset list, footswitches, and pedal library first.' }),
        el('li', { text: muteNote }),
        el('li', { text: 'Steps through ' + pf0.usedCount + ' non-empty preset' + (pf0.usedCount === 1 ? '' : 's') + ' and returns to Preset ' + pf0.originPreset + ' · “' + originName + '”. ' + pf0.emptyCount + ' empty slot' + (pf0.emptyCount === 1 ? '' : 's') + ' will be recorded as empty without loading them.' }),
        el('li', { text: 'Never queries switched-off effects, and never saves capture files or serial numbers.' })),
      el('div', { class: 'backup-relink-warn', dataset: { fk: 'backup-cab-relink-warning' } },
        el('strong', { text: 'Firmware cab-slot relink notice: ' }),
        NanoBackupRestore.CAB_RELINK_WARNING));

    const choice = await modal({
      title: 'Back Up Pedal (64 Presets)?',
      wide: true,
      content: preflightContent,
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'ok', label: 'Start Muted Backup', primary: true },
      ],
    });
    if (choice !== 'ok') return { canceled: true, switchedAny: false };

    // Re-check preflight right after confirmation (in case user edited/disconnected while modal was open).
    const pf = NanoBackupRestore.checkPreflight(buildBackupPreflightEnv());
    if (!pf.ok) {
      await modal({
        title: 'Cannot start backup',
        content: el('div', { dataset: { fk: 'backup-blocked-modal' } }, el('p', { text: pf.message })),
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return { ok: false, code: pf.code, error: pf.message, blocked: true, switchedAny: false };
    }

    const link = ui.links;
    const here = () => Boolean(state.connected && ui.links === link);
    let cancelRequested = false;
    let progressModal = null;

    ui.backupBusy = true;
    ui.lastAction = 'Backing up pedal…';
    render();

    const settlePresetData = async (n, { timeoutMs = 5000 } = {}) => {
      if (!here() || Number(state.selectedPreset) !== n) return { ok: false, error: 'Preset ' + n + ' is not active.' };
      const shortMs = Math.min(3000, timeoutMs);

      // 1. Cab tone params if cab is on & slot-based (never for bypassed / library cabs)
      if (state.cabIR.on && !state.cabIR.fromLibrary && !cabTone.allKnown()) {
        for (let t = 0; t < 2 && here() && !cabTone.allKnown(); t++) {
          requestCabIRParamRefresh();
          await waitUntil(() => !here() || cabTone.allKnown(), shortMs);
        }
      }
      if (!here()) return { ok: false, error: 'Pedal disconnected.' };

      // 2. Switched-ON known FX params ONLY (NEVER query switched-off effects — real pedal crash risk!)
      if (!ui.demo) {
        const missingOn = () => FX_BLOCK_KEYS.filter((k) => {
          const b = state.blocks[k];
          return b && b.on && b.model !== 'None' && !b.unknownId && !(b.paramsLoaded && !b.paramsFromCache);
        });
        if (missingOn().length) {
          await waitUntil(() => !here() || !missingOn().length, shortMs);
          const stillMissing = missingOn();
          if (here() && stillMissing.length) {
            NanoLive.queueFXParamReads(stillMissing);
            await waitUntil(() => !here() || !missingOn().length, shortMs);
          }
        }
      }
      if (!here()) return { ok: false, error: 'Pedal disconnected.' };

      // 3. Expression assignments (type 60 -> 61, 1 retry)
      if (!(state.exp && state.exp.loaded && state.exp.preset === n)) {
        for (let t = 0; t < 2 && here(); t++) {
          requestExpAssignments();
          const gotExp = await waitUntil(
            () => !here() || (state.exp && state.exp.loaded && state.exp.preset === n),
            shortMs
          );
          if (gotExp && here() && state.exp.loaded && state.exp.preset === n) break;
        }
      }
      if (!here()) return { ok: false, error: 'Pedal disconnected.' };
      return { ok: Number(state.selectedPreset) === n };
    };

    const backupEnv = {
      ...buildBackupPreflightEnv(),
      isDirty: unsavedLatch(),
      isBusy: () => false,   // we already claimed ui.backupBusy above
      isStillConnected: () => here(),
      getAppVersion: () => LINKS.version || null,
      getFirmware: () => (state.firmware && String(state.firmware).trim()) || null,
      getListToken: () => NanoLive.placed,
      isListStillValid: (tok) => here() && NanoLive.positionsKnown() && NanoLive.placed === tok,
      getPresetName: (n) => presetName(n),
      getFootswitches: () => {
        const slots = state.presetSlots || {};
        const fsNum = (v) => (Number.isInteger(v) && v >= 0 && v < 64 ? v + 1 : null);
        return ui.slotsLost
          ? { IA: null, IB: null, IIA: null, IIB: null }
          : { IA: fsNum(slots.a1), IB: fsNum(slots.b1), IIA: fsNum(slots.a2), IIB: fsNum(slots.b2) };
      },
      getCaptureNames: () => new Map(state.captureNames),
      getIrNames: () => new Map(state.irNames),
      getLibrary: () => state.library,
      captureCloudIdFn: window.NanoText ? NanoText.captureCloudId : null,
      storage,
      stopAudition: () => stopAnyAudition('backing up the pedal'),
      async readFreshListAndLibrary({ timeoutMs = 10000 } = {}) {
        if (!here()) return { ok: false, error: 'Pedal disconnected.' };
        state.protocol.metadataLoaded = false;
        state.protocol.feSyncComplete = false;
        state.stateMode = 'metadata';
        state.feBytes = [];
        const sent = await writeC304('FE metadata request', bytesFromHex('06 C0 08 03 01 00 00 00'));
        if (!sent || !here()) {
          state.stateMode = 'idle';
          return { ok: false, error: 'Could not request the preset list from the pedal.' };
        }
        const gotList = await waitUntil(
          () => !here() || (state.protocol.metadataLoaded && state.protocol.feSyncComplete && state.stateMode !== 'metadata' && NanoLive.positionsKnown()),
          timeoutMs
        );
        if (!gotList || !here() || !state.protocol.metadataLoaded) {
          state.stateMode = 'idle';
          return { ok: false, error: 'Timed out reading the 64-preset list from the pedal.' };
        }

        state.library.loaded = false;
        requestLibraryContent();
        const gotLib = await waitUntil(() => !here() || state.library.loaded, timeoutMs);
        if (!gotLib || !here() || !state.library.loaded) {
          return { ok: false, error: 'Timed out reading the pedal library.' };
        }

        return {
          ok: true,
          presetCount: 64,
          captureSlotCount: captureSlotCount(),
          cabSlotCount: irSlotCount(),
          emptySet: new Set(state.emptyPresets),
          footswitches: backupEnv.getFootswitches(),
          captureNames: new Map(state.captureNames),
          irNames: new Map(state.irNames),
          library: state.library,
        };
      },
      readFreshMuteOutput: (opts) => readFreshMuteOutput(opts),
      setAndConfirmMuteOutput: (want, opts) => setAndConfirmMuteOutput(want, opts),
      async loadAndSettlePreset(n, { timeoutMs = 5000, retries = 1, originRestore = false } = {}) {
        for (let attempt = 0; attempt <= retries; attempt++) {
          if (!here()) return { ok: false, error: 'Pedal disconnected.' };
          if (backupEnv.isDirty()) return { ok: false, dirty: true, error: 'Unsaved edits on the pedal: nothing more was switched.' };
          if (ui.demo && demo.hooks.failPresetLoad && (demo.hooks.failPresetLoad === n || (Array.isArray(demo.hooks.failPresetLoad) && demo.hooks.failPresetLoad.includes(n)))) {
            continue;
          }
          const change = await changePreset(n, timeoutMs);
          if (!here()) return { ok: false, error: 'Pedal disconnected.' };
          if (change.refused) return { ok: false, refused: true, dirty: change.dirty, error: change.refused };   // asked again it says the same
          if (change.dirty) return { ok: false, dirty: true, error: change.unconfirmed ? 'The pedal did not confirm switching to preset ' + n + '.' : 'The pedal reported unsaved edits while switching to preset ' + n + '.' };
          if (ui.demo) {
            demo.load(n);
            NanoLive.presetKnown();
            await new Promise((r) => setTimeout(r, backupTiming.demoStepDelayMs !== undefined ? backupTiming.demoStepDelayMs : 25));
            if (!here()) return { ok: false, error: 'Pedal disconnected.' };
          } else if (!change.ok || Number(state.selectedPreset) !== n || !NanoLive.presetSettled()) continue;
          if (originRestore) return { ok: true };
          const sRes = await settlePresetData(n, { timeoutMs });
          if (sRes.ok) return { ok: true };
        }
        return { ok: false, error: 'Preset ' + n + ' did not respond in time.' };
      },
      settleCurrentPreset: (n, opts) => settlePresetData(n, opts),
      serializeCurrentPreset: (n) => NanoPresetIO.serializePreset({
        state,
        presetNumber: n,
        presetName: storedName(n),
        presetEmpty: presetEmpty(n),
        activeCaptureSlot: activeCaptureSlot(),
        activeIRSlot: activeIRSlot(),
        selectedIRIsFactory: selectedIRIsFactory(),
        cabToneKnown: cabTone.known,
        gateRaw: NanoLive.gate.raw,
        gatePercent: NanoLive.gate.percent,
        gateExactRaw: NanoLive.gate.exactRaw,
        appVersion: LINKS.version || null,
        isDemo: ui.demo,
        includeRaw: true,
        includeExpression: true,
        backupMode: true,
        effects: format.effects,
        checker: format.checker,
        captureCloudIdFn: window.NanoText ? NanoText.captureCloudId : null,
      }),
    };

    let result;
    try {
      progressModal = openBackupProgressModal(() => { cancelRequested = true; });
      result = await NanoBackupRestore.runBackup({
        env: backupEnv,
        checker: format.checker,
        isCancelRequested: () => cancelRequested,
        timing: backupTiming,
        onState(st) {
          if (!progressModal) return;
          if (st === NanoBackupRestore.STATES.READ_LIST_AND_LIBRARY) {
            progressModal.update({ message: 'Reading 64-preset list, footswitches, and library…', muteText: 'Mute Guitar Output: ' + (pf.originalMuteOutput ? 'already ON' : 'will turn ON before switching') });
          } else if (st === NanoBackupRestore.STATES.MUTE_OUTPUT) {
            progressModal.update({ message: 'Confirming Mute Guitar Output ON…', muteText: 'Mute Guitar Output: confirming ON…' });
          } else if (st === NanoBackupRestore.STATES.SCAN_PRESETS) {
            progressModal.update({ muteText: 'Mute Guitar Output: ON (confirmed)' });
          } else if (st === NanoBackupRestore.STATES.RESTORE_ORIGIN_AND_MUTE) {
            progressModal.update({ muteText: pf.originalMuteOutput ? 'Mute Guitar Output: keeping ON' : 'Mute Guitar Output: restoring OFF…' });
          }
        },
        onProgress(p) {
          if (p.message) { ui.lastAction = p.message; renderStatus(); }
          if (progressModal) progressModal.update({ done: p.done, total: p.total, message: p.message });
        },
      });
    } finally {
      if (progressModal) { progressModal.close(); progressModal = null; }
      ui.backupBusy = false;
      ui.lastAction = '';
      render();
      window.dispatchEvent(new CustomEvent('nano-backup-ended'));   // the Library lists it, if it is open
      await refreshBackupRecoveryBanner();
    }

    log('Pedal backup finished (' + result.state + ')'
      + (result.backupId ? ' in backups/' + result.backupId : '')
      + (result.counts ? ' [ok=' + result.counts.ok + ', empty=' + result.counts.empty + ', partial=' + result.counts.partial + ', failed=' + result.counts.failed + ']' : ''));

    if (!skipResultModal) {
      const titleMap = {
        DONE: 'Backup Complete',
        PARTIAL: 'Backup Finished with Notes',
        CANCELLED: 'Backup Cancelled (Incomplete)',
        INTERRUPTED: 'Backup Interrupted',
        FAILED: 'Backup Failed',
      };
      const nodes = [];
      if (result.error) {
        nodes.push(el('p', { class: 'warn', text: result.error }));
      }
      if (result.backupId && result.counts) {
        const c = result.counts;
        nodes.push(el('p', {
          text: 'Saved to Nano Cortex Library/backups/' + result.backupId + '/ (' + c.ok + ' ok, ' + c.empty + ' empty'
            + (c.partial ? ', ' + c.partial + ' partial' : '')
            + (c.failed ? ', ' + c.failed + ' failed' : '')
            + (result.complete ? ' — complete backup' : ' — incomplete') + ').',
        }));
      }
      const bypassedCount = (result.bypassedUnreadSlots || []).reduce((acc, x) => acc + (x.slots ? x.slots.length : 0), 0);
      if (bypassedCount > 0) {
        nodes.push(el('p', {
          class: 'note',
          text: bypassedCount + ' switched-off effect' + (bypassedCount === 1 ? '' : 's')
            + ' across ' + result.bypassedUnreadSlots.length + ' preset' + (result.bypassedUnreadSlots.length === 1 ? '' : 's')
            + ' were not queried for pedal safety and are recorded transparently as unread (status: ok).',
        }));
      }
      if (result.originRestoreWarning) {
        nodes.push(el('p', { class: 'warn', text: result.originRestoreWarning }));
      } else if (result.muteRestoreWarning) {
        nodes.push(el('p', { class: 'warn', text: result.muteRestoreWarning }));
      } else if (result.state === NanoBackupRestore.STATES.INTERRUPTED) {
        nodes.push(el('p', { class: 'warn', text: NanoBackupRestore.INTERRUPTED_BANNER_TEXT }));
      } else if (result.originSkippedEmpty) {
        nodes.push(el('p', {
          class: 'note',
          text: (result.originNote || ('Origin Preset ' + result.originPreset + ' is empty and was not reloaded.')) + ' '
            + (result.originalMuteOutput ? 'Kept Mute Guitar Output ON.' : (result.muteRestored ? 'Restored Mute Guitar Output to OFF.' : 'Mute Guitar Output may still be ON.')),
        }));
      } else if (result.state === NanoBackupRestore.STATES.DONE || result.state === NanoBackupRestore.STATES.PARTIAL || result.state === NanoBackupRestore.STATES.CANCELLED || result.state === NanoBackupRestore.STATES.FAILED) {
        if (result.switchedAny || result.muteWasForcedOn) {
          const origPart = result.originRestored ? ('Returned to Preset ' + result.originPreset) : ('Could not return to Preset ' + result.originPreset);
          const mutePart = result.originalMuteOutput ? 'kept Mute Guitar Output ON.' : (result.muteRestored ? 'restored Mute Guitar Output to OFF.' : 'Mute Guitar Output may still be ON.');
          nodes.push(el('p', { class: result.originRestored && result.muteRestored ? 'note' : 'warn', text: origPart + ' and ' + mutePart }));
        }
      }
      if (Array.isArray(result.errors) && result.errors.length && !result.error) {
        nodes.push(el('ul', { class: 'preset-io-list err' },
          ...result.errors.slice(0, 10).map((e) => el('li', { text: (e.preset ? 'Preset ' + e.preset + ': ' : '') + e.message }))));
      }
      await modal({
        title: titleMap[result.state] || 'Backup Result',
        wide: true,
        content: el('div', { dataset: { fk: 'backup-result-modal', state: result.state } }, ...nodes),
        buttons: [{ id: 'ok', label: 'Done', primary: true }],
      });
    }
    return result;
  }

  window.__backup = {
    start: doBackupPedal,
    checkPreflight: () => NanoBackupRestore.checkPreflight(buildBackupPreflightEnv()),
    readFreshMuteOutput,
    setAndConfirmMuteOutput,
    refreshRecoveryBanner: refreshBackupRecoveryBanner,
    setTiming: (t) => { backupTiming = t && typeof t === 'object' ? { ...t } : {}; },
    setStorage: (s) => { backupStorageOverride = s || null; },
    getStorage: getBackupStorage,
  };

  // ------------------------------------------------------------------ Phase D: Full & Selected-Preset Restore
  let restoreStorageOverride = null;
  let restoreTiming = {};

  function getRestoreStorage() {
    if (restoreStorageOverride) return restoreStorageOverride;
    if (window.nanoLibrary && typeof window.nanoLibrary.backupGet === 'function') {
      return {
        backupList: () => window.nanoLibrary.backupList(),
        backupGet: (arg) => window.nanoLibrary.backupGet(arg),
        journalGet: (arg) => window.nanoLibrary.restoreJournalGet(arg),
        journalWrite: (arg) => window.nanoLibrary.restoreJournalWrite(arg),
        journalClear: (arg) => window.nanoLibrary.restoreJournalClear(arg),
        journalVerify: (arg) => window.nanoLibrary.restoreJournalVerify(arg),
        irFindLocal: (arg) => window.nanoLibrary.irFindLocal(arg),
        irReadVerified: (arg) => window.nanoLibrary.irReadVerified(arg),
        exportRestoreReport: (arg) => window.nanoLibrary.exportRestoreReport(arg),
      };
    }
    return null;
  }

  function renderRestoreRecoveryBanner() {
    const notice = $('restoreRecoveryNotice');
    if (!notice) return;
    const j = ui.activeRestoreJournal;
    const jErr = ui.restoreJournalError || '';
    if (!j && !jErr) {
      notice.hidden = true;
      return;
    }
    const textEl = notice.querySelector('.txt');
    const resumeBtn = $('restoreRecoveryResume');
    const stopBtn = $('restoreRecoveryStop');
    const doneCount = j ? Object.keys(j.completedSlots || {}).length : 0;
    const totalCount = j && Array.isArray(j.targetSlots) ? j.targetSlots.length : 0;
    const remCount = j && Array.isArray(j.pendingSlots) ? j.pendingSlots.length : 0;
    const pausedSlot = j && (j.currentSlot || (Array.isArray(j.pendingSlots) && j.pendingSlots[0]) || null);

    if (textEl) {
      if (!j && jErr) {
        textEl.textContent = jErr + ' Mute Guitar Output may still be ON. Check Settings → Device before playing.';
      } else {
        const base = remCount > 0
          ? ('Restore paused'
            + (pausedSlot ? ' at Preset ' + pausedSlot : '')
            + ' (' + doneCount + ' of ' + totalCount + ' done). Mute Guitar Output may still be ON. Reconnect and choose Resume Remaining or Restore Mute & Stop.')
          : ('Restore finished (' + doneCount + ' of ' + totalCount + '), but Mute Guitar Output may still be ON. Check/restore Mute before playing.');
        textEl.textContent = jErr ? (base + ' (' + jErr + ')') : base;
      }
    }
    if (resumeBtn) {
      const canResume = Boolean(
        j
        && !ui.restoreJournalStale
        && remCount > 0
        && state.connected
        && !ui.restoreBusy
        && !ui.restoreRecoveryBusy
        && !ui.backupBusy
        && NanoLive.positionsKnown()
        && !ui.presetUnknown
      );
      resumeBtn.hidden = !j || remCount <= 0;
      resumeBtn.disabled = !canResume;
      resumeBtn.textContent = ui.restoreJournalStale
        ? 'Refresh Required to Resume'
        : state.connected
          ? ('Resume Remaining (' + remCount + ')')
          : ('Reconnect to Resume (' + remCount + ')');
    }
    if (stopBtn) {
      const hasKnownOriginalMute = Boolean(j && typeof j.originalMuteOutput === 'boolean');
      const canStop = Boolean(state.connected && dev.settings && !ui.restoreBusy && !ui.restoreRecoveryBusy && !ui.backupBusy && hasKnownOriginalMute);
      stopBtn.hidden = false;
      stopBtn.disabled = !canStop;
      stopBtn.textContent = !hasKnownOriginalMute
        ? 'Check Mute in Settings'
        : state.connected ? 'Restore Mute & Stop' : 'Reconnect to Restore Mute';
      stopBtn.title = !hasKnownOriginalMute
        ? 'Original Mute Guitar Output state was not recorded; check Settings → Device manually (no automatic mute write will be sent).'
        : 'Confirm restoring Mute Guitar Output and stop the paused restore.';
    }
    const dismissBtn = $('restoreRecoveryDismiss');
    if (dismissBtn) dismissBtn.disabled = Boolean(ui.restoreBusy || ui.restoreRecoveryBusy || ui.backupBusy);
    notice.hidden = false;
  }

  async function refreshRestoreRecoveryBanner({ preserveOnError = false } = {}) {
    const storage = getRestoreStorage();
    if (!storage || typeof storage.journalGet !== 'function') {
      renderRestoreRecoveryBanner();
      return null;
    }
    try {
      const res = await storage.journalGet({});
      // R4 P1 + R5 P1: NEVER drop the recovery banner when journalGet returns ok:false or journalInvalid:true,
      // AND mark the retained snapshot stale so Resume is disabled until a fresh journalGet succeeds!
      if (!res || !res.ok || res.journalInvalid) {
        ui.restoreJournalStale = true;
        ui.restoreJournalError = (res && res.error)
          || ui.restoreJournalError
          || 'Could not read or validate restore-journal.json on disk.';
      } else if (res.journal) {
        ui.activeRestoreJournal = res.journal;
        ui.restoreJournalStale = false;
        if (!preserveOnError) ui.restoreJournalError = '';
      } else if (!preserveOnError) {
        ui.activeRestoreJournal = null;
        ui.restoreJournalStale = false;
        ui.restoreJournalError = '';
      } else {
        ui.restoreJournalStale = true;
      }
    } catch (err) {
      ui.restoreJournalStale = true;
      ui.restoreJournalError = (err && err.message) || ui.restoreJournalError || 'Could not read restore-journal.json on disk.';
    }
    renderRestoreRecoveryBanner();
    return ui.activeRestoreJournal;
  }

  if ($('restoreRecoveryResume')) {
    $('restoreRecoveryResume').addEventListener('click', () => {
      const j = ui.activeRestoreJournal;
      if (!j || ui.restoreJournalStale || !state.connected || ui.restoreBusy || ui.restoreRecoveryBusy || ui.backupBusy) return;
      void doResumeRestore(j);
    });
  }

  if ($('restoreRecoveryStop')) {
    $('restoreRecoveryStop').addEventListener('click', async () => {
      const j = ui.activeRestoreJournal;
      if (!j || typeof j.originalMuteOutput !== 'boolean' || !state.connected || !dev.settings || ui.restoreBusy || ui.restoreRecoveryBusy || ui.backupBusy) return;
      const storage = getRestoreStorage();
      if (!storage || typeof storage.journalVerify !== 'function') {
        toast('Cannot verify restore journal identity before restoring Mute.');
        return;
      }
      // P0 (1): Claim exclusive recovery lock AND pin connection generation synchronously BEFORE first await!
      const pinnedLink = ui.links;
      ui.restoreRecoveryBusy = true;
      renderRestoreRecoveryBanner();
      renderBackupRecoveryBanner();
      const btn = $('restoreRecoveryStop');
      btn.disabled = true;
      btn.textContent = 'Verifying…';
      try {
        // P0 (4): Validate active journal identity (backupId + runToken) AND known boolean originalMuteOutput
        // inside .index.lock BEFORE EVERY Mute OFF attempt AND retry!
        const ver0 = await storage.journalVerify({ backupId: j.backupId, runToken: j.runToken });
        if (!state.connected || ui.links !== pinnedLink) {
          toast('Pedal disconnected or reconnected before restoring Mute; no Mute write was sent.');
          await refreshRestoreRecoveryBanner();
          return;
        }
        if (!ver0 || !ver0.ok || !ver0.journal || typeof ver0.journal.originalMuteOutput !== 'boolean') {
          toast((ver0 && ver0.error) || 'Restore journal changed on disk; no Mute write was sent.');
          await refreshRestoreRecoveryBanner();
          return;
        }
        btn.textContent = 'Restoring Mute…';
        const wantMute = ver0.journal.originalMuteOutput === true;
        const res = await setAndConfirmMuteOutput(wantMute, {
          fromRestore: true,
          link: pinnedLink,
          timeoutMs: restoreTiming.muteTimeoutMs !== undefined ? restoreTiming.muteTimeoutMs : 3000,
          retries: 1,
          guard: async () => {
            if (!state.connected || ui.links !== pinnedLink || ui.restoreBusy || ui.backupBusy) {
              return 'Pedal disconnected, reconnected, or busy before restoring Mute.';
            }
            const ver = await storage.journalVerify({ backupId: j.backupId, runToken: j.runToken });
            if (!state.connected || ui.links !== pinnedLink) {
              return 'Pedal disconnected or reconnected while verifying restore journal.';
            }
            if (!ver || !ver.ok || !ver.journal || typeof ver.journal.originalMuteOutput !== 'boolean') {
              return (ver && ver.error) || 'Restore journal changed on disk before Mute retry; aborted.';
            }
            if ((ver.journal.originalMuteOutput === true) !== wantMute) {
              return 'Restore journal Mute target changed on disk; aborted.';
            }
            return '';
          },
        });
        if (!res.ok || !res.confirmed) {
          toast((res && res.aborted && res.error) || ('Could not confirm Mute Guitar Output ' + (wantMute ? 'ON' : 'OFF') + ' from the pedal. Check Settings → Device.'));
          await refreshRestoreRecoveryBanner();
          return;
        }
        if (storage.journalClear) {
          const clr = await storage.journalClear({ backupId: j.backupId, runToken: j.runToken }).catch((err) => ({ ok: false, error: (err && err.message) || String(err) }));
          // P1 (4) + R4 P1: Surface ALL journal clear errors honestly and keep banner visible even if journalGet fails/invalid!
          if (!clr || !clr.ok) {
            const errText = (clr && clr.error) || 'Could not clear the restore journal on disk; keeping recovery notice visible.';
            ui.activeRestoreJournal = ui.activeRestoreJournal || j;
            ui.restoreJournalError = errText;
            toast(errText);
            await refreshRestoreRecoveryBanner({ preserveOnError: true });
            return;
          }
        }
        ui.activeRestoreJournal = null;
        ui.restoreJournalError = '';
        toast('Mute Guitar Output restored to ' + (wantMute ? 'ON' : 'OFF') + ' and restore stopped.');
      } catch (err) {
        toast('Could not restore Mute Guitar Output: ' + (err && err.message ? err.message : err));
      } finally {
        ui.restoreRecoveryBusy = false;
        renderRestoreRecoveryBanner();
        renderBackupRecoveryBanner();
      }
    });
  }

  if ($('restoreRecoveryDismiss')) {
    $('restoreRecoveryDismiss').addEventListener('click', async () => {
      if (ui.restoreBusy || ui.restoreRecoveryBusy || ui.backupBusy) return;
      const j = ui.activeRestoreJournal;
      const storage = getRestoreStorage();
      ui.restoreRecoveryBusy = true;
      renderRestoreRecoveryBanner();
      renderBackupRecoveryBanner();
      try {
        if (j && storage && storage.journalClear) {
          const clr = await storage.journalClear({ backupId: j.backupId, runToken: j.runToken }).catch((err) => ({ ok: false, error: (err && err.message) || String(err) }));
          // P1 (4) + R4 P1: Surface ALL journal clear errors honestly and keep banner visible even if journalGet fails/invalid!
          if (!clr || !clr.ok) {
            const errText = (clr && clr.error) || 'Could not clear the restore journal on disk; keeping recovery notice visible.';
            ui.activeRestoreJournal = ui.activeRestoreJournal || j;
            ui.restoreJournalError = errText;
            toast(errText);
            await refreshRestoreRecoveryBanner({ preserveOnError: true });
            return;
          }
        }
        ui.activeRestoreJournal = null;
        ui.restoreJournalError = '';
      } finally {
        ui.restoreRecoveryBusy = false;
        renderRestoreRecoveryBanner();
        renderBackupRecoveryBanner();
      }
    });
  }

  function restoreBusyReason({ ignoreRecoveryBusy = false } = {}) {
    if (ui.restoreBusy) return 'A pedal restore is already in progress.';
    if (!ignoreRecoveryBusy && ui.restoreRecoveryBusy) return 'A restore recovery action is already in progress.';
    if (ui.backupBusy) return 'A pedal backup is already in progress.';
    if (ui.presetIOBusy || state.fileBusy) return 'A preset export or import is already in progress.';
    if (saveRunning || state.saveBusy || ui.presetReorderBusy || ui.scanning || ui.uploading || NanoTransfer.busy || ui.cabIRLoadActive) {
      return 'Wait for the current pedal operation to finish before restoring.';
    }
    if (auditioning() || irAuditioning()) {
      return 'Stop the active preview / audition before restoring.';
    }
    return '';
  }

  function buildRestorePreflightEnv(opts = {}) {
    return {
      isConnected: () => Boolean(state.connected),
      isBusy: () => Boolean(restoreBusyReason(opts)),
      busyReason: () => restoreBusyReason(opts),
      isListReady: () => Boolean(state.protocol.metadataLoaded && NanoLive.positionsKnown() && !ui.presetUnknown && NanoLive.presetToken() !== null),
      listUnknownReason: () => pedalUnread() || 'The preset list and positions are not known yet. Wait a moment or click Refresh.',
      isDirty: () => Boolean(isDirtyNow()),
      getSelectedPreset: () => Number(state.selectedPreset),
    };
  }

  function buildFullPedalSnapshotForRestore() {
    const base = buildPedalSnapshot();
    const slots = state.presetSlots || {};
    const fsNum = (v) => (Number.isInteger(v) && v >= 0 && v < 64 ? v + 1 : null);
    return {
      ...base,
      emptyPresets: new Set(state.emptyPresets),
      presetNames: new Map(state.presetNames),
      footswitches: ui.slotsLost
        ? { IA: null, IB: null, IIA: null, IIB: null }
        : { IA: fsNum(slots.a1), IB: fsNum(slots.b1), IIA: fsNum(slots.a2), IIB: fsNum(slots.b2) },
    };
  }

  async function pickBackupForRestoreModal(storage) {
    const listed = await storage.backupList();
    if (!listed || !listed.ok) {
      await modal({ title: 'Restore from Backup', body: (listed && listed.error) || 'Could not list backups.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return null;
    }
    const backups = listed.backups || [];
    if (!backups.length) {
      await modal({
        title: 'Restore from Backup',
        body: 'No pedal backups are stored in Nano Cortex Library/backups/ yet. Use File → Back Up Pedal… or import a .nano-backup.json file in the Library tab first.',
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return null;
    }

    let pickedId = null;
    const verifiedFirst = backups.find((b) => !b.manifestInvalid && b.manifest && b.manifest.state !== 'in_progress' && b.manifest.backupSha256 && b.hasBackupFile);
    if (verifiedFirst) pickedId = verifiedFirst.backupId;

    const listEl = el('div', { class: 'restore-backup-picker', dataset: { fk: 'restore-backup-picker' } });
    const renderRows = () => {
      listEl.replaceChildren(...backups.map((bk) => {
        const m = bk.manifest;
        const verified = Boolean(!bk.manifestInvalid && m && m.state !== 'in_progress' && m.backupSha256 && bk.hasBackupFile);
        const counts = m && m.counts ? m.counts : null;
        const label = counts ? ((counts.ok + counts.partial) + ' used · ' + counts.empty + ' empty') : (bk.hasBackupFile ? 'Unverified' : 'No backup file');
        const badgeText = bk.manifestInvalid ? 'Invalid manifest'
          : !verified ? 'Unverified / In Progress'
            : (m.state === 'complete' ? 'Complete' : m.state);
        return el('button', {
          type: 'button',
          class: 'restore-backup-choice' + (pickedId === bk.backupId ? ' selected' : ''),
          disabled: !verified,
          dataset: { fk: 'restore-pick-backup', backupId: bk.backupId },
          onclick: () => { pickedId = bk.backupId; renderRows(); },
        },
        el('div', {},
          el('strong', { text: bk.backupId }),
          el('div', { class: 'note', text: label + (m && m.firmware ? ' · FW ' + m.firmware : '') })),
        el('span', { class: 'lib-badge ' + (verified && m.state === 'complete' ? 'ok' : 'warn'), text: badgeText }));
      }));
    };
    renderRows();

    const choice = await modal({
      title: 'Choose a Backup to Restore',
      wide: true,
      content: el('div', {},
        el('p', { text: 'Select a verified backup from Nano Cortex Library/backups/ to preview changes before writing anything to the pedal.' }),
        listEl),
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'ok', label: 'Review Restore…', primary: true },
      ],
    });
    return choice === 'ok' && pickedId ? pickedId : null;
  }

  async function lookupLocalIrsForBackup(backup, storage) {
    const map = new Map();
    if (!storage || typeof storage.irFindLocal !== 'function') return map;
    const seen = new Set();
    for (const entry of (backup && backup.presets) || []) {
      const cab = entry && entry.preset && entry.preset.cab;
      if (!cab || !cab.on || !cab.name) continue;
      const key = NanoBackupRestore.cabKeyFor(cab);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const md5 = cab.wav && typeof cab.wav.md5 === 'string' ? cab.wav.md5 : null;
      try {
        const res = await storage.irFindLocal({ md5, name: cab.name });
        if (res && res.ok && res.found) {
          map.set(key, res);
          if (res.md5) map.set('md5:' + res.md5, res);
        }
      } catch { /* ignore */ }
    }
    return map;
  }

  // Minimal renderer-side RIFF/WAVE chunk verification (mirrors src/cloud-ir.js checkWav; disk MD5 + checkWav also run under .index.lock).
  function validateWavBytesClient(wav) {
    if (!(wav instanceof Uint8Array) || wav.length < 44 || wav.length > 1024 * 1024) {
      return { ok: false, error: 'Local IR WAV is empty or exceeds the 1 MB pedal transfer limit.' };
    }
    const ascii = (off, len) => String.fromCharCode(...wav.slice(off, off + len));
    if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') {
      return { ok: false, error: 'Local IR file is not a valid RIFF/WAVE file.' };
    }
    const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    let hasFmt = false, dataBytes = 0;
    for (let off = 12; off + 8 <= wav.length;) {
      const id = ascii(off, 4);
      const size = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (body + size > wav.length) return { ok: false, error: 'Local IR WAV chunk “' + id.trim() + '” is truncated.' };
      if (id === 'fmt ') {
        if (size < 16) return { ok: false, error: 'Local IR WAV format chunk is too short.' };
        let fmt = dv.getUint16(body, true);
        const channels = dv.getUint16(body + 2, true);
        const sampleRate = dv.getUint32(body + 4, true);
        const bits = dv.getUint16(body + 14, true);
        if (fmt === 0xFFFE && size >= 40) fmt = dv.getUint16(body + 24, true);
        const pcm = fmt === 1, flt = fmt === 3;
        if (!pcm && !flt) return { ok: false, error: 'Local IR WAV is not PCM or floating-point audio.' };
        if (pcm ? ![16, 24, 32].includes(bits) : ![32, 64].includes(bits)) return { ok: false, error: 'Local IR WAV bit depth is unsupported.' };
        if (channels < 1 || channels > 2) return { ok: false, error: 'Local IR WAV must be mono or stereo.' };
        if (sampleRate < 8000 || sampleRate > 192000) return { ok: false, error: 'Local IR WAV sample rate is outside 8–192 kHz.' };
        hasFmt = true;
      } else if (id === 'data') {
        dataBytes = size;
      }
      off = body + size + (size & 1);
    }
    if (!hasFmt || !dataBytes) return { ok: false, error: 'Local IR WAV is missing a valid fmt or data chunk.' };
    return { ok: true };
  }

  async function uploadVerifiedLocalIrToPedal(cabItem, storage) {
    if (!cabItem || !cabItem.localIr || !cabItem.localIr.md5 || !storage || typeof storage.irReadVerified !== 'function') {
      toast('No verified local IR WAV is available for “' + (cabItem ? cabItem.name : '') + '”.');
      return false;
    }
    // P1 (5): Require full pedal pre-flight validation BEFORE reading/confirming/uploading any local IR WAV!
    const pfPre = NanoBackupRestore.checkRestorePreflight(buildRestorePreflightEnv());
    if (!pfPre.ok) {
      await modal({ title: 'Cannot Send Local IR WAV', content: el('div', { dataset: { fk: 'restore-blocked-modal', code: pfPre.code } }, el('p', { text: pfPre.message })), buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return false;
    }
    if (ui.uploading || NanoTransfer.busy || auditioning() || irAuditioning()) {
      await modal({ title: 'Cannot Send Local IR WAV', body: 'Wait for the current transfer or stop the active preview before sending a local IR WAV.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return false;
    }

    // Verify WAV chunk structure + matching MD5 + <= 1 MB under .index.lock BEFORE asking to send!
    const rd = await storage.irReadVerified({ md5: cabItem.localIr.md5, name: cabItem.name });
    if (!rd || !rd.ok || !rd.wavBase64) {
      await modal({ title: 'Local IR WAV Refused', body: (rd && rd.error) || 'Local IR WAV failed chunk/MD5 verification.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return false;
    }
    const wav = Uint8Array.from(atob(rd.wavBase64), (c) => c.charCodeAt(0));
    const wavCheck = validateWavBytesClient(wav);
    if (!wavCheck.ok) {
      await modal({ title: 'Local IR WAV Refused', body: wavCheck.error, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return false;
    }

    const info = cabItem.localIr;
    const confirm = await modal({
      title: 'Send Local IR WAV to Pedal?',
      body: 'Send verified local IR WAV “' + (rd.filename || info.filename) + '” (' + (wav.length / 1024).toFixed(1) + ' KB, MD5 ' + rd.md5.slice(0, 12)
        + '…) to your Nano Cortex IR library? This adds it to “IRs on pedal” so the restore can use it.',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'send', label: 'Send IR WAV', primary: true }],
    });
    if (confirm !== 'send') return false;

    // Re-check pedal pre-flight AFTER user confirmation!
    const pfPost = NanoBackupRestore.checkRestorePreflight(buildRestorePreflightEnv());
    if (!pfPost.ok || ui.uploading || NanoTransfer.busy || auditioning() || irAuditioning()) {
      await modal({ title: 'Cannot Send Local IR WAV', body: (!pfPost.ok && pfPost.message) || 'Pedal state changed while dialog was open; nothing was sent.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return false;
    }

    ui.uploading = true;
    ui.lastAction = 'Sending local IR ' + cabItem.name + '…';
    renderStatus();
    let reply;
    try {
      reply = await NanoTransfer.downloadImpulseResponse({
        wav,
        meta: { name: cabItem.name, filename: rd.filename || (cabItem.name + '.wav'), productId: 'local-' + rd.md5 },
      }, (i, n) => {
        ui.lastAction = 'Sending local IR ' + cabItem.name + ': ' + i + ' / ' + n;
        renderStatus();
      });
    } finally {
      ui.uploading = false;
      ui.lastAction = '';
      render();
    }
    if (!reply || !reply.ok) {
      toast('The pedal refused local IR “' + cabItem.name + '”.');
      return false;
    }
    state.library.loaded = false;
    await ensureLibrary();
    toast('Loaded local IR “' + cabItem.name + '” into the pedal’s IR library.');
    return true;
  }

  function openRestoreProgressModal(onCancel) {
    const statusText = el('p', { class: 'backup-prog-text', dataset: { fk: 'restore-progress-text' }, text: 'Preparing restore…' });
    const mutePill = el('p', { class: 'backup-mute-pill', dataset: { fk: 'restore-mute-pill' }, text: 'Mute Guitar Output: reading…' });
    const barFill = el('span', { dataset: { fk: 'restore-progress-bar' } });
    const countText = el('span', { class: 'upd-pct', dataset: { fk: 'restore-progress-count' }, text: '0 / 0' });
    const cancelBtn = el('button', {
      class: 'btn',
      dataset: { fk: 'restore-cancel-btn' },
      onclick: () => {
        cancelBtn.disabled = true;
        cancelBtn.textContent = 'Pausing after current preset…';
        onCancel();
      },
    }, 'Cancel Restore');
    const bg = el('div', { class: 'modal-bg backup-progress-bg' },
      el('div', { class: 'modal wide backup-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Restoring Nano Cortex', dataset: { fk: 'restore-progress-modal' } },
        el('h2', { text: 'Restoring Nano Cortex from Backup' }),
        mutePill,
        statusText,
        el('div', { class: 'upd-progress' }, el('div', { class: 'upd-bar' }, barFill), countText),
        el('div', { class: 'row' }, cancelBtn)));
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return; }
      e.stopPropagation();
    };
    document.addEventListener('keydown', onKey, true);
    document.body.append(bg);
    cancelBtn.focus();
    return {
      update({ done = 0, total = 0, message = '', muteText = '' } = {}) {
        if (message) statusText.textContent = message;
        if (muteText) mutePill.textContent = muteText;
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
        barFill.style.width = pct + '%';
        countText.textContent = total > 0 ? (done + ' / ' + total + ' (' + pct + '%)') : 'Reading…';
      },
      close() {
        document.removeEventListener('keydown', onKey, true);
        bg.remove();
      },
    };
  }

  async function openRestoreReportModal(result, storage) {
    const titleMap = {
      DONE: 'Restore Complete',
      PARTIAL: 'Restore Finished with Notes',
      PAUSED_DISCONNECTED: 'Restore Paused (Disconnected)',
      PAUSED_CANCELLED: 'Restore Paused',
      FAILED: 'Restore Failed',
    };
    const c = result.counts || {};
    const reportText = NanoBackupRestore.formatRestoreReportText(result);
    const pills = el('div', { class: 'restore-report-pills' },
      el('span', { class: 'lib-badge ok', text: 'Verified: ' + (c.verified || 0) }),
      c.verified_with_warnings ? el('span', { class: 'lib-badge warn', text: 'Verified w/ warnings: ' + c.verified_with_warnings }) : null,
      c.skipped ? el('span', { class: 'lib-badge subtle', text: 'Skipped: ' + c.skipped }) : null,
      c.skipped_already_empty ? el('span', { class: 'lib-badge subtle', text: 'Already empty: ' + c.skipped_already_empty }) : null,
      c.mismatch ? el('span', { class: 'lib-badge warn', text: 'Mismatches: ' + c.mismatch }) : null,
      c.failed ? el('span', { class: 'lib-badge warn', text: 'Failed: ' + c.failed }) : null);

    const notable = (result.slotOutcomes || []).filter((s) => s.status !== 'verified' && s.status !== 'skipped_already_empty');
    const detailNodes = notable.map((s) => el('div', { class: 'restore-report-row ' + s.status, dataset: { fk: 'restore-report-slot-' + s.number, status: s.status } },
      el('div', { class: 'head' },
        el('span', { text: 'Preset #' + s.number + (s.name ? ' · “' + s.name + '”' : '') }),
        el('span', { class: 'lib-badge ' + (s.status === 'mismatch' || s.status === 'failed' ? 'warn' : 'subtle'), text: s.status })),
      s.error ? el('p', { class: 'warn', text: s.error }) : null,
      s.warnings && s.warnings.length ? el('ul', {}, ...s.warnings.map((w) => el('li', { text: w }))) : null,
      s.diffs && s.diffs.length ? el('ul', {}, ...s.diffs.map((d) => el('li', { text: d }))) : null));

    const exportBtn = el('button', {
      type: 'button',
      class: 'btn small',
      dataset: { fk: 'restore-export-report-btn' },
      onclick: async () => {
        if (!storage || !storage.exportRestoreReport) { toast('Report export requires the desktop app.'); return; }
        const r = await storage.exportRestoreReport({ backupId: result.backupId, text: reportText });
        if (!r || r.canceled) return;
        if (!r.ok) toast(r.error || 'Could not export report.');
        else toast('Exported restore report to ' + r.name + '.');
      },
    }, 'Export Report (.txt)…');

    const body = el('div', { class: 'restore-report', dataset: { fk: 'restore-report-modal', state: result.state } },
      result.error ? el('p', { class: 'warn', text: result.error }) : null,
      pills,
      result.originWarning ? el('p', { class: 'warn', text: result.originWarning }) : null,
      result.muteRestoreWarning ? el('p', { class: 'warn', text: result.muteRestoreWarning }) : null,
      result.pauseReason ? el('p', { class: 'warn', text: result.pauseReason }) : null,
      Array.isArray(result.pendingSlots) && result.pendingSlots.length
        ? el('p', { class: 'note', text: result.pendingSlots.length + ' preset' + (result.pendingSlots.length === 1 ? '' : 's') + ' remaining in restore-journal.json. Use the recovery banner to Resume Remaining or Restore Mute & Stop.' })
        : null,
      detailNodes.length
        ? el('div', { class: 'restore-report-list' }, ...detailNodes)
        : el('p', { class: 'note', text: 'All processed presets verified cleanly with zero diffs.' }),
      el('div', { class: 'lib-insp-actions' }, exportBtn));

    await modal({
      title: titleMap[result.state] || 'Restore Report',
      wide: true,
      content: body,
      buttons: [{ id: 'ok', label: 'Done', primary: true }],
    });
  }

  // Dedicated type-3 save confirmation helper for Phase D restore (P1-7):
  // Handles BOTH type-4 SavePresetResponse AND type-112 RenamePresetResponse, treating an omitted field 3
  // on Preset 1 (index 0) as index 0 ONLY when no earlier save on index 0 is unanswered!
  // NEVER clears state.presetDirty or mutates cached presetNames on ambiguous/unconfirmed replies.
  async function savePresetForRestore(n, rawName, { link, timeoutMs = 10000, readFreshMetadataListOnly = null } = {}) {
    const here = () => Boolean(state.connected && ui.links === link);
    if (!here()) return { ok: false, error: 'Pedal disconnected before save.' };
    const cleanName = String(rawName || ('Preset ' + n)).trim();
    const padded = cleanName.length >= 4 ? cleanName : (cleanName + '    ').slice(0, 4);
    const enc = new TextEncoder();
    let trimmed = '';
    for (const ch of padded) {
      if (enc.encode(trimmed + ch).length > 64) break;
      trimmed += ch;
    }
    const nameBytes = enc.encode(trimmed);
    const packet = new Uint8Array(12 + nameBytes.length);
    let idx = 0;
    packet[idx++] = nameBytes.length + 10;
    packet[idx++] = 0xC0;
    packet[idx++] = 0x08;
    packet[idx++] = 0x01;
    packet[idx++] = 0x18;
    packet[idx++] = n - 1;
    packet[idx++] = 0x2A;
    packet[idx++] = nameBytes.length;
    packet.set(nameBytes, idx);
    idx += nameBytes.length;
    packet[idx++] = 0x03;
    packet[idx++] = 0x00;
    packet[idx++] = 0x00;
    packet[idx++] = 0x00;

    const wantIndex = n - 1;
    const earlierMissing = saves.missing.get(wantIndex) || 0;
    const earlierRenamesMissing = renames.missing.get(wantIndex) || 0;
    let ambiguousReply = false;
    const matchesSaveReply = (f, isRenameReply = false) => {
      if (!f) return false;
      const hasField3 = Boolean(f[3] && f[3][0]);
      if (!hasField3 && wantIndex !== 0) {
        ambiguousReply = true;
        return false;
      }
      if (earlierMissing > 0 || (isRenameReply && earlierRenamesMissing > 0)) {
        ambiguousReply = true;
        return false;
      }
      // Real pedal omits proto3 default field 3 = 0 for Preset 1!
      const replyIndex = hasField3 ? fieldValue(f, 3) : 0;
      return replyIndex === wantIndex;
    };

    const reply = await new Promise((resolve) => {
      let settled = false;
      const finish = (f) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (replyWaiters.get(4) === onReply4) replyWaiters.delete(4);
        if (replyWaiters.get(MSG.RenamePresetResponse) === onReply112) replyWaiters.delete(MSG.RenamePresetResponse);
        resolve(f);
      };
      const onReply4 = (f) => {
        if (!matchesSaveReply(f, false)) {
          if (ambiguousReply) finish(null);
          return;
        }
        // onC305 only decrements saves.missing when f[3] is present; balance omitted field 3 for Preset 1!
        if (!f[3]) saves.missing.set(wantIndex, Math.max(0, (saves.missing.get(wantIndex) || 0) - 1));
        finish(f);
      };
      const onReply112 = (f) => {
        if (!matchesSaveReply(f, true)) {
          if (ambiguousReply) finish(null);
          return;
        }
        // type-112 is mapped to renames in answersTo, so balance saves.missing for this type-3 save!
        saves.missing.set(wantIndex, Math.max(0, (saves.missing.get(wantIndex) || 0) - 1));
        finish(f);
      };
      let timer = setTimeout(() => finish(null), timeoutMs + EDITS_MS);
      goingOut.set(packet, () => {
        replyWaiters.set(4, onReply4);
        replyWaiters.set(MSG.RenamePresetResponse, onReply112);
        clearTimeout(timer);
        timer = setTimeout(() => finish(null), timeoutMs);
      });
      writeC304('Restore save preset ' + n, packet).then((sent) => {
        goingOut.delete(packet);
        if (!sent) finish(null);
      });
    });

    if (!here()) return { ok: false, error: 'Pedal disconnected while saving Preset ' + n + '.' };

    if (reply && fieldValue(reply, 4) !== 1) {
      return { ok: false, error: 'The pedal refused saving Preset ' + n + '.' };
    }

    // Ambiguous or unanswered save reply: NEVER clear dirty state! Require fresh metadata list confirmation!
    if (!reply) {
      if (typeof readFreshMetadataListOnly === 'function') {
        const freshList = await readFreshMetadataListOnly({ timeoutMs: Math.min(5000, timeoutMs) });
        if (freshList && freshList.ok && !freshList.emptySet.has(n) && String(freshList.presetNames.get(n) || '').trim() === trimmed && !isDirtyNow()) {
          if (ui.demo) demo.store(n);
          return { ok: true, name: trimmed, confirmedByList: true };
        }
      }
      return {
        ok: false,
        ambiguous: ambiguousReply,
        error: ambiguousReply
          ? ('Ambiguous save reply for Preset ' + n + ' could not be confirmed by a fresh metadata list; dirty state preserved.')
          : ('The pedal did not confirm saving Preset ' + n + '; dirty state preserved.'),
      };
    }

    // Unambiguous ack confirmed by pedal
    if (ui.demo) demo.store(n);
    state.presetDirty = false;
    // Wait for positionsKnown() and read fresh metadata list (do NOT trust optimistic local presetNames!)
    if (!NanoLive.positionsKnown()) {
      await waitUntil(() => !here() || NanoLive.positionsKnown(), Math.min(4000, timeoutMs));
    }
    return { ok: true, name: trimmed };
  }

  async function runRestoreEngine({ validatedBackup, options = {}, resumeJournal = null, storage, skipReportModal = false }) {
    let format;
    try { format = await ensurePresetFormat(); } catch (err) {
      await modal({ title: 'Cannot start restore', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return { ok: false, code: 'format_unavailable', error: err.message };
    }

    const link = ui.links;
    const here = () => Boolean(state.connected && ui.links === link);
    let cancelRequested = false;
    let unmuteAborted = false;
    let muteLost = false;
    let originVerifiedRawSeq = null;
    let progressModal = null;

    ui.restoreBusy = true;
    dev.restoreMuteConfirmedOn = false;
    ui.lastAction = 'Restoring pedal from backup…';
    activeRestoreUnmuteAbort = () => { unmuteAborted = true; cancelRequested = true; dev.restoreMuteConfirmedOn = false; };
    activeRestoreMuteLost = (rawVal) => {
      muteLost = true;
      dev.restoreMuteConfirmedOn = false;
      log('SAFETY: Live Mute Guitar Output dropped to ' + rawVal + ' during restore; aborting further writes/switches.');
    };
    render();
    if (dev.redraw) dev.redraw();

    const readFreshMetadataListOnly = async ({ timeoutMs = 10000 } = {}) => {
      if (!here()) return { ok: false, error: 'Pedal disconnected.' };
      state.protocol.metadataLoaded = false;
      state.protocol.feSyncComplete = false;
      state.stateMode = 'metadata';
      state.feBytes = [];
      const sent = await writeC304('FE metadata request (restore)', bytesFromHex('06 C0 08 03 01 00 00 00'));
      if (!sent || !here()) {
        state.stateMode = 'idle';
        return { ok: false, error: 'Could not request metadata list from the pedal.' };
      }
      const gotList = await waitUntil(
        () => !here() || (state.protocol.metadataLoaded && state.protocol.feSyncComplete && state.stateMode !== 'metadata' && NanoLive.positionsKnown()),
        timeoutMs
      );
      if (!gotList || !here() || !state.protocol.metadataLoaded) {
        state.stateMode = 'idle';
        return { ok: false, error: 'Timed out reading the 64-preset list from the pedal.' };
      }
      return { ok: true, emptySet: new Set(state.emptyPresets), presetNames: new Map(state.presetNames) };
    };

    const isLiveMuteOn = () => Boolean(!muteLost && dev.restoreMuteConfirmedOn && dev.reportedMuteOutputRaw === 1);

    const restoreUnsaved = unsavedLatch({ reports: false });
    const checkSwitchSafety = (extraGuard) => {
      if (!here()) return { ok: false, code: 'disconnected', error: 'Pedal disconnected.' };
      if (unmuteAborted) return { ok: false, code: 'unmute_aborted', error: 'Restore aborted due to Settings unmute attempt.' };
      if (cancelRequested) return { ok: false, code: 'cancelled', error: 'Restore cancelled before preset switch.' };
      if (!isLiveMuteOn()) return { ok: false, code: 'mute_lost', error: 'Mute Guitar Output ON is no longer confirmed; refusing preset switch.' };
      if (restoreUnsaved()) return { ok: false, code: 'dirty', error: 'Unsaved edits are present; refusing preset switch to avoid clearing edits.' };
      if (typeof extraGuard === 'function') {
        const why = extraGuard();
        if (why) return { ok: false, code: why, error: 'Preset switch blocked (' + why + ').' };
      }
      return { ok: true };
    };

    const restoreEnv = {
      ...buildRestorePreflightEnv(),
      isDirty: restoreUnsaved,
      isBusy: () => false,   // already claimed ui.restoreBusy above
      isStillConnected: () => here(),
      isPresetEmpty: (n) => presetEmpty(n),
      getPresetName: (n) => presetName(n),
      getPresetNames: () => new Map(state.presetNames),
      getListToken: () => NanoLive.placed,
      isListStillValid: (tok) => here() && NanoLive.positionsKnown() && NanoLive.placed === tok,
      getCaptureSlotName: (s) => String(state.captureNames.get(s) || '').trim(),
      getFootswitchPreset: (slotKey) => {
        const idx = state.presetSlots && state.presetSlots[slotKey];
        return Number.isInteger(idx) && idx >= 0 && idx < 64 ? idx + 1 : null;
      },
      fwAtLeast23: () => fwAtLeast23(),
      buildPedalSnapshot: () => buildFullPedalSnapshotForRestore(),
      stopAudition: () => stopAnyAudition('restoring a backup'),
      markMuteConfirmedOn: (on) => {
        if (on && dev.reportedMuteOutputRaw === 1) {
          muteLost = false;
          dev.restoreMuteConfirmedOn = true;
        } else {
          dev.restoreMuteConfirmedOn = false;
        }
      },
      isMuteConfirmedOn: () => isLiveMuteOn(),
      journal: {
        write: (arg) => storage.journalWrite(arg),
        clear: (arg) => storage.journalClear(arg),
      },
      readFreshMuteOutput: (opts) => readFreshMuteOutput(opts),
      setAndConfirmMuteOutput: (want, opts) => setAndConfirmMuteOutput(want, { ...(opts || {}), fromRestore: true }),
      async readFreshListAndLibrary({ timeoutMs = 10000 } = {}) {
        const listRes = await readFreshMetadataListOnly({ timeoutMs });
        if (!listRes.ok) return listRes;
        state.library.loaded = false;
        requestLibraryContent();
        const gotLib = await waitUntil(() => !here() || state.library.loaded, timeoutMs);
        if (!gotLib || !here() || !state.library.loaded) {
          return { ok: false, error: 'Timed out reading the pedal library.' };
        }
        return {
          ok: true,
          presetCount: 64,
          emptySet: listRes.emptySet,
          presetNames: listRes.presetNames,
        };
      },
      async loadAndSettlePreset(n, { timeoutMs = 5000, retries = 1, canSwitch = null } = {}) {
        for (let attempt = 0; attempt <= retries; attempt++) {
          // P0 (2): Guard EVERY attempt and retry on live confirmed Mute ON + !dirty + !cancelled!
          const sg = checkSwitchSafety(canSwitch);
          if (!sg.ok) return { ok: false, aborted: true, code: sg.code, error: sg.error };
          if (ui.demo && demo.hooks.failRestoreLoad && (demo.hooks.failRestoreLoad === n || (Array.isArray(demo.hooks.failRestoreLoad) && demo.hooks.failRestoreLoad.includes(n)))) {
            if (ui.demo && typeof demo.hooks.onFailRestoreLoadAttempt === 'function') {
              try { demo.hooks.onFailRestoreLoadAttempt(attempt, n); } catch { /* ignore */ }
            }
            continue;
          }
          const change = await changePreset(n, timeoutMs);
          if (!here()) return { ok: false, aborted: true, code: 'disconnected', error: 'Pedal disconnected.' };
          if (change.refused) return { ok: false, refused: true, dirty: change.dirty, error: change.refused };
          if (change.dirty) return { ok: false, dirty: true, error: change.unconfirmed ? 'The pedal did not confirm switching to preset ' + n + '.' : 'The pedal reported unsaved edits while switching to preset ' + n + '.' };
          if (ui.demo) {
            demo.load(n);
            NanoLive.presetKnown();
            await new Promise((r) => setTimeout(r, restoreTiming.demoStepDelayMs !== undefined ? restoreTiming.demoStepDelayMs : 25));
            if (!here()) return { ok: false, aborted: true, code: 'disconnected', error: 'Pedal disconnected.' };
            return { ok: Number(state.selectedPreset) === n };
          }
          if (change.ok && Number(state.selectedPreset) === n && NanoLive.presetSettled()) return { ok: true };
        }
        return { ok: false, error: 'Preset ' + n + ' did not respond in time.' };
      },
      // P0 (3) + R3 P0 (2): Fresh unanimous origin verification across ALL observed raw state replies
      // with monotonic eviction detection so >64 replies NEVER silently drop a conflict!
      async verifyFreshOriginState(originPreset, { timeoutMs = 5000 } = {}) {
        const sg = checkSwitchSafety();
        if (!sg.ok) return { ok: false, reason: sg.code };
        const freshList = await readFreshMetadataListOnly({ timeoutMs });
        if (!freshList.ok || !here()) return { ok: false, reason: 'list_unconfirmed' };
        if (freshList.emptySet.has(originPreset)) return { ok: false, empty: true, reason: 'origin_empty' };

        // Wait until any earlier in-flight state read settles before requesting a FRESH state read
        // so a prior stateReads++ advance can NEVER satisfy origin confirmation (pro/live-sync.js:366-371)!
        await waitUntil(() => !here() || state.stateMode === 'idle', Math.min(2000, timeoutMs));
        if (!here() || state.stateMode !== 'idle') return { ok: false, reason: 'state_busy' };

        const readStartedAt = Date.now();
        const beforeReads = NanoLive.stateReads;
        const beforeRawSeq = lastRawStateSeq;
        const okState = await NanoLive.readCurrentState(Math.min(4000, timeoutMs));
        if (!okState || !here() || NanoLive.stateReads <= beforeReads) {
          return { ok: false, reason: 'state_unconfirmed' };
        }
        // Check actual raw state reply history (with eviction detection!) whenever real pedal OR any raw state
        // replies were parsed during the wait window!
        const checkRawWindow = (requireAtLeastOne) => {
          if (evictedRawStateMaxSeq > beforeRawSeq) {
            return { ok: false, reason: 'origin_conflict_evicted' };
          }
          const expectedCount = lastRawStateSeq - beforeRawSeq;
          const observed = rawStateReplies.filter((r) => r.seq > beforeRawSeq);
          if (observed.length !== expectedCount) {
            return { ok: false, reason: 'origin_conflict_evicted' };
          }
          if (expectedCount === 0) {
            return requireAtLeastOne ? { ok: false, reason: 'origin_changed' } : { ok: true };
          }
          const unanimous = observed.every((r) => r.at >= readStartedAt && r.preset === originPreset);
          return { ok: unanimous, reason: unanimous ? '' : 'origin_conflict' };
        };
        if (ui.demo) {
          if (demo.hooks && demo.hooks.originVerifyPresetMismatch) {
            return { ok: false, reason: 'origin_changed' };
          }
          if (demo.hooks && typeof demo.hooks.onOriginVerifyRawInject === 'function') {
            try { demo.hooks.onOriginVerifyRawInject(originPreset); } catch { /* ignore */ }
          }
          const rawCheck = checkRawWindow(false);
          if (!rawCheck.ok) return rawCheck;
          if (demo.hooks && Array.isArray(demo.hooks.originRawReplies)) {
            const observed = demo.hooks.originRawReplies;
            if (!observed.length || !observed.every((p) => p === originPreset)) {
              return { ok: false, reason: 'origin_conflict' };
            }
          }
          const ok = Number(state.selectedPreset) === originPreset && !restoreUnsaved() && !state.emptyPresets.has(originPreset) && isLiveMuteOn() && !cancelRequested && !unmuteAborted;
          if (ok) originVerifiedRawSeq = lastRawStateSeq;
          return { ok, reason: ok ? '' : 'origin_changed' };
        }
        const rawCheck = checkRawWindow(true);
        const ok = Boolean(rawCheck.ok && Number(state.selectedPreset) === originPreset && NanoLive.presetSettled() && !restoreUnsaved() && !state.emptyPresets.has(originPreset) && isLiveMuteOn() && !cancelRequested && !unmuteAborted);
        if (ok) originVerifiedRawSeq = lastRawStateSeq;
        return { ok, reason: ok ? '' : (rawCheck.reason || 'origin_changed') };
      },
      checkOriginStillUnanimous(originPreset) {
        if (!here()) return 'Pedal disconnected before restoring Mute OFF.';
        if (cancelRequested || unmuteAborted) return 'Restore cancelled before restoring Mute OFF.';
        if (restoreUnsaved()) return 'Unsaved edits appeared before restoring Mute OFF.';
        if (Number(state.selectedPreset) !== originPreset || state.emptyPresets.has(originPreset)) {
          return 'Origin preset changed or became empty before restoring Mute OFF.';
        }
        if (!ui.demo && !NanoLive.presetSettled()) {
          return 'Pedal preset state is not settled before restoring Mute OFF.';
        }
        if (originVerifiedRawSeq !== null) {
          if (evictedRawStateMaxSeq > originVerifiedRawSeq) {
            return 'Raw preset state reply buffer overflowed (evicted replies) before restoring Mute OFF.';
          }
          const expectedCount = lastRawStateSeq - originVerifiedRawSeq;
          const subsequent = rawStateReplies.filter((r) => r.seq > originVerifiedRawSeq);
          if (subsequent.length !== expectedCount) {
            return 'Raw preset state reply buffer evicted replies before restoring Mute OFF.';
          }
          if (subsequent.some((r) => r.preset !== originPreset)) {
            return 'Conflicting raw preset state reply arrived before restoring Mute OFF.';
          }
        }
        if (ui.demo && demo.hooks && demo.hooks.originConflictBeforeUnmute) {
          return 'Conflicting raw preset state reply arrived before restoring Mute OFF.';
        }
        return '';
      },
      async confirmPresetSettled(n) {
        const vr = await restoreEnv.verifyFreshOriginState(n);
        return Boolean(vr && vr.ok);
      },
      async deleteAndVerifyEmptyPreset(n, { timeoutMs = 10000 } = {}) {
        const sg = checkSwitchSafety();
        if (!sg.ok) return { ok: false, verifiedEmpty: false, aborted: true, error: sg.error };
        const okDel = await deletePresetOnPedal(n);
        if (!here()) return { ok: false, verifiedEmpty: false, error: 'Pedal disconnected while deleting Preset ' + n + '.' };
        if (!okDel) return { ok: false, verifiedEmpty: false, error: 'The pedal did not confirm deleting Preset ' + n + '.' };
        if (ui.demo) demo.erase(n);
        // Re-read fresh metadata list and verify authoritative emptyPresetEntry!
        const freshList = await readFreshMetadataListOnly({ timeoutMs });
        if (!freshList.ok) return { ok: false, verifiedEmpty: false, error: freshList.error };
        const verifiedEmpty = freshList.emptySet.has(n);
        return {
          ok: verifiedEmpty,
          verifiedEmpty,
          error: verifiedEmpty ? null : ('Preset ' + n + ' was not reported empty in fresh metadata list after delete.'),
        };
      },
      async applyPresetPlan({ slotNum, plan, options: applyOpts }) {
        if (!here() || Number(state.selectedPreset) !== slotNum) {
          return { ok: false, aborted: here() ? 'preset-switched' : 'disconnected', message: 'Preset target changed before applying.' };
        }
        if (!isLiveMuteOn()) return { ok: false, aborted: 'mute-lost', message: 'Mute Guitar Output ON was lost before applying preset.' };
        if (cancelRequested || unmuteAborted) return { ok: false, aborted: 'cancelled', message: 'Restore cancelled before applying preset.' };
        const sound = currentSound();
        // P0 (2): Pass live extraLock directly into buildImportEnv (NO object spread!) so EVERY method's
        // internal env.isLocked() closure dynamically observes mid-step Mute loss or cancel!
        const restoreApplyEnv = buildImportEnv(link, sound, {
          extraLock: () => (!isLiveMuteOn() ? 'mute-lost' : (cancelRequested || unmuteAborted ? 'cancelled' : '')),
          skipReadBack: true,
        });
        return NanoPresetIO.applyImportPlan({ plan, options: applyOpts, env: restoreApplyEnv });
      },
      savePresetSlot: (n, name, opts) => savePresetForRestore(n, name, {
        link,
        timeoutMs: (opts && opts.timeoutMs) || 10000,
        readFreshMetadataListOnly,
      }),
      async reloadAndReadBackPreset(n, { timeoutMs = 5000, expectCabTone = false, expectOnFxSlots = [], readExpression = false, canSwitch = null } = {}) {
        // P0 (1) & P0 (2): Guard reload BEFORE AND AFTER awaiting metadata, immediately before selectPreset!
        const sg = checkSwitchSafety(canSwitch);
        if (!sg.ok) return { ok: false, aborted: true, code: sg.code, actual: null, error: sg.error };
        // P1 (7): Read fresh metadata list from pedal so preset name verification NEVER uses optimistic cached presetNames!
        const freshList = await readFreshMetadataListOnly({ timeoutMs });
        if (!freshList.ok || !here()) {
          return { ok: false, actual: null, error: (freshList && freshList.error) || ('Could not read fresh metadata list for Preset ' + n + '.') };
        }
        const freshName = freshList.emptySet.has(n) ? '' : String(freshList.presetNames.get(n) || '');

        // P0 (1): Re-check confirmed Mute ON + !dirty + !cancelled IMMEDIATELY before switching (after metadata await)!
        const sgBeforeSwitch = checkSwitchSafety(canSwitch);
        if (!sgBeforeSwitch.ok) {
          return { ok: false, aborted: true, code: sgBeforeSwitch.code, actual: null, error: sgBeforeSwitch.error };
        }

        const readStartedAt = Date.now();
        const beforeReads = NanoLive.stateReads;
        const beforeRawSeq = lastRawStateSeq;
        if (!ui.demo) cabTone.forget();

        const change = await changePreset(n, timeoutMs);
        if (!here()) return { ok: false, actual: null, error: 'Pedal disconnected.' };
        if (change.refused) return { ok: false, refused: true, dirty: change.dirty, actual: null, error: change.refused };
        if (change.dirty) return { ok: false, unconfirmed: true, dirty: true, actual: null, error: 'The pedal did not confirm a clean reload of Preset ' + n + '.' };
        if (ui.demo) {
          demo.load(n);
          NanoLive.presetKnown();
          if (readExpression) {
            state.exp.loaded = false;
            state.exp.freshAt = 0;
            requestExpAssignments();
            await waitUntil(() => !here() || (state.exp.freshAt >= readStartedAt && state.exp.loaded && state.exp.preset === n), 2000);
          }
          await new Promise((r) => setTimeout(r, restoreTiming.demoStepDelayMs !== undefined ? restoreTiming.demoStepDelayMs : 25));
          if (!here()) return { ok: false, actual: null, error: 'Pedal disconnected.' };
        } else {
          if (!change.ok || !here() || Number(state.selectedPreset) !== n || NanoLive.stateReads <= beforeReads) {
            return { ok: false, actual: null, error: 'Could not read back Preset ' + n + ' after saving.' };
          }
          if (expectCabTone && cabTone.freshAt < readStartedAt) {
            requestCabIRParamRefresh();
            await waitUntil(() => !here() || (cabTone.freshAt >= readStartedAt && cabTone.allKnown()), 2000);
          }
          if (expectOnFxSlots.length) {
            await waitUntil(() => !here() || expectOnFxSlots.every((s) => {
              const b = state.blocks[s];
              const fresh = freshWireParamsForBlock(b, readStartedAt);
              return fresh !== null && fresh.length >= (b.params ? b.params.length : 0);
            }), 3000);
          }
          if (readExpression) {
            state.exp.loaded = false;
            state.exp.freshAt = 0;
            requestExpAssignments();
            await waitUntil(() => !here() || (state.exp.freshAt >= readStartedAt && state.exp.loaded && state.exp.preset === n), 2500);
          }
        }
        if (!here()) return { ok: false, actual: null, error: 'Pedal disconnected.' };
        const actual = snapshotActualForReadBack({ readStartedAt, beforeRawSeq });
        actual.name = freshName;
        // Demo test hooks for deterministic mismatch / retry / cab-relink testing
        if (ui.demo && demo.hooks) {
          if (demo.hooks.restoreMismatchOnce && demo.hooks.restoreMismatchOnce.slot === n) {
            const h = demo.hooks.restoreMismatchOnce;
            demo.hooks.restoreMismatchOnce = null;
            if (h.field === 'amp.gain') actual.amp.gain = (actual.amp.gain + (h.delta || 10)) % 256;
          }
          if (demo.hooks.restoreMismatchAlways && demo.hooks.restoreMismatchAlways.slot === n) {
            const h = demo.hooks.restoreMismatchAlways;
            if (h.field === 'amp.gain') actual.amp.gain = (actual.amp.gain + (h.delta || 12)) % 256;
          }
        }
        return { ok: true, actual };
      },
      async assignFootswitchQuiet(slotKey, presetIndex) {
        const sg = checkSwitchSafety();
        if (!sg.ok) return { ok: false, aborted: true, code: sg.code, error: sg.error };
        const f = await writeAndAwait('Restore footswitch ' + slotKey, footswitchFrame(slotKey, presetIndex), MSG.SetPresetSlotsResponse, REORDER_TIMEOUTS.assign);
        if (!here() || !isLiveMuteOn() || cancelRequested || unmuteAborted) {
          return { ok: false, aborted: true, code: !here() ? 'disconnected' : !isLiveMuteOn() ? 'mute_lost' : 'cancelled', error: 'Footswitch restore aborted.' };
        }
        if (fieldValue(f, 4) !== 1) return { ok: false, error: 'Pedal did not confirm footswitch assignment.' };
        state.presetSlots = { ...state.presetSlots, [slotKey]: presetIndex };
        return { ok: true };
      },
      async restoreCaptureSlot(cs) {
        const sg = checkSwitchSafety();
        if (!sg.ok) return { ok: false, aborted: true, code: sg.code, error: sg.error };
        const all = [
          ...(state.library.factory || []).map((x) => ({ ...x, kind: 'factory' })),
          ...(state.library.user || []).map((x) => ({ ...x, kind: 'user' })),
        ];
        const hit = (cs.hash && all.find((x) => String(x.hash || '').toLowerCase() === cs.hash))
          || all.find((x) => sameName(x.name, cs.name));
        if (!hit) return { ok: false, error: 'Capture “' + cs.name + '” is not in the pedal library.' };
        const slot = await loadFromLibrary('capture', hit, cs.slot);
        if (!here() || !isLiveMuteOn() || cancelRequested || unmuteAborted) {
          return { ok: false, aborted: true, code: !here() ? 'disconnected' : !isLiveMuteOn() ? 'mute_lost' : 'cancelled', error: 'Capture slot restore aborted due to mute loss, cancel, or disconnect.' };
        }
        if (!slot) return { ok: false, error: 'Could not load capture “' + cs.name + '” into slot ' + cs.slot + '.' };
        if (ui.demo) state.captureNames.set(cs.slot, hit.name);
        const listAfterCap = await readFreshMetadataListOnly({ timeoutMs: 8000 });
        if (!listAfterCap || !listAfterCap.ok) {
          return { ok: false, error: (listAfterCap && listAfterCap.error) || ('Could not confirm capture slot ' + cs.slot + ' metadata after load.') };
        }
        const capMatches = sameName(state.captureNames.get(cs.slot), hit.name);
        return { ok: capMatches, error: capMatches ? null : ('Capture slot ' + cs.slot + ' did not confirm “' + hit.name + '”.') };
      },
      async restoreCabSlot(bs) {
        const sg = checkSwitchSafety();
        if (!sg.ok) return { ok: false, aborted: true, code: sg.code, error: sg.error };
        let verifiedListOk = false;
        const curName = String(state.irNames.get(bs.slot) || '').trim();
        if (!sameName(curName, bs.name)) {
          const all = [
            ...(state.library.irFactory || []).map((x) => ({ ...x, kind: 'irFactory' })),
            ...(state.library.irUser || []).map((x) => ({ ...x, kind: 'irUser' })),
          ];
          const hit = all.find((x) => sameName(x.name, bs.name));
          if (!hit) return { ok: false, error: 'Cab / IR “' + bs.name + '” is not in the pedal library.' };
          const slot = await loadFromLibrary('cab', hit, bs.slot);
          if (!here() || !isLiveMuteOn() || cancelRequested || unmuteAborted) {
            return { ok: false, aborted: true, code: !here() ? 'disconnected' : !isLiveMuteOn() ? 'mute_lost' : 'cancelled', error: 'Cab slot restore aborted due to mute loss, cancel, or disconnect.' };
          }
          if (!slot) return { ok: false, error: 'Could not load cab “' + bs.name + '” into slot ' + bs.slot + '.' };
          if (ui.demo) state.irNames.set(bs.slot, hit.name);
          const listAfterLoad = await readFreshMetadataListOnly({ timeoutMs: 8000 });
          if (!listAfterLoad || !listAfterLoad.ok) {
            return { ok: false, error: (listAfterLoad && listAfterLoad.error) || ('Could not confirm cab slot ' + bs.slot + ' metadata after load; skipped mic write.') };
          }
          verifiedListOk = true;
        }
        if (bs.source === 'factory' && bs.mic && Number.isInteger(bs.position)) {
          // R3 P1 (5): Require fresh metadata confirmation AND exact expected cab name in slot BEFORE any persistent mic write!
          if (!verifiedListOk) {
            const freshMeta = await readFreshMetadataListOnly({ timeoutMs: 8000 });
            if (!freshMeta || !freshMeta.ok) {
              return { ok: false, error: (freshMeta && freshMeta.error) || ('Could not confirm cab slot ' + bs.slot + ' metadata before persistent mic write.') };
            }
          }
          const confirmedCabName = String(state.irNames.get(bs.slot) || '').trim();
          if (!sameName(confirmedCabName, bs.name)) {
            return { ok: false, error: 'Cab slot ' + bs.slot + ' holds “' + (confirmedCabName || 'none') + '” instead of “' + bs.name + '”; aborted persistent mic write.' };
          }
          // P1 (5): Check live mute + return/confirmation on BOTH cab slot select AND mic/position write!
          const sgMic = checkSwitchSafety();
          if (!sgMic.ok) return { ok: false, aborted: true, code: sgMic.code, error: sgMic.error };
          const selOk = await runTrackedWrite(() => selectCabIRSlot(bs.slot));
          if (!here() || !isLiveMuteOn() || cancelRequested || unmuteAborted) {
            return { ok: false, aborted: true, code: !here() ? 'disconnected' : !isLiveMuteOn() ? 'mute_lost' : 'cancelled', error: 'Cab mic restore aborted due to mute loss, cancel, or disconnect.' };
          }
          if (!selOk) return { ok: false, error: 'Failed to select cab slot ' + bs.slot + ' before writing microphone settings.' };
          if (ui.demo) demo.pickIR(bs.slot);
          if (!here() || !isLiveMuteOn() || cancelRequested || unmuteAborted) {
            return { ok: false, aborted: true, code: !here() ? 'disconnected' : !isLiveMuteOn() ? 'mute_lost' : 'cancelled', error: 'Cab mic restore aborted before mic write.' };
          }
          const activeSlotName = String((activeIRSlot() && state.irNames.get(activeIRSlot())) || state.currentIR.shortName || '').trim();
          if (!sameName(activeSlotName, bs.name)) {
            return { ok: false, error: 'Active cab after slot select is “' + (activeSlotName || 'none') + '” instead of “' + bs.name + '”; aborted persistent mic write.' };
          }
          const micOk = await runTrackedWrite(() => setCabIRMicPosition(bs.mic, bs.position));
          if (!here() || !isLiveMuteOn() || cancelRequested || unmuteAborted) {
            return { ok: false, aborted: true, code: !here() ? 'disconnected' : !isLiveMuteOn() ? 'mute_lost' : 'cancelled', error: 'Cab mic restore aborted due to mute loss, cancel, or disconnect.' };
          }
          if (!micOk) return { ok: false, error: 'Failed to write mic “' + bs.mic + '” position ' + bs.position + ' to cab slot ' + bs.slot + '.' };
        }
        const cabMatches = sameName(state.irNames.get(bs.slot), bs.name);
        return { ok: cabMatches, error: cabMatches ? null : ('Cab slot ' + bs.slot + ' did not confirm “' + bs.name + '”.') };
      },
    };

    let result;
    try {
      progressModal = openRestoreProgressModal(() => { cancelRequested = true; });
      result = await NanoBackupRestore.runRestore({
        validatedBackup,
        env: restoreEnv,
        presetIO: NanoPresetIO,
        effects: format.effects,
        options,
        resumeJournal,
        timing: restoreTiming,
        isCancelRequested: () => cancelRequested,
        isUnmuteAborted: () => unmuteAborted,
        onState(st) {
          if (!progressModal) return;
          if (st === NanoBackupRestore.RESTORE_STATES.PRECHECK) {
            progressModal.update({ message: 'Reading pedal list and confirming Mute Guitar Output…', muteText: 'Mute Guitar Output: reading…' });
          } else if (st === NanoBackupRestore.RESTORE_STATES.MUTE_OUTPUT) {
            progressModal.update({ message: 'Confirming Mute Guitar Output ON…', muteText: 'Mute Guitar Output: confirming ON…' });
          } else if (st === NanoBackupRestore.RESTORE_STATES.RESTORE_SLOTS) {
            progressModal.update({ muteText: 'Mute Guitar Output: ON (confirmed)' });
          } else if (st === NanoBackupRestore.RESTORE_STATES.RESTORE_PRESETS) {
            progressModal.update({ muteText: 'Mute Guitar Output: ON (confirmed)' });
          } else if (st === NanoBackupRestore.RESTORE_STATES.RESTORE_ORIGIN_AND_MUTE) {
            progressModal.update({ muteText: 'Mute Guitar Output: verifying origin & restoring…' });
          }
        },
        onProgress(p) {
          if (p.message) { ui.lastAction = p.message; renderStatus(); }
          if (progressModal) progressModal.update({ done: p.done, total: p.total, message: p.message });
        },
      });
    } finally {
      if (progressModal) { progressModal.close(); progressModal = null; }
      activeRestoreUnmuteAbort = null;
      activeRestoreMuteLost = null;
      dev.restoreMuteConfirmedOn = false;
      ui.restoreBusy = false;
      ui.lastAction = '';
      render();
      if (dev.redraw) dev.redraw();
      await refreshRestoreRecoveryBanner();
    }

    log('Pedal restore finished (' + result.state + ') for backups/' + (result.backupId || '?'));
    if (!skipReportModal) {
      await openRestoreReportModal(result, storage);
    }
    return result;
  }

  async function doResumeRestore(journal, { skipReportModal = false } = {}) {
    if (!window.NanoBackupRestore || !window.NanoPresetFormat || !window.NanoPresetIO) return { ok: false, error: 'Restore support is not loaded.' };
    if (ui.restoreBusy || ui.restoreRecoveryBusy || ui.backupBusy) {
      return { ok: false, code: 'busy', error: 'A restore or recovery action is already in progress.', blocked: true };
    }
    const storage = getRestoreStorage();
    if (!storage) return { ok: false, error: 'Restore storage requires the desktop app.' };
    const j = journal || ui.activeRestoreJournal;
    if (!j || !j.backupId) return { ok: false, error: 'No paused restore journal found.' };

    // P0 (1): Claim exclusive recovery lock AND pin connection generation synchronously BEFORE first await!
    const pinnedLink = ui.links;
    ui.restoreRecoveryBusy = true;
    renderRestoreRecoveryBanner();
    renderBackupRecoveryBanner();
    try {
      // R5 P1: ALWAYS read a FRESH matching journal from disk before resuming so a stale pre-resume
      // snapshot after a failed refresh can NEVER replay completed slots or overwrite newer progress!
      if (typeof storage.journalGet !== 'function') {
        return { ok: false, code: 'journal_stale', error: 'Cannot read fresh restore journal before resuming.', blocked: true };
      }
      const freshJRes = await storage.journalGet({}).catch((err) => ({ ok: false, error: (err && err.message) || String(err) }));
      if (!state.connected || ui.links !== pinnedLink) {
        return { ok: false, code: 'disconnected', error: 'Pedal disconnected or reconnected while reading restore journal.', blocked: true };
      }
      if (!freshJRes || !freshJRes.ok || freshJRes.journalInvalid || !freshJRes.journal) {
        const errMsg = (freshJRes && freshJRes.error) || 'Could not read a fresh restore journal from disk; refusing to resume from a stale snapshot.';
        ui.restoreJournalStale = true;
        ui.restoreJournalError = errMsg;
        renderRestoreRecoveryBanner();
        return { ok: false, code: 'journal_stale', error: errMsg, blocked: true };
      }
      const freshJ = freshJRes.journal;
      if (freshJ.backupId !== j.backupId || (j.runToken && freshJ.runToken !== j.runToken)) {
        ui.activeRestoreJournal = freshJ;
        ui.restoreJournalStale = false;
        ui.restoreJournalError = '';
        renderRestoreRecoveryBanner();
        return { ok: false, code: 'journal_stale', error: 'Restore journal changed on disk; review the updated recovery banner before resuming.', blocked: true };
      }
      ui.activeRestoreJournal = freshJ;
      ui.restoreJournalStale = false;
      ui.restoreJournalError = '';

      const pf = NanoBackupRestore.checkRestorePreflight(buildRestorePreflightEnv({ ignoreRecoveryBusy: true }));
      if (!pf.ok) {
        await modal({ title: 'Cannot resume restore', content: el('div', { dataset: { fk: 'restore-blocked-modal' } }, el('p', { text: pf.message })), buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, code: pf.code, error: pf.message, blocked: true };
      }

      let format;
      try { format = await ensurePresetFormat(); } catch (err) {
        await modal({ title: 'Cannot resume restore', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, error: err.message };
      }

      const got = await storage.backupGet({ backupId: freshJ.backupId });
      if (!state.connected || ui.links !== pinnedLink) {
        return { ok: false, code: 'disconnected', error: 'Pedal disconnected or reconnected while preparing resume.', blocked: true };
      }
      const validated = got && got.ok
        ? NanoBackupRestore.validateBackupForRestore({ ...got, checker: format.checker })
        : { ok: false, code: 'backup_load_failed', error: (got && got.error) || 'Could not load backup.' };
      if (!validated.ok) {
        await modal({ title: 'Cannot resume restore', content: el('div', { dataset: { fk: 'restore-blocked-modal' } }, el('p', { text: validated.error })), buttons: [{ id: 'ok', label: 'OK', primary: true }] });
        return { ok: false, code: validated.code, error: validated.error, blocked: true };
      }

      let res = await runRestoreEngine({ validatedBackup: validated, resumeJournal: freshJ, storage, skipReportModal });
      if (res && res.code === 'unexpected_pedal_change' && Array.isArray(res.changedSlots) && res.changedSlots.length) {
        const choice = await modal({
          title: 'Pedal Changed While Restore Was Paused',
          wide: true,
          content: el('div', { dataset: { fk: 'restore-unexpected-change-modal' } },
            el('p', { text: 'The following remaining preset slots changed on the pedal since restore paused:' }),
            el('ul', { class: 'preset-io-list warn' },
              ...res.changedSlots.map((c) => el('li', { text: 'Preset ' + c.slot + ': was ' + c.expected + ', now ' + c.actual }))),
            el('p', { class: 'note', text: 'Continue overwriting these slots from the backup, or cancel?' })),
          buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Resume Anyway', primary: true }],
        });
        if (choice === 'ok' && state.connected && ui.links === pinnedLink) {
          res = await runRestoreEngine({
            validatedBackup: validated,
            options: { allowUnexpectedChanges: true },
            resumeJournal: freshJ,
            storage,
            skipReportModal,
          });
        }
      }
      return res;
    } finally {
      ui.restoreRecoveryBusy = false;
      renderRestoreRecoveryBanner();
      renderBackupRecoveryBanner();
    }
  }

  async function doRestoreFromBackup(backupIdArg = null, { skipReportModal = false } = {}) {
    if (!window.NanoBackupRestore || !window.NanoPresetFormat || !window.NanoPresetIO) {
      toast('Restore support is not loaded.');
      return { ok: false, error: 'Restore support is not loaded.' };
    }
    const storage = getRestoreStorage();
    if (!storage) {
      await modal({ title: 'Cannot start restore', body: 'Restore storage requires the desktop app.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return { ok: false, code: 'no_storage', error: 'Restore storage requires the desktop app.' };
    }

    // Refuse starting a fresh restore while another journal is paused/in progress
    const existingJ = await refreshRestoreRecoveryBanner();
    if (existingJ) {
      await modal({
        title: 'Another Restore Is Paused',
        content: el('div', { dataset: { fk: 'restore-blocked-modal' } },
          el('p', { text: 'A restore for backup “' + existingJ.backupId + '” is already paused. Use the recovery banner to Resume Remaining or Restore Mute & Stop before starting a new restore.' })),
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return { ok: false, code: 'journal_conflict', error: 'Another restore session is paused.', blocked: true };
    }

    let format;
    try { format = await ensurePresetFormat(); } catch (err) {
      await modal({ title: 'Cannot start restore', body: err.message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return { ok: false, code: 'format_unavailable', error: err.message };
    }

    let backupId = backupIdArg;
    if (!backupId) {
      backupId = await pickBackupForRestoreModal(storage);
      if (!backupId) return { canceled: true, switchedAny: false };
    }

    // 1. Load & strictly verify backup SHA-256 digest & schema BEFORE anything else (fail closed!)
    const got = await storage.backupGet({ backupId });
    const validated = got && got.ok
      ? NanoBackupRestore.validateBackupForRestore({ ...got, checker: format.checker })
      : { ok: false, code: 'backup_load_failed', error: (got && got.error) || 'Could not load backup.' };
    if (!validated.ok) {
      await modal({
        title: 'Cannot Restore Backup',
        content: el('div', { dataset: { fk: 'restore-blocked-modal', code: validated.code || 'invalid' } },
          el('p', { text: validated.error })),
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return { ok: false, code: validated.code, error: validated.error, blocked: true, switchedAny: false };
    }

    // 2. Check pedal pre-flight (connected, !busy, positionsKnown, !dirty)
    const pf0 = NanoBackupRestore.checkRestorePreflight(buildRestorePreflightEnv());
    if (!pf0.ok) {
      await modal({
        title: 'Cannot Start Restore',
        content: el('div', { dataset: { fk: 'restore-blocked-modal', code: pf0.code } },
          el('p', { text: pf0.message })),
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return { ok: false, code: pf0.code, error: pf0.message, blocked: true, switchedAny: false };
    }

    if (!state.library.loaded) await ensureLibrary();

    // 3. Interactive Pre-flight Dry-Run & Conflict Resolution Modal
    const allPresetNums = (validated.backup.presets || [])
      .filter((e) => e && Number.isInteger(e.number) && e.number >= 1 && e.number <= 64 && e.status !== 'failed')
      .map((e) => e.number)
      .sort((a, b) => a - b);
    const usedPresetNums = (validated.backup.presets || [])
      .filter((e) => e && (e.status === 'ok' || e.status === 'partial') && e.preset)
      .map((e) => e.number)
      .sort((a, b) => a - b);

    const cfg = {
      mode: 'full',
      selectedSlots: new Set(usedPresetNums),
      restoreSlots: false,         // OFF by default!
      restoreFootswitches: true,   // ON by default for full restore
      applyExpression: false,      // OFF by default!
      ensureEmptyCleared: true,
      safetyAcked: false,
      missingCaptureChoices: {},
      missingCabChoices: {},
    };

    let localIrMap = await lookupLocalIrsForBackup(validated.backup, storage);

    const reviewOutcome = await new Promise((resolve) => {
      const container = el('div', { class: 'restore-review', dataset: { fk: 'restore-review-modal' } });
      const startBtn = el('button', { type: 'button', class: 'btn primary', dataset: { fk: 'restore-start-btn' } }, 'Restore 64 Presets');
      const cancelBtn = el('button', { type: 'button', class: 'btn', dataset: { fk: 'restore-cancel-review-btn' } }, 'Cancel');
      const bg = el('div', { class: 'modal-bg' },
        el('div', { class: 'modal wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Restore from Backup' },
          el('h2', { text: 'Restore from Backup · ' + backupId }),
          container,
          el('div', { class: 'row' }, cancelBtn, startBtn)));

      const close = (val) => {
        document.removeEventListener('keydown', onKey, true);
        bg.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close({ canceled: true }); }
      };
      cancelBtn.addEventListener('click', () => close({ canceled: true }));
      startBtn.addEventListener('click', () => {
        if (startBtn.disabled) return;
        close({
          ok: true,
          options: {
            mode: cfg.mode,
            selectedSlots: [...cfg.selectedSlots].sort((a, b) => a - b),
            restoreSlots: cfg.restoreSlots,
            restoreFootswitches: cfg.restoreFootswitches,
            applyExpression: cfg.applyExpression,
            ensureEmptyCleared: cfg.ensureEmptyCleared,
            missingCaptureChoices: { ...cfg.missingCaptureChoices },
            missingCabChoices: { ...cfg.missingCabChoices },
          },
        });
      });

      const renderReview = () => {
        const dry = NanoBackupRestore.analyzeRestoreDryRun({
          backup: validated.backup,
          pedal: buildFullPedalSnapshotForRestore(),
          localIrMap,
          mode: cfg.mode,
          selectedSlots: [...cfg.selectedSlots],
          formatWarnings: validated.warnings || [],
        });

        // Update primary button label & enabled state (P1-5: require explicit overwrite acknowledgement in BOTH Full AND Selected modes!)
        const targetCount = dry.targetSlots.length;
        startBtn.textContent = 'Restore ' + targetCount + ' Preset' + (targetCount === 1 ? '' : 's');
        startBtn.disabled = targetCount === 0 || !cfg.safetyAcked;

        const c = dry.summary.counts;
        const summaryEl = el('div', { class: 'restore-summary', dataset: { fk: 'restore-summary' } },
          el('div', {}, el('span', { class: 'k', text: 'Backup date:' }), el('strong', { text: dry.summary.exportedAt || backupId })),
          el('div', {}, el('span', { class: 'k', text: 'Firmware:' }), el('strong', { text: dry.summary.firmware || '—' })),
          el('div', {}, el('span', { class: 'k', text: 'Presets:' }), el('strong', { text: c.ok + ' ok · ' + c.empty + ' empty' + (c.partial ? ' · ' + c.partial + ' partial' : '') + (c.failed ? ' · ' + c.failed + ' failed' : '') })),
          el('div', {}, el('span', { class: 'k', text: 'Empty slots to clear:' }), el('strong', { text: dry.emptySlotOps.toDelete.length + ' used slot' + (dry.emptySlotOps.toDelete.length === 1 ? '' : 's') + ' on pedal' })));

        // Mode switcher + one-click Back Up Current Pedal First + Re-check Pedal
        const modeBar = el('div', { class: 'restore-mode-bar' },
          el('div', { class: 'seg', role: 'group', 'aria-label': 'Restore mode' },
            el('button', {
              type: 'button',
              class: cfg.mode === 'full' ? 'on' : '',
              'aria-pressed': String(cfg.mode === 'full'),
              dataset: { fk: 'restore-mode-full' },
              onclick: () => { cfg.mode = 'full'; cfg.restoreFootswitches = true; renderReview(); },
            }, 'Full Restore (64)'),
            el('button', {
              type: 'button',
              class: cfg.mode === 'selected' ? 'on' : '',
              'aria-pressed': String(cfg.mode === 'selected'),
              dataset: { fk: 'restore-mode-selected' },
              onclick: () => { cfg.mode = 'selected'; cfg.restoreFootswitches = false; renderReview(); },
            }, 'Selected Presets Only')),
          el('div', { class: 'lib-insp-actions' },
            el('button', {
              type: 'button',
              class: 'btn small',
              dataset: { fk: 'restore-backup-first-btn' },
              onclick: async () => {
                bg.hidden = true;
                try { await doBackupPedal(); } finally { bg.hidden = false; }
                renderReview();
              },
            }, 'Back Up Current Pedal First'),
            el('button', {
              type: 'button',
              class: 'btn ghost small',
              dataset: { fk: 'restore-recheck-btn' },
              onclick: async () => {
                state.library.loaded = false;
                await ensureLibrary();
                localIrMap = await lookupLocalIrsForBackup(validated.backup, storage);
                renderReview();
                toast('Re-checked pedal slots, library, and local IRs.');
              },
            }, 'Re-check Pedal')));

        // Selected presets picker
        let pickerEl = null;
        if (cfg.mode === 'selected') {
          const byNum = new Map((validated.backup.presets || []).map((e) => [e.number, e]));
          pickerEl = el('div', { class: 'restore-slot-picker', dataset: { fk: 'restore-slot-picker' } },
            el('div', { class: 'restore-slot-picker-bar' },
              el('span', { text: cfg.selectedSlots.size + ' selected' }),
              el('button', { type: 'button', class: 'btn ghost small', onclick: () => { cfg.selectedSlots = new Set(usedPresetNums); renderReview(); } }, 'Used Only'),
              el('button', { type: 'button', class: 'btn ghost small', onclick: () => { cfg.selectedSlots = new Set(allPresetNums); renderReview(); } }, 'All 64'),
              el('button', { type: 'button', class: 'btn ghost small', onclick: () => { cfg.selectedSlots = new Set(); renderReview(); } }, 'None')),
            el('div', { class: 'restore-slot-grid' },
              ...allPresetNums.map((n) => {
                const entry = byNum.get(n);
                const isEmpty = entry && entry.status === 'empty';
                const label = isEmpty ? '(empty)' : ((entry && entry.preset && entry.preset.name) || ('Preset ' + n));
                const cb = el('input', {
                  type: 'checkbox',
                  checked: cfg.selectedSlots.has(n),
                  dataset: { fk: 'restore-slot-cb-' + n },
                  onchange: () => {
                    if (cb.checked) cfg.selectedSlots.add(n);
                    else cfg.selectedSlots.delete(n);
                    renderReview();
                  },
                });
                return el('label', { class: 'restore-slot-item' + (isEmpty ? ' empty' : '') }, cb, el('span', { text: '#' + n + ' ' + label }));
              })));
        }

        // Missing Captures table (no capture files ever stored!)
        let missingCapEl = null;
        if (dry.missingCaptures.length) {
          missingCapEl = el('div', { dataset: { fk: 'restore-missing-captures' } },
            el('h4', { class: 'lib-sec-title', text: 'Missing Captures (' + dry.missingCaptures.length + ')' }),
            el('p', { class: 'note', text: 'Capture files are never stored in backups. Choose how to handle presets referencing missing captures:' }),
            el('table', { class: 'restore-table' },
              el('thead', {}, el('tr', {}, el('th', { text: 'Capture' }), el('th', { text: 'Presets' }), el('th', { text: 'Action' }))),
              el('tbody', {}, ...dry.missingCaptures.map((mc) => {
                const curChoice = cfg.missingCaptureChoices[mc.key] || mc.defaultChoice || 'keep';
                cfg.missingCaptureChoices[mc.key] = curChoice;
                const sel = el('select', {
                  class: 'select',
                  dataset: { fk: 'restore-missing-cap-select', key: mc.key },
                  onchange: () => { cfg.missingCaptureChoices[mc.key] = sel.value; },
                },
                el('option', { value: 'keep', selected: curChoice === 'keep', text: 'Keep current capture' }),
                el('option', { value: 'skip', selected: curChoice === 'skip', text: 'Skip presets using it' }),
                el('option', { value: 'disable', selected: curChoice === 'disable', text: 'Disable capture block' }));
                return el('tr', {},
                  el('td', {}, el('strong', { text: mc.name }), mc.inLibrary ? el('div', { class: 'note', text: 'In pedal library (not in a slot)' }) : null),
                  el('td', { text: mc.usedByPresets.map((n) => '#' + n).join(', ') }),
                  el('td', { class: 'acts' },
                    sel,
                    mc.cloudId && openCloudCapture ? el('button', {
                      type: 'button',
                      class: 'btn ghost small',
                      dataset: { fk: 'restore-missing-cap-cloud', key: mc.key },
                      onclick: () => { Promise.resolve(openCloudCapture(mc.cloudId)).catch(() => {}); },
                    }, 'Open in Cortex Cloud') : null));
              }))));
        }

        // Missing Cabs / IRs table (with optional verified local IR WAV upload!)
        let missingCabEl = null;
        if (dry.missingCabs.length) {
          missingCabEl = el('div', { dataset: { fk: 'restore-missing-cabs' } },
            el('h4', { class: 'lib-sec-title', text: 'Missing Cabs / IRs (' + dry.missingCabs.length + ')' }),
            el('table', { class: 'restore-table' },
              el('thead', {}, el('tr', {}, el('th', { text: 'Cab / IR' }), el('th', { text: 'Presets' }), el('th', { text: 'Action' }))),
              el('tbody', {}, ...dry.missingCabs.map((mb) => {
                const curChoice = cfg.missingCabChoices[mb.key] || mb.defaultChoice || 'keep';
                cfg.missingCabChoices[mb.key] = curChoice;
                const sel = el('select', {
                  class: 'select',
                  dataset: { fk: 'restore-missing-cab-select', key: mb.key },
                  onchange: () => { cfg.missingCabChoices[mb.key] = sel.value; },
                },
                el('option', { value: 'keep', selected: curChoice === 'keep', text: 'Keep current cab / IR' }),
                el('option', { value: 'skip', selected: curChoice === 'skip', text: 'Skip presets using it' }),
                el('option', { value: 'disable', selected: curChoice === 'disable', text: 'Disable cab block' }));
                return el('tr', {},
                  el('td', {}, el('strong', { text: mb.name }), mb.inLibrary ? el('div', { class: 'note', text: 'In pedal IR library (not in a slot)' }) : null),
                  el('td', { text: mb.usedByPresets.map((n) => '#' + n).join(', ') }),
                  el('td', { class: 'acts' },
                    sel,
                    mb.localIr ? el('button', {
                      type: 'button',
                      class: 'btn small',
                      dataset: { fk: 'restore-missing-cab-wav', key: mb.key },
                      onclick: async () => {
                        const uploaded = await uploadVerifiedLocalIrToPedal(mb, storage);
                        if (uploaded) renderReview();
                      },
                    }, 'Load Saved Local IR WAV') : null,
                    mb.cloudId && openCloudCapture ? el('button', {
                      type: 'button',
                      class: 'btn ghost small',
                      dataset: { fk: 'restore-missing-cab-cloud', key: mb.key },
                      onclick: () => { Promise.resolve(openCloudCapture(mb.cloudId)).catch(() => {}); },
                    }, 'Open in Cortex Cloud') : null));
              }))));
        }

        // Shared slots warning & OFF-by-default options
        const slotDiffCount = dry.slotDiffs.captureSlots.length + dry.slotDiffs.cabSlots.length;
        const slotsCb = el('input', {
          type: 'checkbox',
          checked: cfg.restoreSlots,
          dataset: { fk: 'restore-slots-opt' },
          onchange: () => { cfg.restoreSlots = slotsCb.checked; },
        });
        const fsCb = el('input', {
          type: 'checkbox',
          checked: cfg.restoreFootswitches,
          dataset: { fk: 'restore-footswitches-opt' },
          onchange: () => { cfg.restoreFootswitches = fsCb.checked; },
        });
        const expCb = el('input', {
          type: 'checkbox',
          checked: cfg.applyExpression,
          dataset: { fk: 'restore-expression-opt' },
          onchange: () => { cfg.applyExpression = expCb.checked; },
        });
        const emptyCb = el('input', {
          type: 'checkbox',
          checked: cfg.ensureEmptyCleared,
          dataset: { fk: 'restore-clear-empty-opt' },
          onchange: () => { cfg.ensureEmptyCleared = emptyCb.checked; },
        });

        const optionsEl = el('div', { class: 'restore-opt-list' },
          el('label', { class: 'preset-io-opt' }, slotsCb,
            el('span', { text: 'Restore capture & cab slot assignments (' + slotDiffCount + ' difference' + (slotDiffCount === 1 ? '' : 's') + ' — OFF by default; changing a shared slot or factory cab mic affects every preset using it)' })),
          el('label', { class: 'preset-io-opt' }, fsCb,
            el('span', { text: 'Restore footswitch assignments (IA / IB / IIA / IIB; ' + dry.footswitchDiffs.length + ' difference' + (dry.footswitchDiffs.length === 1 ? '' : 's') + ')' })),
          el('label', { class: 'preset-io-opt' }, emptyCb,
            el('span', { text: 'Clear pedal slots marked empty in backup (' + dry.emptySlotOps.toDelete.length + ' currently used)' })),
          el('label', { class: 'preset-io-opt' }, expCb,
            el('span', { text: 'Restore expression pedal assignments (OFF by default)' })));

        const relinkWarnEl = el('div', { class: 'backup-relink-warn', dataset: { fk: 'restore-cab-relink-warning' } },
          el('strong', { text: 'Firmware cab-slot relink notice: ' }),
          dry.cabRelinkWarning);

        // P1 (5): Require explicit overwrite acknowledgement for BOTH Full Restore and Selected Presets Only!
        const safetyCb = el('input', {
          type: 'checkbox',
          checked: cfg.safetyAcked,
          dataset: { fk: 'restore-safety-confirm' },
          onchange: () => { cfg.safetyAcked = safetyCb.checked; renderReview(); },
        });
        const safetyEl = el('label', { class: 'restore-safety-box' },
          safetyCb,
          el('span', {
            text: cfg.mode === 'full'
              ? 'I understand this will overwrite presets on my Nano Cortex (recommended: take a fresh backup first).'
              : 'I understand this will overwrite the ' + targetCount + ' selected preset' + (targetCount === 1 ? '' : 's') + ' on my Nano Cortex (recommended: take a fresh backup first).',
          }));

        const warningsEl = dry.summary.warnings.length
          ? el('div', { class: 'preset-io-section' },
            el('h4', { text: 'Backup Warnings' }),
            el('ul', { class: 'preset-io-list warn' }, ...dry.summary.warnings.map((w) => el('li', { text: w }))))
          : null;

        container.replaceChildren(...[
          summaryEl,
          modeBar,
          pickerEl,
          missingCapEl,
          missingCabEl,
          optionsEl,
          relinkWarnEl,
          warningsEl,
          safetyEl,
        ].filter(Boolean));
      };

      renderReview();
      document.addEventListener('keydown', onKey, true);
      document.body.append(bg);
      cancelBtn.focus();
    });

    if (!reviewOutcome || reviewOutcome.canceled) return { canceled: true, switchedAny: false };

    // Re-check preflight right after confirmation in case user dirtied/disconnected while dialog was open!
    const pfAfter = NanoBackupRestore.checkRestorePreflight(buildRestorePreflightEnv());
    if (!pfAfter.ok) {
      await modal({
        title: 'Cannot Start Restore',
        content: el('div', { dataset: { fk: 'restore-blocked-modal', code: pfAfter.code } }, el('p', { text: pfAfter.message })),
        buttons: [{ id: 'ok', label: 'OK', primary: true }],
      });
      return { ok: false, code: pfAfter.code, error: pfAfter.message, blocked: true, switchedAny: false };
    }

    return runRestoreEngine({
      validatedBackup: validated,
      options: reviewOutcome.options,
      storage,
      skipReportModal,
    });
  }

  window.__restore = {
    start: doRestoreFromBackup,
    resume: doResumeRestore,
    runDirect: async (backupId, options = {}, { skipReportModal = true } = {}) => {
      const storage = getRestoreStorage();
      const format = await ensurePresetFormat();
      const got = await storage.backupGet({ backupId });
      const validated = got && got.ok ? NanoBackupRestore.validateBackupForRestore({ ...got, checker: format.checker }) : { ok: false, error: (got && got.error) || 'load failed' };
      if (!validated.ok) return validated;
      return runRestoreEngine({ validatedBackup: validated, options, storage, skipReportModal });
    },
    refreshRecoveryBanner: refreshRestoreRecoveryBanner,
    uploadLocalIr: (cabItem) => uploadVerifiedLocalIrToPedal(cabItem, getRestoreStorage()),
    setTiming: (t) => { restoreTiming = t && typeof t === 'object' ? { ...t } : {}; },
    setStorage: (s) => { restoreStorageOverride = s || null; },
    getStorage: getRestoreStorage,
    isBusy: () => ui.restoreBusy,
  };

  // ------------------------------------------------------------------ wiring
  $('connectBtn').addEventListener('click', doConnect);
  $('refreshBtn').addEventListener('click', () => { refreshLists(); toast('Reading presets and captures from the pedal'); });
  $('saveBtn').addEventListener('click', () => doSave());
  $('discardBtn').addEventListener('click', doDiscard);
  $('saveAsBtn').addEventListener('click', () => doSaveAs());
  if ($('exportBtn')) $('exportBtn').addEventListener('click', () => void doExportPreset());
  if ($('importBtn')) $('importBtn').addEventListener('click', () => void doImportPreset());
  $('drawerBtn').addEventListener('click', toggleDrawer);
  $('keysBtn').addEventListener('click', showShortcuts);
  $('settingsBtn').addEventListener('click', () => openSettings());
  $('supportBtn').addEventListener('click', () => openLink(LINKS.support));
  $('renameBtn').addEventListener('click', doRename);
  $('tunerBtn').addEventListener('click', toggleTuner);
  $('muteBtn').addEventListener('click', () => {
    if (!state.connected || !dev.settings) return;
    writeMonitorSetting('muteInput', !dev.settings.muteInput);
  });
  $('chain').addEventListener('pointerdown', onStagePointerDown);
  $('chain').addEventListener('click', onStageClick, true);
  $('chain').addEventListener('contextmenu', onStageContextMenu, true);
  $('inspector').addEventListener('pointerdown', onInspectorPointerDown);
  $('inspector').addEventListener('click', onInspectorClick, true);
  $('presetList').addEventListener('pointerdown', onPresetPointerDown);
  $('presetFilter').addEventListener('input', (e) => { ui.filter = e.target.value; renderSide(); });
  $('presetFilter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = document.querySelector('.preset-row');
      if (first) goToPreset(Number(first.dataset.n), first.seen);
    }
  });
  $('sideToggle').addEventListener('click', () => $('app').classList.toggle('show-side'));
  document.addEventListener('click', (e) => {
    if (e.target.closest('.preset-row')) $('app').classList.remove('show-side');
  });

  // ------------------------------------------------------------------ demo mode
  // Fills the editor with plausible data and a fake Bluetooth characteristic so
  // the whole UI can be used (and tested) without a pedal. Every write still goes
  // through the real protocol code and shows up in Activity, but nothing is sent.
  const demo = (() => {
    const PRESETS = [
      { name: 'Princeton Clean', capture: 4, ir: 1, amp: [110, 140, 130, 150, 150], gate: [false, 30],
        fx: { pre1: ['Opto Comp (M)', true], post1: ['Chorus 229T', true], post2: ['Analog Delay', false], post3: ['Room', true] } },
      { name: 'JP2C Lead', capture: 3, ir: 2, amp: [200, 120, 150, 140, 140], gate: [true, 55],
        fx: { pre1: ['Green 808', true], post2: ['Digital Delay (ST)', true], post3: ['Hall', true] } },
      { name: 'Jubilee Crunch', capture: 1, ir: 2, amp: [170, 130, 160, 150, 135], gate: [true, 40],
        fx: { pre1: ['Chief BD2', false], post3: ['Ambience', true] } },
      { name: '5150 Rhythm', capture: 2, ir: 3, amp: [210, 140, 110, 160, 130], gate: [true, 70],
        fx: { pre1: ['OD250', true], pre2: ['Utility Gate', true], post1: ['Parametric 3', true] } },
      { name: 'VH4 Ambient Lead', capture: 5, ir: 3, amp: [190, 125, 140, 145, 140], gate: [true, 50],
        fx: { pre1: ['Green 808', true], post1: ['MX Flanger', false], post2: ['Dual Delay', true], post3: ['Mind Hall', true] } },
      { name: 'SVT Bass', capture: 6, ir: 4, amp: [120, 170, 120, 120, 150], gate: [false, 25],
        fx: { pre1: ['Legendary 87 (M)', true], pre2: ['Exotic Bass Z Boost', false], post1: ['Graphic 9', true] } },
      { name: 'Tremolo Surf', capture: 4, ir: 1, libCab: '112 Jensen', amp: [100, 130, 120, 170, 150], gate: [false, 20],
        fx: { post1: ['Tremolo', true], post2: ['Tape Delay', true], post3: ['Modulated', true] } },
      { name: 'Funk Wah', capture: 1, ir: 1, amp: [130, 120, 150, 160, 140], gate: [false, 30],
        fx: { pre1: ['Crying Wah', true], pre2: ['VCA Comp (M)', true], post1: ['MX Phase 95', true], post3: ['Room', true] } },
      { name: 'Fuzz Wall', capture: 2, ir: 3, libCapture: 'Fuzz Face Si', amp: [150, 160, 100, 150, 130], gate: [true, 60],
        fx: { pre1: ['Facial Fuzz', true], post2: ['Analog Delay', true], post3: ['Cave', true] } },
      { name: 'Octave Down Riff', capture: 3, ir: 2, amp: [190, 140, 120, 150, 130], gate: [true, 65],
        fx: { pre1: ['Transpose', true], post3: ['Room', true] } },
    ];
    const CAPTURES = ['Silver Jubilee Ch1', '5150 Lead', 'JP2C Ch3', 'Princeton 65', 'VH4 Ch3', 'SVT Classic', 'Plexi 1959 Bright',
      'AC30 Top Boost', 'Deluxe Reverb Vib', 'Dumble ODS', 'Recto Modern', 'JCM800 2203', 'Bassman 59', 'Matchless DC30',
      'Friedman BE100', 'Soldano SLO', 'Orange OR50', 'Two Rock Classic', 'Bogner Ecstasy Blue', 'Hiwatt DR103',
      'Trainwreck Express', 'Fryette Deliverance', 'EVH 5153 Red', 'Darkglass B7K', 'Tone King Imperial'];
    const IRS = ['412 V30/Dynamic 57', '412 Greenback/Ribbon 160', '412 Recto/Condenser 414', '810 SVT/Dynamic 421', '212 Blue/Condenser 184'];
    const IR_NAME = (n) => IRS[n - 1].split('/')[0];
    const FULL_IR = (n) => 'Factory/' + IRS[n - 1].split('/')[1] + '/' + IR_NAME(n);

    // The effects the (demo) pedal has switched on, and the reads of their values it was sent: `bad` are those of an effect
    // that is off, which has crashed a real one.
    const fx = { on: {}, reads: [], bad: [] };
    // What a state read tells the core about them (the full parse would need a whole dump).
    function fxStateRead() {
      for (const k of FX_BLOCK_KEYS) if (!(fxReads.askedAt < fxReads.at[k])) fxReads.off[k] = !fx.on[k];
      fxReads.taken();
    }
    // State reads dropped by hooks.dropStateReads: they count as answered with the next one that is, or, with
    // hooks.keepMissing, stay missing as they would with a pedal.
    let unanswered = 0;
    const saved = new Map(); // preset -> snapshot JSON
    // Which of the demo's sounds each preset slot holds (a preset move reorders them).
    const origin = Array.from({ length: 64 }, (_, i) => i + 1);
    const moved = { current: 0 };   // what the next state read reports after a move
    // The (demo) pedal's preset list: the name of each preset in use, null for an empty one. Saves, renames, deletes and
    // moves change it, and a read of the list reports it in the pedal's form. Test hook: hooks.presetEntries { n: bytes }.
    let presetList = [];
    function listBytes() {
      const enc = (s) => Array.from(new TextEncoder().encode(s));
      const num = (n, v) => [...encodeVarint(n << 3), ...encodeVarint(v)];
      const entry = (name, i) => {
        if (name === null) return [0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00];
        const capture = i % 25, cab = i % 5, cabName = IR_NAME(cab + 1);
        return [...field(1, enc(name)), ...field(4, [...field(1, enc('demo')), ...field(2, enc('demo'))]), ...num(5, capture), ...num(6, cab + 1),
          ...field(7, enc(CAPTURES[capture])), ...field(8, enc((capture + 10).toString(16).padStart(2, '0').repeat(32))), ...field(9, enc(cabName)), ...field(10, enc(cabName + '/' + IRS[cab].split('/')[1] + '/0'))];
      };
      const names = (map, count) => Array.from({ length: count }, (_, i) => map.get(i + 1) || '');
      return [...names(state.captureNames, captureSlotCount()).flatMap(name => field(17, field(2, enc(name)))),
        ...presetList.flatMap((name, i) => field(18, (hooks.presetEntries && hooks.presetEntries[i + 1]) || entry(name, i))),
        ...names(state.irNames, irSlotCount()).flatMap(name => field(19, field(1, enc(name)))), 2, 0, 0, 0];
    }
    function reportLists() {
      state.protocol.metadataLoaded = false;
      state.feBytes = listBytes();
      parseBufferedFE();
    }
    function movePresets(from, to) {
      if (!(from >= 0 && from < 64 && to >= 0 && to < 64) || from === to) return;
      const after = (i) => (i === from ? to : from < to && i > from && i <= to ? i - 1 : from > to && i >= to && i < from ? i + 1 : i);
      const remap = (map) => { const out = new Map(); for (const [n, v] of map) out.set(after(n - 1) + 1, v); map.clear(); for (const [n, v] of out) map.set(n, v); };
      const names = presetList.slice();
      const o = origin.slice();
      const nextNames = [];
      for (let i = 0; i < 64; i++) { nextNames[after(i)] = names[i]; origin[after(i)] = o[i]; }
      [saved, expSaved, expLive].forEach(remap);
      FS_FIELDS.forEach(([key]) => { fsSlots[key] = after(fsSlots[key]); });
      presetList = nextNames;
      moved.current = after(state.selectedPreset - 1) + 1;
    }
    // The (demo) pedal's footswitch slots, 0-based preset indices; reported in the state dump as fields 14/15/38/39.
    const fsSlots = { a1: 0, b1: 2, a2: 6, b2: 14 };
    const FS_FIELDS = [['a1', 5], ['b1', 6], ['a2', 7], ['b2', 8]];
    // The footswitch and tuner parts of a type-2 state dump: 13 current preset, 14 IA, 15 IB, 38 IIA, 39 IIB, 46 tuner baseFrequency, 63 tuner muted; zeros omitted.
    let tunerFreqHz = 440, tunerMuted = false;
    function stateDump() {
      const out = [];
      const put = (tag, value) => { if (value) out.push(...tag, ...encodeVarint(value)); };
      put([0x68], state.selectedPreset - 1); put([0x70], fsSlots.a1); put([0x78], fsSlots.b1); put([0xB0, 0x02], fsSlots.a2); put([0xB8, 0x02], fsSlots.b2);
      out.push(0xF5, 0x02, ...float32LE(tunerFreqHz));
      put([0xF8, 0x03], tunerMuted ? 1 : 0);
      return buildFrame(out, 2);
    }
    // What the core's state-dump parse does with those fields (the full parse would need a whole dump).
    function applyStateDump() {
      const f = framePayloadFields(stateDump());
      const v = (n) => (f[n] && f[n][0] ? f[n][0].value : 0);
      state.presetSlots = { a1: v(14), b1: v(15), a2: v(38), b2: v(39) };
    }
    // Preset tempos (state-dump field 56). tempoBuf is the preset buffer a scope-0 write changes and Save stores;
    // tempoRun is the running tempo a scope-1 write changes.
    const TEMPOS = [120, 93, 100, 140, 76, 90, 112, 98, 130, 85];
    let tempoBuf = 120, tempoRun = 120;
    // The tempo part of a type-2 state dump (field 56, f32), read by the same parser as a pedal's dump.
    function emitTempo() { tempoRun = tempoBuf; tempoFromDump(parseProtoFields(fwAtLeast23() ? tempoDump() : [0xC5, 0x03, ...float32LE(tempoBuf)])); }
    // NanOS 2.3.0 (the demo's default firmware): the tempo screen. The first 3:1 after a close only opens it and is
    // answered {1:1 3:1 5:bpm} with the tempo it had; later 3:1 frames set the tempo (clamped 40–240, decimals kept)
    // and mark the preset edited (in Global mode: the global tempo, nothing edited); field 4 switches the mode; whole
    // frames store the metronome; 3:0 only closes. The dump carries 55 / 56 / 61. Test hooks: hooks.globalTempo
    // (the pedal is in Global mode) and hooks.midiClock (an external MIDI clock runs: tempo writes are ignored);
    // reportTempo() sends the state-dump fields after changing them.
    let screenOpen = false, globalTempo = 120, pedalMetro = { volume: 0, muted: true, timeSig: 2, note: 0, sound: 0 };
    const tempoNow = () => (hooks.globalTempo ? globalTempo : tempoRun);
    const tempoDump = (open) => [0xB8, 0x03, hooks.globalTempo ? 1 : 0, 0xC5, 0x03, ...float32LE(tempoNow()), ...(open ? [0xE0, 0x03, 0x01] : []), 0xE8, 0x03, hooks.midiClock ? 1 : 0];
    function reportTempo(open = screenOpen) { tempoFromDump(parseProtoFields(tempoDump(open))); }
    function tempoScreen23(f) {
      const num = (n) => (f[n] && f[n][0] && f[n][0].wire === 0 ? f[n][0].value : null);
      if (num(3) !== 1) { screenOpen = false; return; }
      // Every 3:1 frame replaces the metronome with fields 7–11; a missing field falls back to its protocol default
      // (the real pedal, 2026-11-18: a tempo frame without them reset the subdivision to 1/4).
      pedalMetro = { volume: f[7] && f[7][0] && f[7][0].wire === 5 ? f32(f[7][0].raw) : 0, muted: num(8) === 1, timeSig: num(9) || 0, note: num(10) || 0, sound: num(11) || 0 };
      if (!screenOpen) { screenOpen = true; if (hooks.openReply !== 'lost') notify(buildFrame([0x08, 0x01, 0x18, 0x01, 0x2D, ...float32LE(tempoNow())], TEMPO_MSG)); return; }
      hooks.globalTempo = num(4) === 1;
      if (!f[5] || !f[5][0] || f[5][0].wire !== 5 || hooks.midiClock) return;
      const v = clamp(f32(f[5][0].raw), 40, 240);
      if (hooks.globalTempo) globalTempo = v;
      else if (v !== tempoRun) { tempoRun = v; notify(buildFrame([0x18, 0x01], MSG.PresetDirtyStateChanged)); }
    }
    // Expression assignments per preset as the 62 records ([field, bytes]); `expLive` holds unsaved sets.
    // Preset 2 starts with one Gain sweep, 0–100 %.
    const expSaved = new Map([[2, [[4, [0x08, 0x00, 0x10, 0x00, 0x18, 0xFF, 0x01]]]]]);
    const expLive = new Map();
    const expOf = (n) => expLive.get(n) || expSaved.get(n) || [];
    const field = (n, bytes) => [...encodeVarint((n << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
    let running = false;
    let origWait = null;
    let refused = null;   // the last preset change it refused: { preset, stays }

    // Test hooks for a newer pedal: ?demoFirmware=2.3.0 reports that firmware; ?demoUnknown=post2:7E makes that
    // slot report an effect id the tables don't have (on every preset), through the same model parse as a pedal's dump.
    const qs = new URLSearchParams(location.search);
    const DEMO_FW = /^[\w.+-]{1,32}$/.test(qs.get('demoFirmware') || '') ? qs.get('demoFirmware') : '2.3.0';
    const DEMO_UNKNOWN = (() => {
      const m = /^(pre[12]|post[123]):([0-9a-f]{2}(?:[0-9a-f]{2}){0,3})$/i.exec(qs.get('demoUnknown') || '');
      return m ? { key: m[1], id: m[2].match(/../g).map(h => parseInt(h, 16)) } : null;
    })();
    // The FX model part of a state dump (fields 48–52, plus 24 firmware), applied by the real model parse.
    // Only with ?demoUnknown: the plain demo sets its models directly.
    function reportFxModels() {
      if (!DEMO_UNKNOWN) return;
      const fields = { 24: [{ wire: 2, raw: Array.from(new TextEncoder().encode(DEMO_FW)) }] };
      const on = {};
      Object.entries({ pre1: 48, pre2: 49, post1: 50, post2: 51, post3: 52 }).forEach(([k, n]) => {
        const b = state.blocks[k];
        const m = b.models.find(x => x.name === b.model);
        const unknown = DEMO_UNKNOWN && DEMO_UNKNOWN.key === k;
        const raw = unknown ? DEMO_UNKNOWN.id : (m && m.id ? m.id : null);
        on[k] = unknown ? true : b.on;
        if (raw) fields[n] = [{ wire: 2, raw }];
      });
      const was = state.protocol.presetLoad;
      state.protocol.presetLoad = true;
      try { window.applyFXModelsFromCurrentState(fields); } finally { state.protocol.presetLoad = was; }
      for (const k of FX_BLOCK_KEYS) state.blocks[k].on = on[k];   // field 31, which the dump would carry
    }

    // Library stored on the (demo) pedal.
    const cap = (name, index, author, type = 'amp_head', instrument = 'guitar') => ({ index, name, type, tags: [], instrument, author, description: '', corrupted: false });
    // Types vary so the library picker shows its icon set (CAPTURE_KINDS).
    const FACTORY_TYPES = ['amp_head', 'amp_head', 'amp_head', 'combo', 'amp_combo', 'amp_head', 'pedal', 'pedal'];   // amp_combo: a real pedal's word
    const LIB = {
      factory: ['Plexi 1959 SLP', 'JCM800 2203 Lead', 'Recto Modern Red', 'AC30 TB Normal', 'Deluxe Reverb Clean', 'SVT CL Bass', 'Fuzz Face Si', 'King of Tone']
        .map((n, i) => cap(n, i, 'Neural DSP', FACTORY_TYPES[i], i === 5 ? 'bass' : 'guitar')),
      user: [cap('My Plexi Lead', 0, 'You', 'default', 'instrument_not_set'), cap('Bedroom Clean', 1, 'You', 'preamp')],
      irFactory: ['412 V30', '412 Greenback', '212 Blue', '810 SVT', '112 Jensen'].map((name, index) => ({ index, name })),
      irUser: [{ index: 0, name: 'OwnHammer 412 Mix' }],
    };

    // Answer writes the way the pedal would, through the real notification parsers.
    const reply = (frame) => setTimeout(() => handleTypedMessage(frame), 30);
    const notify = (frame) => setTimeout(() => window.onC305({ target: { value: { buffer: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) } } }), 30);
    const reassemble = NanoTransfer.makeReassembler();
    const hooks = {};   // test hooks (window.__demo.hooks): refuseStop, stopDelay, saveReply, deleteReplyDelay, moveReplyDelay, dropStateReads, stateDelay, openReply, quiet115, writeDelay, refuseWrite, cabReplies
    // A capture audition on the (demo) pedal. While it plays, a state read reports the previewed capture as the current
    // one, as the pedal does; after the stop the next read reports the preset's own capture again.
    const audition = { capture: '', presetCapture: null };
    const firstField = (fields, n) => fields[n] && fields[n][0];
    const textField = (fields, n) => {
      const x = firstField(fields, n);
      return x && x.wire === 2 ? new TextDecoder().decode(Uint8Array.from(x.raw)) : '';
    };
    const previewReply = (body) => {
      const f = parseProtoFields(body);
      const object = firstField(f, 5);
      const objectFields = object && object.wire === 2 ? parseProtoFields(object.raw) : {};
      const record = firstField(objectFields, 2);
      const recordFields = record && record.wire === 2 ? parseProtoFields(record.raw) : {};
      const name = textField(recordFields, 2) || 'Demo preview';
      const hash = textField(recordFields, 1);
      audition.capture = name;
      const enc = (s) => Array.from(new TextEncoder().encode(s));
      const replyRecord = [0x12, enc(name).length, ...enc(name), 0x1A, enc(hash).length, ...enc(hash)];
      notify(buildFrame([0x08, 0x06, 0x18, 0x01, 0x22, replyRecord.length, ...replyRecord], NanoTransfer.MSG_PREVIEW_CAPTURE_REPLY));
    };
    // 15 { 3: { 1: WAV, 2: MD5 }, 4: product id, 5: file name } → 16 { 1: 6, 3: 1, 4: { 1: index, 2: name } }
    const irDownloadReply = (body) => {
      const f = parseProtoFields(body);
      const name = textField(f, 5).replace(/\.wav$/i, '') || 'Cloud IR';
      const index = LIB.irUser.length;
      LIB.irUser.push({ index, name });
      const enc = Array.from(new TextEncoder().encode(name));
      const record = [0x08, index, 0x12, enc.length, ...enc];
      notify(buildFrame([0x08, 0x06, 0x18, 0x01, 0x22, record.length, ...record], NanoTransfer.MSG_DOWNLOAD_IR_REPLY));
    };
    function onWrite(bytes) {
      // Streamed (multi-write) messages: capture uploads and live previews.
      if (bytes.length >= 2 && (bytes[1] & 0xC0) !== 0xC0) {
        const whole = reassemble(bytes);
        if (!whole) return;
        const t = whole[whole.length - 4] | (whole[whole.length - 3] << 8);
        if (t === NanoTransfer.MSG_UPLOAD_CAPTURE) {
          const f = parseProtoFields(whole.slice(0, whole.length - 4));
          const rec = parseProtoFields(f[4][0].raw);
          const name = new TextDecoder().decode(Uint8Array.from(rec[2][0].raw));
          const hash = new TextDecoder().decode(Uint8Array.from(rec[1][0].raw));
          const index = LIB.user.length;
          LIB.user.push(cap(name, index, rec[4] ? 'Cloud' : 'You', 'pedal'));
          const enc = (s) => Array.from(new TextEncoder().encode(s));
          const record = [0x08, index, 0x12, enc(name).length, ...enc(name), 0x1A, enc(hash).length, ...enc(hash)];
          notify(buildFrame([0x08, 0x06, 0x18, 0x01, 0x22, record.length, ...record], NanoTransfer.MSG_UPLOAD_CAPTURE_REPLY));
        } else if (t === NanoTransfer.MSG_PREVIEW_CAPTURE) previewReply(whole.slice(0, whole.length - 4));
        else if (t === NanoTransfer.MSG_DOWNLOAD_IR) irDownloadReply(Array.from(whole.slice(0, whole.length - 4)));
        return;
      }
      const type = frameType(bytes);
      // State and metadata reads get no reply here; pretend they completed so the
      // core's "one read at a time" guard doesn't block later requests.
      if (state.stateMode === 'current' || state.stateMode === 'metadata') setTimeout(() => { if (state.stateMode !== 'library') state.stateMode = 'idle'; }, 20);
      // A current-state read (1 {1:3 3:1 4:1 5:1}) completes like the core's parse would end it: the preset load is
      // over and the read counts (pro/live-sync.js). Test hook: hooks.dropStateReads leaves it unanswered.
      const withLists = type === 1 && bytes.length === 8 && state.stateMode === 'current';   // the lists asked for too (fxReads.needsLists)
      const stateAsked = withLists || (type === 1 && bytes[4] === 0x18 && bytes[5] === 0x01);
      if (type === 1 && !stateAsked) setTimeout(() => fxReads.answered('lists'), 20);
      if (stateAsked && hooks.dropStateReads) unanswered++;
      else if (stateAsked) {
        const screenThen = screenOpen;   // the answer tells what was when it was asked for, however late it comes
        setTimeout(() => {
          if (state.stateMode === 'current') state.stateMode = 'idle';
          state.protocol.presetLoad = false;
          if (moved.current) { state.selectedPreset = moved.current; moved.current = 0; }   // field 13
          if (refused && refused.stays && state.selectedPreset === refused.preset) state.selectedPreset = refused.stays;
          applyStateDump();   // the footswitches
          if (audition.capture) {   // the dump's capture, as the core's parse sets it
            if (!audition.presetCapture) audition.presetCapture = { ...state.currentCapture };
            state.currentCapture = { name: audition.capture, id: '', inBank: [...state.captureNames.values()].some(n => sameName(n, audition.capture)) };
          } else if (audition.presetCapture) { state.currentCapture = audition.presetCapture; audition.presetCapture = null; }
          if (!hooks.keepMissing) for (; unanswered; unanswered--) if (fxReads.kinds.state.asked.length > (withLists ? 0 : 1)) { fxReads.kinds.state.asked.shift(); fxReads.owed--; }
          fxReads.answered(withLists ? 'lists' : 'state');
          fxStateRead();
          NanoLive.noteStateRead({ tempo: false });
          if (fwAtLeast23()) reportTempo(screenThen);   // 55 / 56 / 61, as the pedal's dump carries them
          else tempoFromDump(parseProtoFields([0xC5, 0x03, ...float32LE(tempoBuf)]));   // 56: the stored one
          render();
        }, hooks.stateDelay || 20);
      }
      const turned = fxReads.switchOf(bytes);
      if (turned) fx.on[turned.key] = turned.on;
      if (type === 137) { const key = FX_BLOCK_KEYS[bytes[5]]; fx.reads.push(key); if (!fx.on[key]) fx.bad.push(key); }
      // The cab's level and filters (95 → 96 { 8: { 1–3: floats 0–1 } }). Test hook: hooks.cabReplies { slot: [dB, Hz, Hz] }.
      const cabValues = type === 95 && hooks.cabReplies && hooks.cabReplies[bytes[5] + 1];
      if (cabValues) {
        const [db, hp, lp] = cabValues;
        notify(buildFrame([0x08, 0x06, 0x18, 0x01, 0x42, 15, 0x0D, ...float32LE(cabIRLevelDbToNormalized(db)),
          0x15, ...float32LE(cabIRRangeToNormalized(hp, 20, 800, 1.68)), 0x1D, ...float32LE(cabIRRangeToNormalized(lp, 1000, 20000, 1.68))], 96));
      }
      // The metadata read (1 {1:3}): the preset list as the pedal now has it (after a move: in the new order). Test hook:
      // hooks.dropListReads leaves it unanswered.
      if (type === 1 && bytes.length === 8 && bytes[4] === 0x01 && !hooks.dropListReads) {
        setTimeout(() => {
          reportLists();
          if (state.stateMode === 'metadata') state.stateMode = 'idle';
          render();
        }, 20);
      }
      if (type === MSG.SetPresetSlotsRequest) {
        // Field 4 = -1 (parsed as a huge number): a footswitch assignment, not a preset change. Keep the slots
        // the next state dump reports, and ack like the pedal did in the trace (31, then 30 via onC305).
        const f = framePayloadFields(bytes);
        const v = (n) => (f[n] && f[n][0] ? f[n][0].value : -1);
        if (v(4) > 63) {
          if (!hooks.ignoreAssign) FS_FIELDS.forEach(([key, n]) => { if (v(n) >= 0 && v(n) < 64) fsSlots[key] = v(n); });
          // The pedal drops the unsaved edits and is back on the stored preset. Test hooks: hooks.dropAssignReplies (no
          // answer), hooks.ignoreAssign (not taken either).
          for (const k of FX_BLOCK_KEYS) fx.on[k] = storedOn(state.selectedPreset, k);
          if (!hooks.dropAssignReplies) { notify(buildFrame([0x08, 0x01], 31)); notify(buildFrame([0x08, 0x01, 0x20, 0x01], MSG.SetPresetSlotsResponse)); }
        } else if (v(9) === 2 || v(9) === 3 || (hooks.refusePreset || []).includes(v(4) + 1)) {
          // As NanOS 2.3.0 refuses: type 30 without field 4 (06 C0 08 01 1E 00 00 00), and it stays on its preset.
          // Test hook: hooks.refusePreset [n, …] refuses those presets whatever is sent.
          refused = { preset: v(4) + 1, stays: NanoLive.presetChange && NanoLive.presetChange.from };
          reply(buildFrame([0x08, 0x01], MSG.SetPresetSlotsResponse));
          // Test hook: the pedal holds unsaved edits then, and a later report already says it does not.
          if (hooks.dirtyOnRefuse) { notify(buildFrame([0x08, 0x01, 0x18, 0x01], MSG.PresetDirtyStateChanged)); notify(buildFrame([0x08, 0x01], MSG.PresetDirtyStateChanged)); }
        } else if ((hooks.dropPresetAnswer || []).includes(v(4) + 1)) { refused = null;   // test hook: taken, but the answer gets lost
        } else { refused = null;
          // Test hook hooks.dirtyOnSwitch [n, …]: unsaved edits are reported while the change is out, then "clean" again.
          if ((hooks.dirtyOnSwitch || []).includes(v(4) + 1)) { notify(buildFrame([0x08, 0x01, 0x18, 0x01], MSG.PresetDirtyStateChanged)); notify(buildFrame([0x08, 0x01], MSG.PresetDirtyStateChanged)); }
          reply(buildFrame([0x08, 0x01, 0x20, 0x01], MSG.SetPresetSlotsResponse)); notify(buildFrame([], MSG.PresetDirtyStateChanged)); }
      }
      else if (type === 3) {
        const f = framePayloadFields(bytes);
        const index = f[3] ? f[3][0].value : 0;
        // Test hooks: hooks.saveReply 'refused' (4: 0, nothing stored), 'none' (stored, no answer), 'other' (only for another preset),
        // 'lost' (nothing stored, no answer), 'saveReplyType112Preset1OmitField3' (real-pedal type-112 omitting field 3 for preset 1!).
        const reply4 = (at, ok) => notify(buildFrame([0x08, 0x06, 0x18, at, ...(ok ? [0x20, 0x01] : [])], 4));
        if (hooks.saveReply === 'refused') { reply4(index, false); return; }
        if (hooks.saveReply === 'lost') return;
        if (hooks.saveReply === 'ambiguous_no_store') { notify(buildFrame([0x08, 0x06, 0x20, 0x01], MSG.RenamePresetResponse)); return; }
        presetList[index] = textField(f, 5);
        if (fwAtLeast23()) tempoBuf = tempoRun;
        if (hooks.saveReplyType112Preset1OmitField3 && index === 0) {
          // Exact real-pedal preset 1 type-112 reply with field 3 omitted: 08 C0 08 06 20 01 70 00 00 00
          notify(buildFrame([0x08, 0x06, 0x20, 0x01], MSG.RenamePresetResponse));
        } else if (hooks.saveReply === 'other') reply4((index + 1) % 64, true);
        else if (hooks.saveReply !== 'none') reply4(index, true);
        notify(buildFrame([], MSG.PresetDirtyStateChanged)); }   // saved: clean
      else if (type === TEMPO_MSG && fwAtLeast23()) tempoScreen23(framePayloadFields(bytes));
      else if (type === TEMPO_MSG) {
        const f = framePayloadFields(bytes);
        const scope = f[3] && f[3][0] ? f[3][0].value : 0;
        const bpm = f[5] && f[5][0] ? Math.round(f32(f[5][0].raw)) : null;
        if (bpm !== null) tempoRun = bpm;
        if (bpm !== null && scope === 0) { tempoBuf = bpm; notify(buildFrame([0x18, 0x01], MSG.PresetDirtyStateChanged)); }
        else notify(buildFrame([0x08, 0x01, 0x18, 0x01, 0x2D, ...float32LE(tempoRun)], TEMPO_MSG));   // the echo
      }
      else if (type === MSG.RenamePresetRequest) {
        const f = framePayloadFields(bytes);
        const index = fieldValue(f, 3);
        presetList[index] = textField(f, 4);
        notify(buildFrame([0x18, index, 0x20, 0x01], MSG.RenamePresetResponse));   // via onC305, where the answer is read
      }
      else if (type === MSG_PRESET_MOVE) {
        // 143 { 1: 4, 3: from, 4: to } → 144 { 1: 6, 3: from, 4: to, 5: 1 }: the demo pedal moves the preset (and what
        // it stores for it) by insertion; its current preset and footswitches follow the presets.
        const f = framePayloadFields(bytes);
        const from = f[3] ? f[3][0].value : 0, to = f[4] ? f[4][0].value : 0;
        movePresets(from, to);
        setTimeout(() => notify(buildFrame([0x08, 0x06, 0x18, from, 0x20, to, 0x28, 0x01], MSG_PRESET_MOVE_REPLY)), hooks.moveReplyDelay || 0);   // (test hook)
      }
      else if (type === 50) { const idx = bytes[5]; presetList[idx] = null; setTimeout(() => { notify(buildFrame([0x08, 0x01], 31)); if (!hooks.dropDeleteReply) notify(buildFrame([0x08, 0x06, 0x18, idx, 0x20, 0x01], 51)); }, hooks.deleteReplyDelay || 0); }   // via onC305, where the delete ack is read
      else if (type === MSG.RetrieveExpAssignmentsRequest) {
        // 60 {1:3 3:index} → 64 {1:1 3:2} (meaning unknown, seen in the trace) and 61 {1:1, records at field − 1}.
        if (!hooks.dropExpReply) {
          const n = framePayloadFields(bytes)[3][0].value + 1;
          reply(buildFrame([0x08, 0x01, 0x18, 0x02], 64));
          reply(buildFrame([0x08, 0x01, ...expOf(n).flatMap(([k, raw]) => field(k - 1, raw))], MSG.RetrieveExpAssignmentsResponse));
        }
      } else if (type === MSG.SaveExpAssignmentsRequest) {
        // 62 replaces the whole set → 63 {1:1 3:1} and 115 dirty (clean again when it matches the saved set).
        const f = framePayloadFields(bytes);
        const n = (f[3] ? f[3][0].value : 0) + 1;
        const recs = Object.keys(f).map(Number).filter(k => k !== 3).sort((a, b) => a - b).map(k => [k, Array.from(f[k][0].raw)]);
        expLive.set(n, recs);
        reply(buildFrame([0x08, 0x01, 0x18, 0x01], 63));
        const dirty = JSON.stringify(recs) !== JSON.stringify(expSaved.get(n) || []);
        reply(buildFrame(dirty ? [0x08, 0x01, 0x18, 0x01] : [0x08, 0x01], MSG.PresetDirtyStateChanged));
      }
      else if ([26, 28, 31, 94, 99, 136].includes(type)) {
        // Demo writes model the pedal: edit writes become dirty only through
        // the simulated pedal's authoritative type-115 report (test hook: hooks.quiet115 leaves it out).
        if (!hooks.quiet115) notify(buildFrame([0x08, 0x01, 0x18, 0x01], MSG.PresetDirtyStateChanged));
      }
      else if (type === NanoLive.MSG.DeleteLibraryIRRequest) {
        const f = framePayloadFields(bytes);
        const record = f[4] && f[4][0] ? parseProtoFields(f[4][0].raw) : {};
        const index = record[1] && record[1][0] ? record[1][0].value : -1;
        const removed = LIB.irUser.some(item => item.index === index);
        if (removed) {
          LIB.irUser = LIB.irUser.filter(item => item.index !== index);
          LIB.irUser.forEach((item, nextIndex) => { item.index = nextIndex; });
        }
        notify(buildFrame([0x08, 0x06, 0x18, removed ? 0x01 : 0x00], NanoLive.MSG.DeleteLibraryIRResponse));
      }
      else if (type === MSG.SetCaptureSlotContentRequest) reply(buildFrame([0x18, 0x01], MSG.SetCaptureSlotContentResponse));
      else if (type === MSG.SetCabinetSlotContentRequest) reply(buildFrame([0x18, 0x01], MSG.SetCabinetSlotContentResponse));
      else if (type === MSG.RetrieveLibraryContentRequest) {
        state.stateMode = 'idle';
        state.libraryRx = null;
        state.library = { ...structuredClone(LIB), loaded: true, requested: true };
        render();
      } else if (type === MSG.TunerMode) {
        const f = framePayloadFields(bytes);
        const on = Boolean(f[4] && f[4][0] && f[4][0].value);
        if (on) {
          const fq = f[5] && f[5][0];
          if (fq && fq.wire === 5 && fq.raw.length === 4) {
            const raw = new DataView(Uint8Array.from(fq.raw).buffer).getFloat32(0, true);
            if (Number.isFinite(raw) && raw > 0) tunerFreqHz = Math.max(400, Math.min(480, Math.round(raw)));
          }
          if (f[7] && f[7][0] && f[7][0].wire === 0) tunerMuted = Boolean(f[7][0].value);
        }
        tunerDemo(on);
      } else if (type === NanoTransfer.MSG_PREVIEW_CAPTURE) {
        previewReply(Array.from(bytes.slice(2, bytes.length - 4)));
      } else if (type === NanoTransfer.MSG_DOWNLOAD_IR) {
        irDownloadReply(Array.from(bytes.slice(2, bytes.length - 4)));
      } else if (type === NanoTransfer.MSG_PREVIEW_STOP) {
        // 148 { 2: transaction, 3 or 4: 0 } → 149 { 1: 1, 2: transaction, 3: 1 }. Test hook: answer a refusal (status 0).
        // Test hook: hooks.stopDelay (ms) answers that much later (a slow pedal).
        const f = framePayloadFields(bytes);
        const tx = f[2] && f[2][0] ? f[2][0].value : 0;
        const refused = !!hooks.refuseStop;
        if (!refused && f[3]) audition.capture = '';   // field 3: the capture audition stopped
        const answer = () => notify(buildFrame([0x08, 0x01, 0x10, ...varint(tx), 0x18, refused ? 0x00 : 0x01], NanoTransfer.MSG_PREVIEW_STOP_REPLY));
        if (hooks.stopDelay) setTimeout(answer, hooks.stopDelay); else answer();
      } else if (type === MSG_IR_PREVIEW) {
        // 158 { 3 or 4: { 1: index, 2: name }, 8: 1 } → 159 { 1: 6, 3: 1, 4: { 2: name } } when the item exists.
        const f = framePayloadFields(bytes);
        const rec = f[3] ? f[3][0] : f[4] ? f[4][0] : null;
        const r = rec ? parseProtoFields(rec.raw) : {};
        const list = f[3] ? LIB.irFactory : LIB.irUser;
        const name = textField(r, 2);
        const ok = list.some(x => x.index === (r[1] ? r[1][0].value : 0) && sameName(x.name, name));
        const enc = Array.from(new TextEncoder().encode(name));
        notify(buildFrame([0x08, 0x06, 0x18, ok ? 0x01 : 0x00, 0x22, enc.length + 2, 0x12, enc.length, ...enc], MSG_IR_PREVIEW_REPLY));
      } else if (type === DEV_MSG.ALIVE_REQ || type === DEV_MSG.INFO_REQ || type === DEV_MSG.SETTINGS_REQ || type === DEV_MSG.SET || type === DEV_MSG.CAPTURE_REQ) {
        if (type === DEV_MSG.SETTINGS_REQ && hooks.dropDeviceSettings) return;
        const ans = deviceReply(type, framePayloadFields(bytes));
        if (ans) notify(ans);
      }
    }

    // Device page and capture info, answered the way the pedal did in the 2026-10-09 trace.
    const devStore = { brightness: 153, usbDb: -6, muteInput: false, muteOutput: false };
    const pbStr = (field, text) => { const b = Array.from(new TextEncoder().encode(text)); return [(field << 3) | 2, ...varint(b.length), ...b]; };
    const pbSub = (field, b) => [(field << 3) | 2, ...varint(b.length), ...b];
    const fakeHash = (seed, n) => Array.from({ length: n }, (_, k) => ((seed * 31 + k * 7 + 3) % 16).toString(16)).join('');
    const DEMO_CLOUD_ID = '5D3E0C10-0D00-4A11-8C55-0000000000A5';
    const DEMO_TAGS = { 1: ['Marshall', 'Jubilee', 'Crunch'], 2: ['EVH', '5150', 'High gain'], 3: ['Mesa', 'JP2C', 'Lead'], 4: ['Fender', 'Princeton', 'Clean'] };
    function deviceReply(type, f) {
      const int = (n) => (f[n] && f[n][0] && f[n][0].wire === 0 ? f[n][0].value : 0);
      if (type === DEV_MSG.INFO_REQ) {
        return longFrame([0x08, 0x01, 0x18, 0x01, ...pbStr(4, ''), ...pbStr(5, DEMO_FW), ...pbStr(6, 'NP00XXXXXX'), ...pbStr(7, fakeHash(int(3) % 97, 40))], DEV_MSG.INFO);
      }
      if (type === DEV_MSG.ALIVE_REQ) {
        return longFrame([0x08, 0x03, 0x18, 0x01, ...pbStr(5, DEMO_FW + '+demo'), ...pbStr(6, 'NP00XXXXXX'), ...pbStr(7, 'Neural DSP Nano Cortex')], DEV_MSG.ALIVE);
      }
      if (type === DEV_MSG.SET) {
        if (f[4]) devStore.brightness = int(4);
        if (f[14] && f[14][0].wire === 5) devStore.usbDb = new DataView(Uint8Array.from(f[14][0].raw).buffer).getFloat32(0, true);
        if (f[12]) devStore.muteInput = int(12) !== 0;
        if (f[13] && hooks.delayedPreWriteMute66) {
          // Emit a delayed/stale pre-write type-66 BEFORE type-65 is sent to verify it is ignored!
          const staleVal = hooks.delayedPreWriteMute66 === 'on' ? 1 : 0;
          hooks.delayedPreWriteMute66 = false;
          const staleFrame = longFrame([0x08, 0x01, 0x18, 0x01, ...pbStr(5, 'Neural DSP Nano Cortex'), 0x30, ...varint(devStore.brightness), 0x38, 0x01, 0x40, 0x01,
            0x58, 0x00, 0x60, 0x01, 0x68, 0x81, 0x01, 0x70, 0x01,
            ...(staleVal ? [0x80, 0x01, staleVal] : []),
            0x8D, 0x01, ...float32LE(devStore.usbDb)], DEV_MSG.SETTINGS);
          window.onC305({ target: { value: { buffer: staleFrame.buffer.slice(staleFrame.byteOffset, staleFrame.byteOffset + staleFrame.byteLength) } } });
        }
        if (f[13] && hooks.refuseMuteOutput) return longFrame([0x08, 0x01, 0x18, 0x00], DEV_MSG.SET_ACK);
        if (f[13] && !hooks.ignoreMuteOutput) devStore.muteOutput = int(13) !== 0;
        return longFrame([0x08, 0x01, 0x18, 0x01], DEV_MSG.SET_ACK);
      }
      if (type === DEV_MSG.SETTINGS_REQ) {
        const muteRaw = hooks.muteRawValue !== undefined ? hooks.muteRawValue : (devStore.muteOutput ? 1 : 0);
        return longFrame([0x08, 0x01, 0x18, 0x01, ...pbStr(5, 'Neural DSP Nano Cortex'), 0x30, ...varint(devStore.brightness), 0x38, 0x01, 0x40, 0x01,
          0x58, 0x00, 0x60, 0x01, 0x68, 0x81, 0x01, 0x70, 0x01,
          ...(devStore.muteInput ? [0x78, 0x01] : []), ...(muteRaw ? [0x80, 0x01, muteRaw] : []),
          0x8D, 0x01, ...float32LE(devStore.usbDb)], DEV_MSG.SETTINGS);
      }
      // 17 → 18: the slot's capture, with the library's author and kind when the library has it by name.
      const slot = int(3) + 1;
      const name = state.captureNames.get(slot) || ('Capture ' + slot);
      const lib = [...LIB.factory, ...LIB.user].find(x => sameName(x.name, name));
      const bass = /SVT|B7K|Bass/i.test(name);
      const author = lib ? lib.author : 'Neural DSP';
      const kind = lib ? lib.type : ['amp_head', 'combo', 'amp_head', 'combo', 'pedal'][slot % 5];
      const instrument = lib ? lib.instrument : bass ? 'bass' : 'guitar';
      const tags = DEMO_TAGS[slot] || name.split(/\s+/).filter(w => /[a-z]/i.test(w)).slice(0, 2);
      const hash = fakeHash(slot, 64);
      const by = [...pbStr(1, author), ...pbStr(2, author)];
      const record = [...pbStr(1, hash), ...pbStr(2, name), ...pbSub(4, by), ...pbStr(6, kind), ...tags.flatMap(t => pbStr(7, t)), 0x40, 0x04,
        ...pbStr(10, instrument), 0x58, 0x01, ...pbStr(12, '1')];
      // No description: slot 4 answers an empty one (like the traced reply), slot 2 the text "null". Slot 5's description
      // is just a Cortex Cloud ID (made up; capitals, to show it is matched in any case), as some captures on a real
      // pedal have. (Slot 3 keeps one: docs/images/capture-info.png shows it.)
      const desc = slot === 2 ? 'null' : slot === 4 ? '' : slot === 5 ? DEMO_CLOUD_ID : 'Demo capture in slot ' + slot + '.';
      return longFrame([0x08, 0x06, 0x18, 0x01, ...pbSub(7, by), ...pbStr(8, desc), ...pbStr(9, hash), ...pbStr(10, name),
        ...pbSub(11, record)], DEV_MSG.CAPTURE);
    }
    window.__devDemo = {
      store: devStore,
      emitSettings: () => window.handleTypedMessage(deviceReply(DEV_MSG.SETTINGS_REQ, {})),
    };
    let tunerTimer = null;
    function tunerDemo(on) {
      clearInterval(tunerTimer); tunerTimer = null;
      if (!on) return;
      let t = 0;
      tunerTimer = setInterval(() => {
        t += 0.12;
        const cents = 18 * Math.sin(t) + 4 * Math.sin(t * 3.7);
        const note = 'E';
        handleTunerMetering(buildFrame([0x22, note.length, ...new TextEncoder().encode(note), 0x2D, ...float32LE(cents), 0x38, Math.abs(cents) < 2 ? 1 : 0], MSG.TunerMetering));
      }, 120);
    }

    function snapshot() {
      return JSON.stringify({
        blocks: Object.fromEntries(Object.entries(state.blocks).map(([k, b]) => [k, { model: b.model, on: b.on, params: b.params }])),
        capture: { on: state.capture.on, slot: activeCaptureSlot() || state.capture.lastActiveSlot || 1, vol: state.captureVolumeDb || 0,
          lib: state.capture.fromLibrary ? state.currentCapture.name : '' },
        cab: { on: state.cabIR.on, slot: activeIRSlot() || state.cabIR.lastActiveSlot || 1, lib: state.cabIR.fromLibrary ? state.currentIR.shortName : '', mic: state.cabIR.mic, pos: state.cabIR.position,
          level: state.cabIR.levelDb, hp: state.cabIR.highPassHz, lp: state.cabIR.lowPassHz },
        amp: { ...state.amp },
        gate: { on: state.gate.on, raw: NanoLive.gate.raw },
        tempo: tempoBuf,
      });
    }
    function applySnapshot(json) {
      const s = JSON.parse(json);
      for (const [k, v] of Object.entries(s.blocks)) Object.assign(state.blocks[k], { model: v.model, on: v.on, params: v.params });
      if (s.capture.lib) pickLibraryCapture(s.capture.lib); else pickCapture(s.capture.slot);
      state.capture.on = s.capture.on; state.captureVolumeDb = s.capture.vol;
      if (s.cab.lib) pickLibraryIR(s.cab.lib); else pickIR(s.cab.slot);
      Object.assign(state.cabIR, { on: s.cab.on, mic: s.cab.mic, position: s.cab.pos, levelDb: s.cab.level, highPassHz: s.cab.hp, lowPassHz: s.cab.lp });
      Object.assign(state.amp, s.amp);
      state.gate.on = s.gate.on; NanoLive.gate.setRaw(s.gate.raw);
      tempoBuf = s.tempo || 120;
    }
    function storedOn(n, key) {   // whether the preset was stored with that effect on
      if (saved.has(n)) return JSON.parse(saved.get(n)).blocks[key].on;
      const p = origin[n - 1] <= 24 ? PRESETS[(origin[n - 1] - 1) % PRESETS.length].fx[key] : null;
      return Boolean(p && p[1]);
    }
    function fromPreset(n) {
      const p = PRESETS[(n - 1) % PRESETS.length];
      const [gain, bass, mid, treble, level] = p.amp;
      Object.assign(state.amp, { gain, bass, mid, treble, level });
      for (const k of FX_BLOCK_KEYS) {
        const b = state.blocks[k];
        const want = p.fx[k];
        const m = want && b.models.find(x => x.name === want[0]);
        b.model = m ? m.name : 'None';
        b.params = m ? structuredClone(m.params) : [];
        b.on = m ? want[1] : false;
        // nudge defaults so knobs aren't all identical
        b.params.forEach((q, i) => {
          if (q.meta && q.meta.kind === 'range') {
            const t = ((n * 7 + i * 13) % 10) / 10;
            q.value = roundToStep(q.meta.min + (0.25 + t * 0.5) * (q.meta.max - q.meta.min), q.meta.step || 0.1);
          }
        });
      }
      // Presets 11-20 and 21-24 repeat the first ten sounds on other capture slots, so a slot usage scan
      // finds used and free slots; 'Fuzz Wall' and 'Tremolo Surf' play a capture / cab straight from the library.
      if (p.libCapture) pickLibraryCapture(p.libCapture); else pickCapture(p.capture + 6 * Math.floor((n - 1) / 10));
      state.captureVolumeDb = n % 3 === 0 ? -2.5 : 0;
      if (p.libCab) pickLibraryIR(p.libCab); else pickIR(p.ir);
      Object.assign(state.cabIR, { mic: p.libCab ? 'Dynamic 57' : IRS[p.ir - 1].split('/')[1], position: (n % 6) + 1, levelDb: 0, highPassHz: 80, lowPassHz: 9000 });
      state.gate.on = p.gate[0]; NanoLive.gate.setPercent(p.gate[1]);
      tempoBuf = TEMPOS[(n - 1) % TEMPOS.length];
    }
    function pickCapture(i) {
      state.capture.on = true; state.capture.selectedSlot = i; state.capture.lastActiveSlot = i; state.capture.fromLibrary = false;
      state.currentCapture = { name: state.captureNames.get(i), id: '', inBank: true };
    }
    function pickLibraryCapture(name) {   // what the pedal reports as capture position 6
      Object.assign(state.capture, { on: true, selectedSlot: null, lastActiveSlot: null, fromLibrary: true });
      state.currentCapture = { name, id: '', inBank: false };
    }
    let activeIrSlot = 0;
    function pickLibraryIR(name) {        // cab slot 6
      activeIrSlot = 0;
      Object.assign(state.cabIR, { on: true, selectedSlot: null, fromLibrary: true });
      state.currentIR = { shortName: name, fullName: 'Factory/Dynamic 57/' + name, inBank: false };
      state.cabIR.libraryIndex = 4;
    }
    function pickIR(i) {
      activeIrSlot = Number(i) || 0;
      state.cabIR.on = true; state.cabIR.selectedSlot = i; state.cabIR.lastActiveSlot = i; state.cabIR.fromLibrary = false;
      state.currentIR = { shortName: state.irNames.get(i), fullName: FULL_IR(i), inBank: true, slot: i };
      state.cabIR.mic = IRS[i - 1].split('/')[1];
      state.cabIR.libraryIndex = i + 2; // where the (demo) pedal's library keeps this cab
    }
    function load(n) {
      if (!running || (refused && refused.preset === n)) return;
      audition.capture = ''; audition.presetCapture = null;
      if (saved.has(n)) applySnapshot(saved.get(n)); else if (origin[n - 1] <= 24) fromPreset(origin[n - 1]); else blank();
      for (const k of FX_BLOCK_KEYS) { fx.on[k] = state.blocks[k].on; delete fxReads.at[k]; fxReads.off[k] = !fx.on[k]; }
      reportFxModels();
      applyStateDump();
      emitTempo();
      expLive.delete(n);   // a (re)load drops unsaved expression edits, like every other edit
      state.presetDirty = false;   // and the pedal reports the freshly loaded preset clean
      beginExpressionBoundary();
      render();
      followExp(true);
    }
    function blank() {
      for (const k of FX_BLOCK_KEYS) Object.assign(state.blocks[k], { model: 'None', on: false, params: [] });
      pickCapture(1); pickIR(1);
      Object.assign(state.amp, { gain: 128, bass: 128, mid: 128, treble: 128, level: 128 });
      tempoBuf = 120;
    }
    function start() {
      running = true;
      ui.demo = true;
      ui.connectError = '';
      CAPTURES.forEach((c, i) => state.captureNames.set(i + 1, c));
      IRS.forEach((_, i) => state.irNames.set(i + 1, IR_NAME(i + 1)));
      presetList = Array.from({ length: 64 }, (_, i) => (i < 24 ? PRESETS[i % PRESETS.length].name + (i > 9 ? ' ' + Math.ceil((i + 1) / 10) : '') : null));
      reportLists();
      // Test hook: hooks.writeDelay (ms) keeps each write in flight that long.
      // hooks.refuseWrite: a write whose label starts with it fails.
      state.c304 = { writeValueWithResponse: async (bytes) => { if (hooks.refuseWrite && (window.__ui.logs.at(-1) || { text: '' }).text.startsWith('TX ' + hooks.refuseWrite)) throw new Error('refused by the test'); onWrite(bytes); if (hooks.writeDelay) await new Promise(r => setTimeout(r, hooks.writeDelay)); } };
      state.firmware = DEMO_FW;
      origWait = window.waitForPresetState;
      window.waitForPresetState = async () => true; // no state read-back without a pedal
      state.connected = true;
      state.selectedPreset = 2;
      NanoLive.presetKnown();
      fromPreset(2);
      for (const k of FX_BLOCK_KEYS) fx.on[k] = state.blocks[k].on;
      fxReads.connected(); unanswered = 0;
      fxReads.asked = fxReads.change; fxReads.askedAt = ++fxReads.tick;
      fxStateRead();
      reportFxModels();
      applyStateDump();
      window.setStatus('Connected', true);
      emitTempo();
      followExp(true);
      window.log('Demo mode: writes are logged here but not sent anywhere.');
      state.presetDirty = false;
      beginExpressionBoundary();
      toast('Demo data loaded. Nothing is sent to a pedal.');
      render();
      scrollPresetIntoView();
    }
    function stop() {
      running = false;
      ui.demo = false;
      screenOpen = false;
      audition.capture = ''; audition.presetCapture = null;
      state.c304 = null; state.connected = false; state.protocol.metadataLoaded = false;
      forgetPedal();
      if (origWait) window.waitForPresetState = origWait;
      tunerDemo(false);
      if (state.tuner.open) closeTuner(false);
      blank();
      state.presetDirty = false;
      beginExpressionBoundary();
      window.setStatus('Disconnected');
      render();
    }
    const store = (n) => { saved.set(n, snapshot()); expSaved.set(n, expOf(state.selectedPreset)); expLive.delete(n); };
    const erase = (n) => { saved.delete(n); expSaved.delete(n); expLive.delete(n); };
    const forget = (n) => { saved.delete(n); expSaved.delete(n); expLive.delete(n); };   // for the test: the preset as it came
    return { start, stop, load, store, erase, forget, fx, pickCapture, pickIR, currentIRSlot: () => activeIrSlot, stateDump, hooks, get running() { return running; }, get tempo() { return { buf: tempoBuf, run: tempoRun }; },
      reportTempo: () => { state.stateAskedAt = scr.readSince = Date.now(); reportTempo(); },   // a whole read: asked for and answered
      setScreen: (open) => { screenOpen = Boolean(open); }, get pedalTempo() { return { open: screenOpen, global: Boolean(hooks.globalTempo), globalTempo, clock: Boolean(hooks.midiClock), now: tempoNow(), metro: pedalMetro }; } };
  })();
  window.__demo = demo;

  // ------------------------------------------------------------------ AI assistants (pro/agent.js)
  // The one internal object the assistants' facade uses: the same functions the controls call, so every write goes
  // through the real packet builders (and demo mode answers them). Nothing here runs code or sends raw packets.
  function setStageOn(key, on) {   // the bypass switch, set to a value instead of toggled (toggleStage)
    on = Boolean(on);
    if (stageEnabled(key) === on) return Promise.resolve(true);   // nothing to send
    setStageEnabled(key, on);
    noteExpressionLocalOverride(key, 'bypass', on);
    queueStageEnabled(key, on);
    render();
    return ui.bypassWriteChain;   // settles once the switch's write (and its read-back) is done
  }
  function pickCaptureSlot(i) { if (presetUnreadRefuses()) return Promise.resolve(false); const w = setCapture(i); if (ui.demo) demo.pickCapture(i); render(); return w; }   // a capture slot button
  function pickCabSlot(i) {   // an IR slot button
    if (presetUnreadRefuses()) return Promise.resolve(false);
    const name = state.irNames.get(i) || ('IR ' + i);
    Object.assign(state.currentIR, { shortName: name, fullName: name, inBank: true, slot: i });
    const w = selectCabIRSlot(i);
    if (ui.demo) demo.pickIR(i);
    render();
    return w;
  }
  window.__nanoAgentUI = Object.freeze({
    ui, demo, irAudition, FOOTSWITCHES, CAB_MICS, STAGES, presetUnknownWhy,
    presetName, presetEmpty, pedalUnread, footswitchesUnread, usageKnown, activeCaptureSlot, activeIRSlot, selectedIRIsFactory, captureSlotCount, irSlotCount,
    isDirtyNow, stageEnabled, sameName, auditioning, irAuditioning, fwAtLeast23, clampTempo,
    trackEditWrites, setStageOn, pickCaptureSlot, pickCabSlot, chooseModel, noteExpressionLocalOverride,
    // True once the pedal took the tempo (≥ 2.3 its screen opens first), or when it already had it.
    setTempo: async (bpm) => {
      const edits = NanoLive.edits, asked = Date.now();
      if (!NanoLive.presetSettled()) return false;   // the tempo here is not the pedal's
      if (bpm === state.presetTempo && tempo.live === null && !edits.open('tempo')) return true;
      tempoCommit(bpm);
      await waitUntil(() => !edits.pending('tempo'), 3000);
      return !edits.open('tempo') && edits.get('tempo').takenAt >= asked;
    },
    // The pedal's tempo range (NanOS 2.3+: 40–240 with decimals; before: 30–300 whole BPM), and whether an external
    // MIDI clock sets the tempo (then the pedal ignores tempo writes).
    tempoRange: () => (tempo23() ? { min: METRO_BPM[0], max: METRO_BPM[1], decimals: true } : { min: 30, max: 300, decimals: false }),
    tempoLocked: () => Boolean(tempo23() && scr.extClock),
    presetUnknownRefuses,
    cabTone, currentSound, stillOn, recoverEdits,
    goToPreset, discardNow, doSave, doSaveAs, doRename, assignFootswitch,
    ensureLibrary, loadFromLibrary, scanUsage, startIRPreview, stopIRPreview, stopCapturePreview,
    receivePreview, receiveCapture,
    ensurePresetFormat, buildPedalSnapshot, exportCurrentPresetData, runAgentImport,
    stageColor, setViewTab, getViewTab: () => ui.viewTab || 'editor', canSendToPedal, sendLibraryPresetToPedal,
    openCloudCapture: (id) => (openCloudCapture ? openCloudCapture(id) : false),
    hasCloudCaptureOpener: () => Boolean(openCloudCapture),
    onRender: (fn) => { if (typeof fn === 'function') renderListeners.push(fn); },
    doBackupPedal,
    doRestoreFromBackup,
    modal, toast, render, el, keyLabel, openLink, linkEl, toggleSwitch, setRow, setNote,
    openSettings, addSettingsPage: (page) => { settingsPages.push(page); }, addGeneralRows: (fn) => { generalRows.push(fn); },
    log: (line) => log(line),
  });

  // ------------------------------------------------------------------ boot
  // index.html writes shortcuts the Mac way; show Ctrl+… on Windows and Linux.
  for (const n of document.querySelectorAll('[title]')) n.title = keyLabel(n.title);
  for (const n of document.querySelectorAll('kbd')) n.textContent = keyLabel(n.textContent);
  applyDevTools();
  render();
  void refreshBackupRecoveryBanner();
  void refreshRestoreRecoveryBanner();
  if (devTools && pref.get('drawerAtLaunch', false)) toggleDrawer();
  if (shellBridge) shellBridge.setAccent(pref.get('accent', ACCENTS[0].hex), pref.get('dockFollowsAccent', true)).catch(() => {});
  if (shellBridge && shellBridge.setDevTools) shellBridge.setDevTools(devTools).catch(() => {});   // the menu follows the page's setting
  // A freshly (re)loaded editor runs no preview: tell the Cloud toolbar, which may still show Stop Preview.
  pushPreviewState();
  // Outermost notification handler (installed last; connectAll() attaches whatever window.onC305 is): every layer
  // below, upstream's included, gets a value whose buffer holds exactly the notification.
  window.onC305 = NanoLive.withExactBytes(window.onC305);
  const startDemo = !navigator.bluetooth || window.__FORCE_DEMO || /[?&]demo\b/.test(location.search);
  // Reconnect at launch: the shell grants the user gesture requestDevice() needs and picks the remembered pedal.
  window.__autoConnect = () => { window.__autoConnect = null; ble.autoWhy = 'launch'; ble.next = { auto: true }; return doConnect(); };
  // Sleep and wake (src/main.js, powerMonitor): before the computer sleeps the page disconnects cleanly, so no link is
  // left for macOS to hold; on wake it reconnects the remembered pedal the way the launch reconnect does (an auto scan)
  // whenever it was connected before the sleep. That is not the "Reconnect … at launch" setting, which stays launch-only
  // (the native edition reconnects after any dropped link, wake included). main runs __systemResume with a user gesture
  // (requestDevice() needs one) and says whether a pedal is remembered (the auto scan takes only that one).
  window.__systemSuspend = () => {
    ble.wakeReconnect = false;
    if (ui.demo || !state.connected) return false;
    ble.wakeReconnect = true;
    log('The computer is going to sleep: disconnecting from the pedal.');
    disconnect();
    return true;
  };
  window.__systemResume = (opts = {}) => {
    const was = ble.wakeReconnect;
    ble.wakeReconnect = false;
    if (!was || ui.demo || state.connected || ui.connecting) return false;
    if (!(opts && opts.pedal)) { log('The computer woke up. Click Connect to reconnect to the pedal.'); return false; }
    log('The computer woke up: reconnecting to the remembered pedal.');
    ble.autoWhy = 'wake';
    ble.next = { auto: true };
    doConnect();
    return true;
  };
  if (startDemo) demo.start();
  else if (shellBridge && pref.get('autoConnect', false)) shellBridge.autoConnect().catch(() => {});
})();
