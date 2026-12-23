// Nano Cortex Editor — live sync with the pedal (from #14 by @itsbreaded).
// Keeps the editor in step with what changes on the pedal itself: amp and effect knobs, footswitch bypasses and the
// expression pedal. None of this is in the upstream editor, and editor/index.html stays verbatim, so it lives here:
// core-level code that only uses core.js globals and overrides core functions through `window`, the way pro/ui.js
// does (a top-level function in core.js calls another by its global name, so the override is what runs).
// Loaded after core.js and before transfer.js and ui.js; pro/ui.js plugs its UI rules in through NanoLive.hooks.
// Protocol notes: docs/INVESTIGATION.md §12.
(() => {
  'use strict';

  // Message types upstream's MSG table doesn't name.
  const LIVE_MSG = Object.freeze({
    ControlChanged: 26,           // {1:1 3:control 4:raw 0–255 6:1}: amp, capture volume or gate reduction moved
    DeviceStateChanged: 31,       // {1:1}: something changed; {1:1 3:enable slot 4:0 on / 1 off}: an FX block switched
    ExpressionPosition: 64,       // {1:1 3:2 4:position 0–255}; at the heel field 4 is left out (protobuf zero)
    CabParamChanged: 94,          // a cab parameter moved; no field says which, so the state is read again
    FXParamChanged: 99,           // {1:1 3:FX slot 0–4 4:parameter 5:raw 0–255 as float32}
    DeleteLibraryIRRequest: 82,
    DeleteLibraryIRResponse: 83,
  });

  // pro/ui.js fills these in.
  const hooks = {
    answerMs: 3000,                                // the pedal answers a preset change at once; after this long it won't
    editsPending: () => false,                     // edits on screen the pedal has not reported as unsaved yet
    presetHeld: (_text) => {},                     // a preset change was not sent after all
    keepLocalBypass: (_key, _enabled) => false,   // a bypass click the pedal hasn't confirmed yet wins over an older report
    expressionMoved: () => {},                     // the pedal moved: local edits of expression targets give way
    afterExpression: () => false,                  // re-apply local edits after a position was applied; true = changed
    stateRead: () => {},                           // a current-state read completed
    presetRefused: (_text) => {},                  // the pedal did not take a preset change
    unread: () => {},                              // a preset was chosen before the first state of this connection was read
    readMissing: () => {},                         // a preset's state has not come for readLateMs: the read got lost
    readLateMs: 7000,
    positions: () => {},                           // where the presets are became unknown, or known again
    moved: () => {},                               // a preset move goes out: the loaded preset may get another number
    moving: () => false,                           // a preset move runs: it reads the list itself
    listMissing: () => {},                         // the list did not come back after a change
    listQuietMs: 4000,
    beforeSave: async (_sound) => '',              // right before a save goes out: '' or why it must not
    editFailed: (_key) => {},                      // the pedal did not take an edit: nothing local may keep it on screen
  };

  const field = (fields, n) => fields[n] && fields[n][0];
  const varintOr = (fields, n, fallback) => { const e = field(fields, n); return e && e.wire === 0 ? e.value : fallback; };

  // ------------------------------------------------------------------ exact notification bytes
  // Upstream's onC305 (and wrappers that copy it) read `event.target.value.buffer` whole. A Web Bluetooth DataView
  // may be a window into a larger buffer, so the outermost handler hands every layer a value whose buffer holds
  // exactly the notification (pro/ui.js installs it last).
  function exactBytes(event) {
    const v = event && event.target && event.target.value;
    if (!v || !v.buffer) return null;
    const offset = v.byteOffset || 0;
    const length = typeof v.byteLength === 'number' ? v.byteLength : v.buffer.byteLength - offset;
    return new Uint8Array(v.buffer, offset, length);
  }
  function withExactBytes(handler) {
    return function (event, ...rest) {
      const v = event && event.target && event.target.value;
      if (v && v.buffer) {
        const bytes = exactBytes(event);
        if (bytes.byteOffset !== 0 || bytes.byteLength !== v.buffer.byteLength) {
          event = { target: { value: new DataView(bytes.slice().buffer) } };
        }
      }
      return handler.call(this, event, ...rest);
    };
  }

  // ------------------------------------------------------------------ gate amount
  // The pedal holds the gate's Reduction as one byte. This editor knows 108–208 as 0–100 %, but the official app has
  // written lower values (docs/TRACE-2026-10-09.md §2.12: 53–82), so the true scale is open until it is measured on a
  // pedal. A byte outside the known range is kept as it is and is never turned into a percentage: `percent` is null
  // then, `raw` the byte, and the knob only rests at the nearer end. Every write to the amount goes through here, so
  // the percentage of an earlier preset can't stay behind.
  const GATE_RAW_MIN = 108, GATE_RAW_MAX = 208;
  let gateExactRaw = null;
  const gate = {
    get percent() { return state.gate.outside ? null : Number(state.gate.params[0].value); },
    get raw() { return state.gate.outside ? state.gate.outside.raw : Math.round(Number(state.gate.params[0].value)) + GATE_RAW_MIN; },
    get exactRaw() { return gateExactRaw; },
    get rawRounded() { return gateExactRaw !== null && Math.abs(gateExactRaw - Math.round(gateExactRaw)) > 1e-3; },
    // What the pedal reported: a byte, or null when it could not be read. True when the amount changed.
    setRaw(raw, exact = raw) {
      gateExactRaw = exact === null || exact === undefined ? null : Number(exact);
      const known = raw !== null && raw >= GATE_RAW_MIN && raw <= GATE_RAW_MAX;
      if (known) return gate.setPercent(raw - GATE_RAW_MIN, gateExactRaw);
      if (state.gate.outside && state.gate.outside.raw === raw) return false;
      state.gate.outside = { raw };
      state.gate.params[0].value = raw !== null && raw > GATE_RAW_MAX ? 100 : 0;
      return true;
    },
    // An amount this editor chose (or the expression pedal's position in its assigned range), 0–100 %.
    setPercent(value, exact = Math.round(Number(value)) + GATE_RAW_MIN) {
      gateExactRaw = exact === null || exact === undefined ? null : Number(exact);
      if (!state.gate.outside && state.gate.params[0].value === value) return false;
      state.gate.outside = null;
      state.gate.params[0].value = value;
      return true;
    },
    // Field 53 of a state dump, a float holding raw / 255. Protobuf leaves a zero out and writes fields in order, so a
    // missing field 53 is 0 when a later field is there; otherwise the dump ended early and the amount is unknown.
    setFromDump(fields) {
      const entry = field(fields, 53);
      if (!entry) return gate.setRaw(Object.keys(fields).some(n => Number(n) > 53) ? 0 : null);
      const v = fixed32(entry);
      if (v === null) return gate.setRaw(null, null);
      const scaled = v * 255;
      return gate.setRaw(Math.round(scaled), scaled);
    },
  };

  // ------------------------------------------------------------------ which preset the values belong to
  // From the moment a preset change starts (here or on the pedal) until its state has been read, the amounts in `state`
  // are the old preset's. `presetToken` is a number that grows with every load, so an edit begun before one can tell that
  // it is late; null before the first read of a connection, when nothing is known. `presetSettled` is false until a read
  // that was asked for after the change has completed.
  let presetLoads = 1, known = false, loadedPreset = 0, selecting = 0, pedalChanged = false;
  let awaited = { load: true, asked: false };
  const presetToken = () => (known ? presetLoads : null);
  // A read can get lost. The user is told after a while; Refresh asks the pedal again.
  let lateTimer = null, readLate = false;
  function expectRead() {
    clearTimeout(lateTimer);
    readLate = false;
    lateTimer = setTimeout(() => {
      if (!state.connected || presetSettled()) return;
      if (state.stateMode === 'metadata') { expectRead(); return; }   // still reading the lists; the state comes after them
      readLate = true;
      hooks.readMissing();
    }, hooks.readLateMs);
  }
  const presetSettled = () => state.connected && !awaited.load && !(state.stateMode === 'metadata' && !state.protocol.metadataLoaded);
  const noteLoadStarted = () => { presetLoads++; awaited = { load: true, asked: false }; loadedPreset = state.selectedPreset; expectRead(); };
  // The loaded preset is about to be loaded again (it is deleted): it counts as a load from here on, until a state asked for
  // after this was read. What is still waiting to be written belongs to the sound that goes.
  function loadStarts() { noteLoadStarted(); dropQueuedEdits(); fxReads.change++; }
  const presetKnown = () => { clearTimeout(lateTimer); readLate = false; awaited.load = false; known = true; loadedPreset = state.selectedPreset; };
  // Message types that change the current sound: knobs, slots, bypass, expression, cab, FX, models. (95, next to the
  // cab's 94, only asks for the cab's level and filters: it has to go out as soon as a new preset's state is in.)
  const EDIT_TYPES = new Set([26, 28, 31, 62, 94, 99, 136]);
  const SAVE_TYPE = 3;   // saves the current sound, so it is only right for the sound it was asked for
  const TEMPO_TYPE = 145;   // a frame with field 5 carries a tempo; without it, it only asks or closes the pedal's tempo screen
  function forThisPreset(payload) {
    const type = payload && payload.length >= 6 ? frameType(payload) : null;
    return EDIT_TYPES.has(type) || type === SAVE_TYPE || (type === TEMPO_TYPE && Boolean(framePayloadFields(payload)[5]));
  }
  // Edits and saves still waiting in the queue were made for the preset that is gone. Everything else stays, such as the
  // write that closes the pedal's tempo screen.
  function dropQueuedEdits() {
    for (let i = gattWriteQueue.length - 1; i >= 0; i--) {
      if (!forThisPreset(gattWriteQueue[i].payload)) continue;
      const [job] = gattWriteQueue.splice(i, 1);
      log('Not sent, the preset changed: ' + job.label);
      job.waiters.forEach(resolve => resolve(false));
    }
  }

  // ------------------------------------------------------------------ edits
  // One record per edit, named after what it changes: it opens when the edit shows on screen and closes when the pedal has
  // taken it or the preset changed. Save, "Save changes to …?" and the assistants' answers all ask here, so none of them
  // has to know the timers and queues an edit passes through. Every edit write keeps its own record (`write`); an edit that
  // is sent later (a knob that still settles, a tempo step, a switch behind another one) opens one first with `begin`.
  // A write the pedal did not take leaves the record `failed`: the screen shows what the pedal doesn't have, until the same
  // thing is written again or the pedal has reported it (`seen`).
  // (A tempo frame is an edit only with a tempo in it, and not when it opens the tempo screen or plays the tempo live.)
  function editKey(payload, coalesceKey) {
    const type = payload && payload.length >= 6 ? frameType(payload) : null;
    if (type !== TEMPO_TYPE && !EDIT_TYPES.has(type)) return null;
    const f = framePayloadFields(payload), n = (i) => varintOr(f, i, 0);
    if (type === TEMPO_TYPE) return f[5] && coalesceKey !== 'tempo23-open' && coalesceKey !== 'tempo-live' ? 'tempo' : null;
    if (type === 26) return 'control:' + n(3);
    if (type === 28) return n(3) === 3 ? 'cabSlot' : 'captureSlot';
    if (type === 31) return 'switch:' + n(3);
    if (type === 62) return 'expression';
    if (type === 94) return f[5] ? 'cab:level' : f[6] ? 'cab:highPass' : f[7] ? 'cab:lowPass' : 'mic';
    if (type === 99) return 'param:' + n(3) + ':' + n(4);
    return 'model:' + n(3);
  }
  const edits = {
    records: new Map(),
    seq: 0,        // grows with every edit: tells whether a save covers the last one
    failures: 0,   // grows with every failed write
    get(key) {
      let r = edits.records.get(key);
      if (!r || r.token !== presetToken()) { r = { key, token: presetToken(), begun: 0, settle: null, sending: 0, takenAt: 0, failedAt: 0 }; edits.records.set(key, r); }
      return r;
    },
    list: () => [...edits.records.values()].filter((r) => r.token === presetToken() && (r.begun || r.sending || r.failedAt)),
    // On screen, not written yet. `settle` writes it now. Returns a number for `done`, which closes it when nothing was written.
    begin(key, settle = null) { return Object.assign(edits.get(key), { begun: ++edits.seq, settle }).begun; },
    done(key, begun) { const r = edits.get(key); if (begun === undefined || r.begun === begun) r.begun = 0; },
    write(key, written) {
      const r = edits.get(key);
      edits.seq++;
      r.begun = 0;
      r.sending++;
      return written.then((ok) => {
        r.sending--;
        if (ok) { r.failedAt = 0; r.takenAt = Date.now(); } else edits.fail(key, r);
        return ok;
      });
    },
    fail(key, r = edits.get(key)) {
      if (!state.connected || r.token !== presetToken()) return;
      r.failedAt = Date.now();
      edits.failures++;
      hooks.editFailed(key);
    },
    flush() { for (const r of edits.list()) if (r.begun && r.settle) r.settle(); },
    waiting: (key) => edits.list().some((r) => r.key === key && r.begun > 0),
    pending: (key) => edits.list().some((r) => (key === undefined || r.key === key) && (r.begun || r.sending)),
    // A read asked for at `askedAt` can't know this edit: it is still on its way, or the pedal took it later.
    newerThan(askedAt, key) { const r = edits.get(key); return Boolean(r.begun || r.sending || r.takenAt > askedAt); },
    // The pedal reported a value that isn't the one here: turned or switched on it. Nothing is under way for it, but a save
    // that has gone out doesn't cover it.
    movedOnPedal() { edits.seq++; },
    failed: () => edits.list().filter((r) => r.failedAt).map((r) => r.key),
    open: (key) => edits.list().some((r) => key === undefined || r.key === key),
    // The pedal reported it in a read asked for at `askedAt`: a failed edit is off the screen then.
    seen(covers, askedAt = Date.now()) { for (const r of edits.list()) if (r.failedAt && askedAt >= r.failedAt && covers(r.key)) r.failedAt = 0; },
  };
  // When the replies that show what the pedal has were asked for: FX parameters, the expression assignments.
  const PARAM_READ = 137, EXPRESSION_READ = 60;
  const askedAt = {};

  // Nothing that changes or saves the sound goes out while the pedal's preset has not been read: what is on screen is
  // still the last one's. Covers every path, also one that began before the change and writes only now.
  // And until the first state of a connection was read, nothing is known about the pedal: it may be another one, or hold edits
  // made on it meanwhile. The editor is read-only then: only what asks for something goes out (and 30, the answer to a preset
  // change on the pedal). Types from 60000 go to a controller, not to the pedal.
  const ASKS = new Set([1, 17, 30, 46, 60, 65, 76, 91, 95, 137]);
  const coreWrite = window.writeC304;
  window.writeC304 = function (label, payload) {
    const type = payload && payload.length >= 6 ? frameType(payload) : null;
    if (state.connected && !known && !ASKS.has(type) && !(type >= 60000)) {
      log('Not sent, the pedal has not been read yet: ' + label);
      return Promise.resolve(false);
    }
    if (state.connected && !presetSettled() && forThisPreset(payload)) {
      log('Not sent, this preset has not been read yet: ' + label);
      return Promise.resolve(false);
    }
    if (type === SAVE_TYPE) return sendSave([...arguments]);
    if (type === PARAM_READ || type === EXPRESSION_READ) askedAt[type] = Date.now();
    if (type === 1 && payload.length === 8) lists.asked.push(lists.change);
    if (type === 143) lists.moves++;
    if (MOVERS.has(type)) positionsChange();
    if (type === 143) {   // the list alone doesn't tell where the loaded preset is now: a state asked for after this does
      loadStarts();
      hooks.moved();
    }
    const key = editKey(payload, arguments[2]);
    const change = type === MSG.SetPresetSlotsRequest ? sending : null;
    if (change) outgoing.set(payload, change);   // armed when the core puts it on the link (fxReads.mayGo)
    const written = coreWrite.apply(this, arguments);
    if (change) change.written = written;
    return key ? edits.write(key, written) : written;
  };
  // Every save passes here, right before its write: it goes out only for the sound it was asked for (`saveFor`), with no
  // edit left open. An edit made after this point is not in it: `seq` tells.
  let saving = null;
  async function sendSave(args) {
    const mine = saving || { sound: { n: state.selectedPreset, token: presetToken(), failures: edits.failures }, positions: lists.change };
    const elsewhere = varintOr(framePayloadFields(args[1]), 3, 0) + 1 !== mine.sound.n;   // Save as: its preset was picked from the list
    do mine.why = await hooks.beforeSave(mine.sound); while (!mine.why && edits.open());
    if (!mine.why && (presetToken() !== mine.sound.token || !presetSettled())) mine.why = 'The pedal went to another preset, so nothing was saved.';
    if (!mine.why && elsewhere && lists.change !== mine.positions) mine.why = 'The presets changed meanwhile, so nothing was saved.';
    if (mine.why) { log('Not sent: ' + args[0] + '. ' + mine.why); return false; }
    mine.seq = edits.seq;
    if (elsewhere) positionsChange();
    mine.sent = await coreWrite.apply(window, args);
    return mine.sent;
  }
  // Runs a save of `sound` (the preset's number and load, see pro/ui.js). Resolves { sent, why, covers }: whether the pedal
  // has taken the write, why it was held back, and whether nothing was edited since.
  async function saveFor(sound, run) {
    const mine = saving = { sound, sent: false, why: '', seq: 0, positions: lists.change };
    try { await run(); } finally { if (saving === mine) saving = null; }
    return { sent: mine.sent, why: mine.why, covers: () => edits.seq === mine.seq };
  }

  // ------------------------------------------------------------------ where the presets are
  // Which preset is at which number, and which are free, is unknown from the moment something goes out that can change it (a
  // move, a rename, a delete, Save as) until a whole list was read that was asked for after it. The list is read again in the
  // background: the change itself is done without waiting for it, and only what depends on the positions waits.
  const MOVERS = new Set([50, 111, 143]);
  const lists = { change: 0, known: 0, asked: [], heard: 0, reading: false, link: 0, moves: 0, placed: 0 };   // asked: `change` at each request still to be answered; placed: the moves the list on screen has in it
  const positionsKnown = () => lists.known === lists.change;
  function positionsChange() {
    lists.change++;
    hooks.positions();
    if (!lists.reading) void readListAgain(lists.link);
  }
  const coreParseLists = window.parseBufferedFE;
  window.parseBufferedFE = function () {
    const loaded = state.protocol.metadataLoaded, names = state.presetNames;
    const answer = Boolean(parseProtoFields(state.feBytes)[18]), at = answer ? lists.asked.shift() : undefined;   // answers come in order
    if (loaded && !positionsKnown()) state.protocol.metadataLoaded = false;   // the core takes the lists only once
    const result = coreParseLists.apply(this, arguments);
    if (state.presetNames === names) { state.protocol.metadataLoaded = loaded; return result; }   // not the whole lists
    lists.heard++;   // (only whole lists: others that keep coming must not keep the requests going)
    if (positionsKnown()) return result;
    if (at === lists.change) { lists.known = at; lists.placed = lists.moves; hooks.positions(); }
    // Counted for an older request, maybe because an answer got lost: the next ones are asked for until the right one comes.
    else if (!lists.reading) void readListAgain(lists.link);
    return result;
  };
  async function readListAgain(link) {
    lists.reading = true;
    const over = () => !state.connected || lists.link !== link || positionsKnown();
    const free = () => !hooks.moving() && !busy() && !presetLoading() && !state.libraryRx && !state.saveBusy;
    for (let tries = 0; tries < 2;) {
      const before = lists.change + '/' + lists.heard;
      // (An answer still on its way is waited for, one that got lost is not.)
      if (!(await waitUntil(() => over() || (free() && (!fxReads.kinds.state.asked.length || fxReads.overdue('state')) && (!fxReads.kinds.lists.asked.length || fxReads.overdue('lists'))), 30000)) || over()) break;
      if (!state.protocol.metadataLoaded) break;   // no list at all: Refresh, or whoever asked for it, reads it
      state.stateMode = 'lists';
      state.feBytes = [];
      const asked = Date.now();
      await writeC304('Preset list request', new Uint8Array([0x06, 0xC0, 0x08, 0x03, 0x01, 0x00, 0x00, 0x00]));
      await waitUntil(() => over() || state.stateMode !== 'lists' || Date.now() - Math.max(asked, state.feLastPacketAt || 0) > hooks.listQuietMs, 30000);
      if (lists.link === link && state.stateMode === 'lists') { state.stateMode = 'idle'; state.feBytes = []; }
      // Changed again, or a whole list that was counted for an older request: that was not a try in vain, also when it was the last.
      tries = lists.change + '/' + lists.heard === before ? tries + 1 : 0;
    }
    if (lists.link !== link) return;   // (a new connection begins with lists of its own)
    lists.reading = false;
    if (state.connected && !positionsKnown()) hooks.listMissing();
  }
  const coreRefreshLists = window.refreshLists;
  window.refreshLists = function () {
    if (!positionsKnown()) state.protocol.metadataLoaded = false;
    return coreRefreshLists.apply(this, arguments);
  };

  // Every preset change (29) is answered with type 30: field 4 = 1 means taken. Without it the pedal refused and stays on
  // its preset. Type 30 names no preset, so only one change is out at a time: the next one is sent once the one before it
  // has its answer (and, refused, once that is verified). One without an answer hooks.answerMs after it went out on the
  // link is retired, and no change is sent until a read asked for after that was answered (`desynced`): a late answer
  // would have come before it. A change still to go out is dropped when unsaved edits show up after it was asked for.
  // selectPreset's promise carries its own `change`:
  // answered (resolves true / false; never without an answer), result ('taken' | 'refused' | 'unanswered' | 'unsent',
  // always resolves), refused, why (resolves the text, once refused) and unsafe (unsaved edits may be on the pedal: it
  // said so while the change was out, or nothing confirms where it is). `presetChange` is the latest one sent.
  let presetChange = null, unansweredChanges = [], turn = null;   // turn: the result of the last change asked for
  // Never reset: a run that switches presets compares them with what they were when it started.
  let dirtyReports = 0, unsafeSwitches = 0;
  const noteDirty = () => { if (state.presetDirty) dirtyReports++; };
  const markUnsafe = (change) => { if (!change.unsafe) { change.unsafe = true; unsafeSwitches++; } };
  // Marks a change the pedal reported unsaved edits during: a later clean report does not undo it.
  const checkDirty = (change) => { if (dirtyReports > change.dirtyBase) markUnsafe(change); };

  // What the pedal's answers can be tied to. `order` counts the requests and retirements; `askOrder`: when the oldest
  // request of each kind still to be answered went out. A "certain" answer can only be the one to that request.
  let order = 0, desyncedAt = 0, desynced = false, certainAnswers = 0, readsAtCertain = 0, sending = null;
  const askOrder = { state: 0, lists: 0 }, outgoing = new WeakMap();
  const coreMayGo = fxReads.mayGo;
  fxReads.mayGo = function (payload) {   // the core calls it right before the packet goes out on the link
    const change = outgoing.get(payload);
    if (change && held(change)) { drop(change); return false; }
    const kind = frameType(payload) === 1 ? (payload.length === 8 ? 'lists' : 'state') : null;
    const first = kind && !fxReads.kinds[kind].asked.length;
    const go = coreMayGo.apply(this, arguments);
    if (go && first) askOrder[kind] = ++order;
    if (go && change) arm(change);
    return go;
  };
  const coreAnswered = fxReads.answered;
  fxReads.answered = function (kind = 'state', whole = true) {
    const k = fxReads.kinds[kind], certain = k.asked.length === 1 && k.clean && whole;
    if (certain && desynced && askOrder[kind] > desyncedAt) desynced = false;
    if (certain && kind === 'state') { certainAnswers++; readsAtCertain = stateReads; }
    return coreAnswered.apply(this, arguments);
  };
  const held = (change) => desynced || unsafeSwitches > change.unsafeBase ||
    (!change.consent && (Boolean(state.presetDirty) || dirtyReports > change.reportBase));
  function drop(change) {
    change.held = true;
    unselect(change);
    const text = 'Preset ' + change.preset + ' was not loaded: ' + (desynced ? 'the pedal did not answer the last preset change, so it is being read again. Try once more, or click Refresh.'
      : 'unsaved edits may be on the pedal. Save or discard them, or choose it again.');
    log(text);
    change.settle('unsent');
    hooks.presetHeld(text);
  }
  function arm(change) {
    change.armed = true;
    unansweredChanges.push(change);
    change.timer = setTimeout(() => retire(change, 'no answer (type 30) from the pedal'), hooks.answerMs);
  }
  // It went out, or may have, and has no answer: one can still come, so nothing more is sent until resynchronised.
  function retire(change, why) {
    clearTimeout(change.timer);
    unansweredChanges = unansweredChanges.filter((c) => c !== change);
    log('Preset change to preset ' + change.preset + ': ' + why);
    markUnsafe(change);
    desynced = true;
    desyncedAt = ++order;
    change.settle('unanswered');
    resync();
  }
  // A change that was never sent leaves the pedal where it was: so does the editor, without waiting for the read.
  function unselect(change) {
    if (change.previous === null || state.selectedPreset !== change.preset) return;   // (null: the core was not asked)
    state.selectedPreset = loadedPreset = change.previous;
    renderPresetSelect();
  }

  // Reads the state with no other read out before it; true when the answer can only be the one to this request.
  async function readForSure(timeoutMs = 6000) {
    const link = lists.link, gone = () => !state.connected || lists.link !== link;
    const none = () => !fxReads.kinds.state.asked.length && !fxReads.kinds.lists.asked.length;
    if (!(await waitUntil(() => gone() || (!presetLoading() && state.stateMode === 'idle' && none()), 6000)) || gone()) return false;
    const before = certainAnswers;
    requestCurrentPresetState();
    const ok = await waitUntil(() => gone() || (certainAnswers > before && stateReads > readsAtCertain), timeoutMs);
    if (ok && !gone()) return true;
    if (state.stateMode === 'current' && !state.stateBytes.length) state.stateMode = 'idle';
    return false;
  }
  let resyncing = false;
  async function resync() {
    if (resyncing || !state.connected) return;
    resyncing = true;
    try { await readForSure(); } finally { resyncing = false; }
  }
  function newChange(preset) {
    const change = { preset, from: null, refused: false, unsafe: false, held: false, armed: false, previous: null, why: null, sent: null, written: null, timer: null,
      dirtyBase: 0, reportBase: dirtyReports, unsafeBase: unsafeSwitches,
      consent: Boolean(state.presetDirty) || edits.open() || hooks.editsPending() };   // asked for over edits already there
    change.answered = new Promise((resolve) => { change.answer = resolve; });
    change.result = new Promise((resolve) => { change.settle = resolve; });
    return change;
  }
  function onPresetAnswer(f) {
    const change = unansweredChanges.shift();
    if (!change) return;
    clearTimeout(change.timer);
    change.refused = varintOr(f, 4, 0) !== 1;
    if (change.refused) change.why = whyRefused(change);
    else checkDirty(change);
    change.answer(!change.refused);
    change.settle(change.refused ? 'refused' : 'taken');
  }
  function dropPresetChanges() {
    for (const c of unansweredChanges) { clearTimeout(c.timer); c.settle('unanswered'); }
    unansweredChanges = [];
    presetChange = null;
    turn = null;
    desynced = false;
  }
  async function whyRefused(change) {
    const link = lists.link, gone = () => !state.connected || lists.link !== link;
    // Only a read asked for now says where the pedal is and what it holds: not one already on its way, not the load's own.
    await new Promise((r) => setTimeout(r, 0));
    await change.sent;
    let read = await readForSure();
    // Without certainty the pedal is still read, to show where it is; it counts for nothing.
    if (!read) { markUnsafe(change); read = !gone() && await readCurrentState(6000) && !gone(); }
    const on = read && state.selectedPreset !== change.preset ? state.selectedPreset : 0;
    if (!on || on !== change.from || state.presetDirty) markUnsafe(change);
    checkDirty(change);
    const text = 'The pedal refused to switch to preset ' + change.preset + (on ? '; it is on preset ' + on + '.' : '; the preset it is on could not be read.');
    log('Preset change refused (type 30 without field 4 = 1): requested preset ' + change.preset + ', pedal reports ' + (on ? 'preset ' + on : 'nothing yet'));
    if (state.connected && lists.link === link) hooks.presetRefused(text);
    return text;
  }

  // Nothing of the effects' values counts as read, imported or the pedal's own until it arrives again.
  function forgetFxValues() {
    for (const key of FX_BLOCK_KEYS) {
      const b = state.blocks[key];
      if (!b) continue;
      b.paramsLoaded = false;
      b.paramsFromCache = false;
      b.paramsFreshAt = 0;
      b.paramsFreshByIndex = null;
      b.importedModel = '';
      b.importedPreset = 0;
      for (const p of b.params || []) { delete p.pedalRaw; delete p.pedalValue; }
    }
  }

  const coreSelectPreset = window.selectPreset;
  window.selectPreset = function (preset) {
    if (!state.connected) return coreSelectPreset.apply(this, arguments);
    if (!known) { presetChange = null; hooks.unread(); return Promise.resolve(); }   // it may hold unsaved edits, which a change would drop
    const self = this, args = arguments, link = lists.link, change = newChange(Number(preset)), before = turn;
    const rejected = () => { const none = Promise.resolve(); none.change = change; drop(change); resync(); return none; };
    if (desynced) return rejected();
    // The next change waits for this one's answer, and for what a refusal turns out to have left.
    const mine = turn = change.result.then((r) => (r === 'refused' ? change.why : r)).then(() => {});
    mine.then(() => { if (turn === mine) turn = null; });
    const send = () => {
      noteLoadStarted();   // the core begins the load only once the pedal has taken the write
      selecting++;
      change.from = loadedPreset;
      change.dirtyBase = dirtyReports;
      presetChange = change;
      if (change.preset === state.selectedPreset) forgetFxValues();   // loaded again: what was read or edited is gone
      sending = change;
      change.previous = state.selectedPreset;
      const done = coreSelectPreset.apply(self, args);
      sending = null;
      change.sent = Promise.resolve(done).catch(() => {});
      loadedPreset = state.selectedPreset;   // the core has set it by now
      Promise.resolve(change.written).then((ok) => {
        if (ok || change.held) return;
        if (!change.armed) { unselect(change); change.settle('unsent'); return; }   // it never went out
        if (unansweredChanges.includes(change)) retire(change, 'the Bluetooth write failed');   // the pedal may have it all the same
      });
      return Promise.resolve(done).finally(() => { selecting--; });
    };
    const call = !before ? send() : before.then(() => {
      if (!state.connected || lists.link !== link || !known) { change.settle('unsent'); return; }
      if (held(change)) { drop(change); return; }
      return send();
    });
    call.change = change;
    return call;
  };

  // ------------------------------------------------------------------ state reads
  // The core reads the current preset with one request and a streamed reply (parseBufferedCurrentState). Count the
  // reads that complete, so a caller can wait for "a read that started after X" instead of guessing from timers.
  let stateReads = 0;
  const coreParseState = window.parseBufferedCurrentState;
  window.parseBufferedCurrentState = function () {
    const had = state.stateBytes.length > 0;
    const models = !state.protocol.skipFXModelApply || state.protocol.presetLoad;   // else this read leaves them alone
    const result = coreParseState.apply(this, arguments);
    if (had) noteStateRead({ models, tempo: false });   // (the tempo in it isn't always taken over: tempoFromDump in pro/ui.js)
    return result;
  };
  function noteStateRead({ models = true, tempo = true } = {}) {
    stateReads++;
    noteDirty();
    if (awaited.asked) awaited.load = false;
    if (!awaited.load) {
      if (known && state.selectedPreset !== loadedPreset) { presetLoads++; dropQueuedEdits(); }   // the pedal is on another one than it last said
      presetKnown();
    }
    edits.seen((key) => !/^(param:|cab:|expression)/.test(key) && (models || !/^(model|mic)/.test(key)) && (tempo || key !== 'tempo'), state.stateAskedAt);
    try { hooks.stateRead(); } catch (err) { log('ERROR: state read hook: ' + err.message); }
  }

  // Reads the current preset's state again; true once a read that started now has completed.
  async function readCurrentState(timeoutMs = 6000) {
    if (!state.connected) return false;
    const before = stateReads;
    requestCurrentPresetState();
    const ok = await waitUntil(() => !state.connected || stateReads > before, timeoutMs);
    if (ok && state.connected) return true;
    if (state.stateMode === 'current' && !state.stateBytes.length) state.stateMode = 'idle';   // nothing came: unblock later reads
    return false;
  }

  // ------------------------------------------------------------------ one coalesced refresh
  // Reports without enough context (a bare type 31, an unknown control, a cab parameter) ask for one state read.
  // Several in a row make one read; it waits for reads and writes in flight and is dropped when a preset load (which
  // reads the state anyway) or any other state read starts first.
  let refresh = { timer: null, pending: false, keepModels: true };
  const busy = () => state.stateMode !== 'idle' || state.pendingParamBlock || state.paramRefreshQueue.length ||
    state.fileBusy || gattWriteQueue.length || gattWritePumpRunning;
  const presetLoading = () => state.protocol.presetLoad || state.presetLoadTimer;

  function scheduleStateRefresh({ keepModels = false } = {}) {
    if (!state.connected || presetLoading()) return;
    refresh.keepModels = refresh.pending ? refresh.keepModels && keepModels : keepModels;
    refresh.pending = true;
    clearTimeout(refresh.timer);
    refresh.timer = setTimeout(runStateRefresh, 150);
  }
  function runStateRefresh() {
    refresh.timer = null;
    if (!refresh.pending || !state.connected || presetLoading()) { refresh.pending = false; return; }
    if (busy()) { refresh.timer = setTimeout(runStateRefresh, 100); return; }
    refresh.pending = false;
    // A bypass or knob on the pedal can't change which effects are loaded, and the pedal may report stale model ids
    // in such a read (upstream skips the model fields after capture/cab changes for the same reason).
    if (refresh.keepModels) state.protocol.skipFXModelApply = true;
    log('Pedal state changed; refreshing the current preset');
    requestCurrentPresetState();
  }
  function cancelStateRefresh() {
    clearTimeout(refresh.timer);
    refresh = { timer: null, pending: false, keepModels: true };
  }
  const coreRequestState = window.requestCurrentPresetState;
  let heldRead = null;   // a state read asked for while the list comes in: their answers would be mixed up
  window.requestCurrentPresetState = function () {
    if (state.stateMode === 'lists') {
      const link = lists.link;
      heldRead = heldRead || waitUntil(() => state.stateMode !== 'lists' || lists.link !== link, 30000).then(() => {
        heldRead = null;
        return state.connected && lists.link === link ? window.requestCurrentPresetState() : undefined;
      });
      return heldRead;
    }
    cancelStateRefresh();   // this read covers it
    awaited.asked = true;
    return coreRequestState.apply(this, arguments);
  };

  // ------------------------------------------------------------------ expression pedal
  // Type 64 reports the pedal's position. Amp knobs, capture level and gate reduction follow it directly (their
  // ranges are known). An FX "Amount" is a different parameter per effect, so it only moves on screen when the
  // mapping is certain; otherwise the throttled read-back below shows the real value.
  const AMOUNT_BY_MODEL = { Transpose: 'Semitones' };   // effects whose Amount isn't their Mix (checked on a pedal)
  const notEnum = (p) => !(p.meta && p.meta.kind === 'enum');
  function expressionAmountParam(block) {
    if (!block || !block.params || !block.params.length || block.unknownId) return null;
    const names = AMOUNT_BY_MODEL[block.model] ? [AMOUNT_BY_MODEL[block.model]] : ['Mix', 'Amount'];
    for (const name of names) {
      const hit = block.params.find(p => normaliseName(p.name) === normaliseName(name) && notEnum(p));
      if (hit) return hit;
    }
    return null;
  }

  function expressionTargetState(target) {
    if (target.block) {
      const block = state.blocks[target.block];
      return block ? { get: () => block.on, set: (v) => { block.on = v; } } : null;
    }
    if (target.key === 'capture') return { get: () => state.capture.on, set: (v) => { state.capture.on = v; } };
    if (target.key === 'cab') return { get: () => state.cabIR.on, set: (v) => { state.cabIR.on = v; } };
    if (target.key === 'gate') return { get: () => state.gate.on, set: (v) => { state.gate.on = v; } };
    return null;
  }

  // Heel-toe switches act at the ends of the travel only, so a sweep doesn't flip them halfway.
  function heelToeEnabled(entry, raw) {
    if (!entry || !entry.on || entry.mode !== 'heelToe' || (raw > 2 && raw < 253)) return null;
    const atToe = raw >= 253;
    return entry.inverted ? !atToe : atToe;
  }
  function travel(range, raw) {
    const pos = clamp(Number(raw), 0, 255) / 255;
    const t = range.inverted ? 1 - pos : pos;
    const min = clamp(Number(range.min), 0, 100) / 100, max = clamp(Number(range.max), 0, 100) / 100;
    return clamp(min + t * (max - min), 0, 1);
  }

  const expr = { position: null, renderTimer: null, readTimer: null, readAt: 0 };
  const expressionLoaded = () => state.exp.loaded && state.exp.preset === state.selectedPreset;

  // Applies a position the pedal reported to the editor's model (the pedal has applied it already: UI only).
  function applyExpressionPosition(raw) {
    if (!expressionLoaded()) return false;
    let changed = false;
    const set = (get, put, value) => { if (get() !== value) { put(value); changed = true; } };
    for (const target of EXP_RANGES) {
      const range = state.exp.ranges[target.key];
      if (!range || !range.on) continue;
      const n = travel(range, raw);
      if (target.block) {
        const p = expressionAmountParam(state.blocks[target.block]);
        if (p) {
          delete p.pedalRaw;   // the pedal moved it: its float is no longer the one last read
          set(() => p.value, (v) => { p.value = v; }, normalizedToParamValue(p, n));
        }
      } else if (['gain', 'bass', 'mid', 'treble'].includes(target.key)) {
        set(() => state.amp[target.key], (v) => { state.amp[target.key] = v; }, Math.round(n * 255));
      } else if (target.key === 'level') {
        set(() => state.captureVolumeDb, (v) => { state.captureVolumeDb = v; }, captureRawToDb(Math.round(n * 255)));
      } else if (target.key === 'gate' && state.gate.params[0]) {
        if (gate.setPercent(Math.round(n * 100))) changed = true;
      }
    }
    for (const target of EXP_BYPASS) {
      const t = expressionTargetState(target);
      const on = t ? heelToeEnabled(state.exp.bypass[target.key], Number(raw)) : null;
      if (on !== null) set(t.get, t.set, on);
    }
    if (hooks.afterExpression()) changed = true;
    if (changed && !expr.renderTimer) expr.renderTimer = setTimeout(() => { expr.renderTimer = null; render(); }, 0);
    return changed;
  }
  // After a state read the dump shows the stored values; put the last reported position back on top.
  function reapplyExpression() {
    return expr.position === null ? false : applyExpressionPosition(expr.position);
  }

  // The FX blocks whose Amount is on the pedal (active ones only: reading a bypassed block crashed the Nano).
  // Nothing assigned → nothing to read.
  function expressionReadbackKeys() {
    if (!expressionLoaded()) return [];
    const keys = EXP_RANGES.filter(t => t.block && state.exp.ranges[t.key] && state.exp.ranges[t.key].on).map(t => t.block);
    return [...new Set(keys)].filter(key => {
      const b = state.blocks[key];
      return b && b.on && b.model !== 'None' && !b.unknownId && b.params && b.params.length > 0;
    });
  }
  // upstream's queueFXParamRefreshes() for some blocks only.
  function queueFXParamReads(keys) {
    if (state.fileBusy) return;
    cancelFXParamRefresh();
    state.paramRefreshQueue = keys.filter(key => {
      const b = state.blocks[key];
      return b && b.on && b.model !== 'None' && b.params && b.params.length > 0;
    });
    if (state.paramRefreshQueue.length) requestNextFXParamRefresh();
  }
  // Expression events come faster than a parameter read completes: at most one read-back every 250 ms while the
  // pedal moves, and never on top of a state read, a preset load or a read already in progress.
  const READBACK_MS = 250;
  function scheduleExpressionReadback() {
    if (!state.connected || state.fileBusy || expr.readTimer) return;
    const wait = Math.max(0, READBACK_MS - (Date.now() - expr.readAt));
    expr.readTimer = setTimeout(() => {
      expr.readTimer = null;
      if (!state.connected || state.fileBusy) return;
      if (state.stateMode !== 'idle' || presetLoading()) { scheduleExpressionReadback(); return; }
      if (state.pendingParamBlock || state.paramRefreshQueue.length) return;
      const keys = expressionReadbackKeys();
      if (!keys.length) return;
      expr.readAt = Date.now();
      queueFXParamReads(keys);
    }, wait);
  }
  function cancelExpression() {
    clearTimeout(expr.readTimer); expr.readTimer = null; expr.readAt = 0;
    clearTimeout(expr.renderTimer); expr.renderTimer = null;
    expr.position = null;
  }

  // A preset load (app, footswitch, connect) makes the last position and any read-back of the old preset stale.
  const coreBeginPresetLoad = window.beginPresetLoad;
  window.beginPresetLoad = function () {
    cancelExpression();
    cancelStateRefresh();
    // A change: the one selectPreset announced, or one the pedal reported. Anything else (Refresh, reading the list again)
    // reads the same preset once more: its edits stay, and noteStateRead sees it if the pedal is on another one after all.
    if (selecting && state.selectedPreset === loadedPreset) { awaited = { load: true, asked: false }; dropQueuedEdits(); }
    else if (selecting || pedalChanged) { noteLoadStarted(); dropQueuedEdits(); }
    else if (awaited.load) { awaited.asked = false; expectRead(); }
    return coreBeginPresetLoad.apply(this, arguments);
  };
  // The assignments arrive after the state: show the position the pedal already reported.
  const coreParseExp = window.parseExpAssignments;
  window.parseExpAssignments = function () {
    const result = coreParseExp.apply(this, arguments);
    if (expressionLoaded()) {
      state.exp.freshAt = Date.now();
      edits.seen((key) => key === 'expression', askedAt[EXPRESSION_READ]);
    }
    reapplyExpression();
    return result;
  };

  const coreParamReply = window.handleFXParamRefreshResponse;
  window.handleFXParamRefreshResponse = function (data) {
    const key = state.pendingParamBlock, cfg = key && blockSlotConfig[key];
    const block = key && state.blocks[key];
    const staleEarly = Boolean(fxReads.current && fxReads.current.key === key && !fxReads.current.sent);
    const hasHeader = Boolean(data && data.length >= 10 && data[1] === 0xC0 && data[2] === 0x08 && data[3] === 0x06 && data[4] === 0x22);
    const floatByteLength = hasHeader ? data[5] : -1;
    // Exclude the 4-byte message-type trailer (e.g. 8A 00 00 00) from float-array bounds so a truncated
    // reply declaring 3 floats with only 2 floats + trailer never decodes trailer bytes or stamps 3 fresh.
    const payloadEnd = data ? data.length - 4 : 0;
    const validReply = Boolean(cfg && block && !staleEarly && hasHeader && floatByteLength >= 0 && 6 + floatByteLength <= payloadEnd);
    const floatCount = validReply ? Math.floor(floatByteLength / 4) : 0;
    const modelBefore = block ? block.model : '';
    const presetBefore = state.selectedPreset;
    if (!validReply && cfg && block && !staleEarly && hasHeader && 6 + floatByteLength > payloadEnd) {
      log('Truncated FX parameter response for ' + key + ' (declared ' + floatByteLength + 'B, only ' + Math.max(0, payloadEnd - 6) + 'B before trailer).');
      if (state.pendingParamTimer) { clearTimeout(state.pendingParamTimer); state.pendingParamTimer = null; }
      state.pendingParamBlock = null;
      requestNextFXParamRefresh();
      return;
    }
    const result = coreParamReply.apply(this, arguments);
    if (validReply && block.paramsLoaded && !block.paramsFromCache && block.model === modelBefore && state.selectedPreset === presetBefore) {
      const now = Date.now();
      block.paramsFreshAt = now;
      if (!block.paramsFreshByIndex || block.paramsFreshByIndexModel !== modelBefore || block.paramsFreshByIndexPreset !== presetBefore) {
        block.paramsFreshByIndex = new Map();
        block.paramsFreshByIndexModel = modelBefore;
        block.paramsFreshByIndexPreset = presetBefore;
      }
      // Stamp ONLY the wire indices actually received before the 4-byte trailer (0 .. floatCount - 1).
      for (let i = 0; i < floatCount; i++) block.paramsFreshByIndex.set(i, now);
      edits.seen((k) => k.startsWith('param:' + cfg.modelSlot + ':'), askedAt[PARAM_READ]);
    }
    return result;
  };

  // ------------------------------------------------------------------ live reports
  const CONTROLS = { 0x00: ['amp', 'gain'], 0x01: ['amp', 'level'], 0x02: ['amp', 'bass'], 0x03: ['amp', 'mid'], 0x04: ['amp', 'treble'],
    0x0A: ['capture', 'volume'], 0x0B: ['gate', 'reduction'] };
  let recentFXParam = null;   // a type-99 report comes with a type-26 control 6 carrying the same raw value

  function fixed32(entry) {
    if (!entry || entry.wire !== 5 || !entry.raw || entry.raw.length !== 4) return null;
    const v = new DataView(Uint8Array.from(entry.raw).buffer).getFloat32(0, true);
    return Number.isFinite(v) ? v : null;
  }
  const isReport = (f) => { const e = field(f, 1); return !!e && e.wire === 0 && e.value === 1; };

  // 26: true when applied (or a known companion); false when it needs a state read.
  function onControlReport(f) {
    const marker = field(f, 6), id = field(f, 3), value = field(f, 4);
    if (!marker || marker.wire !== 0 || marker.value !== 1 || (id && id.wire !== 0) || (value && value.wire !== 0)) return false;
    const control = id ? id.value : 0;       // gain is control 0: protobuf leaves the field out
    const raw = clamp(value ? value.value : 0, 0, 255);
    if (!CONTROLS[control]) {
      if (control === 0x06 && recentFXParam && Date.now() - recentFXParam.at < 250 && raw === Math.round(recentFXParam.raw)) { recentFXParam = null; return true; }
      return false;
    }
    const [kind, key] = CONTROLS[control];
    let changed = false;
    // In the pedal's own steps: what comes back of our own write is that write rounded to one of them.
    if (raw !== (kind === 'amp' ? Math.round(state.amp[key]) : kind === 'capture' ? captureDbToRaw(state.captureVolumeDb) : gate.raw)) edits.movedOnPedal();
    if (kind === 'amp') { if (state.amp[key] !== raw) { state.amp[key] = raw; changed = true; } }
    else if (kind === 'capture') { const db = captureRawToDb(raw); if (state.captureVolumeDb !== db) { state.captureVolumeDb = db; changed = true; } }
    else if (gate.setRaw(raw)) changed = true;
    if (changed) render();
    return true;
  }

  // 99: an FX parameter, by slot and index; zero slot, index and value are left out.
  function onFXParamReport(f) {
    const slot = field(f, 3), index = field(f, 4), value = field(f, 5);
    if ((slot && slot.wire !== 0) || (index && index.wire !== 0) || (value && value.wire !== 5)) return false;
    const s = slot ? slot.value : 0, i = index ? index.value : 0, raw = value ? fixed32(value) : 0;
    if (!(s >= 0 && s < FX_BLOCK_KEYS.length) || !(i >= 0) || raw === null || raw < 0 || raw > 255) return false;
    const block = state.blocks[FX_BLOCK_KEYS[s]];
    const p = block && !block.unknownId && block.params && block.params.find(param =>
      (param.wireIndex === undefined ? param.index : param.wireIndex) === i);
    if (!p) return false;
    recentFXParam = { raw, at: Date.now() };
    const next = normalizedToParamValue(p, raw / 255);
    if (p.value !== next && (!notEnum(p) || Math.abs(paramValueToNormalized(p) * 255 - raw) > 0.5)) edits.movedOnPedal();   // (not our own write, rounded)
    const moved = p.value !== next, finer = p.pedalRaw !== raw / 255;   // (a step too small to show still counts)
    p.value = next;
    p.pedalRaw = raw / 255;
    p.pedalValue = next;
    if ((moved || finer) && block.paramsLoaded) {   // only this value is now known: a saved set stays marked as saved
      block.paramsPreset = state.selectedPreset;
      saveCurrentFxParamCache(FX_BLOCK_KEYS[s]);
    }
    if (moved) render();
    return true;
  }

  // 31 with an enable slot: an FX block switched on the pedal (field 4 left out = 0 = on). The gate's is read back.
  const GATE_ENABLE_SLOT = 9;
  function onEnableReport(f) {
    const slot = field(f, 3), value = field(f, 4);
    if (!slot || slot.wire !== 0 || (value && value.wire !== 0)) return false;
    const v = value ? value.value : 0;
    if (slot.value === GATE_ENABLE_SLOT && state.gate.on !== (v === 0) && !hooks.keepLocalBypass('gate', v === 0)) edits.movedOnPedal();
    const key = FX_BLOCK_KEYS.find(k => blockSlotConfig[k] && blockSlotConfig[k].enableSlot === slot.value);
    if (!key || (v !== 0 && v !== 1)) return false;
    const enabled = v === 0;
    fxReads.switched(key, enabled);   // what the pedal has, also while the screen keeps a newer click
    if (hooks.keepLocalBypass(key, enabled)) return true;
    if (state.blocks[key].on !== enabled) {
      edits.movedOnPedal();
      state.blocks[key].on = enabled;
      if (enabled) readAfterEnable(key);   // its values could not be read while it was off (saved values show until then)
      render();
    }
    return true;
  }

  // 64: the expression pedal's position (selector 3 = 2). The phone app's assignment read gets the same shape back
  // as a side reply, so it is ignored while that read is outstanding.
  function onExpressionReport(f) {
    if (varintOr(f, 3, 0) !== 2 || (state.exp && state.exp.pending)) return;
    expr.position = varintOr(f, 4, 0);
    hooks.expressionMoved();
    if (presetLoading()) return;
    applyExpressionPosition(expr.position);
    scheduleExpressionReadback();
  }

  // All live reports are handled inside the core's typed-message dispatch, after its RX log line and after any
  // waiter in pro/transfer.js or pro/ui.js had its chance; claiming them keeps them out of upstream's fallback.
  const coreTyped = window.handleTypedMessage;
  window.handleTypedMessage = function (data) {
    const type = frameType(data);
    try {
      if (type === LIVE_MSG.ControlChanged || type === LIVE_MSG.FXParamChanged || type === LIVE_MSG.DeviceStateChanged ||
          type === LIVE_MSG.ExpressionPosition || type === LIVE_MSG.CabParamChanged) {
        const f = framePayloadFields(data);
        if (type === LIVE_MSG.ExpressionPosition) { onExpressionReport(f); return true; }
        // Anything that can't be applied on the spot is read back once.
        if (type === LIVE_MSG.ControlChanged && !(isReport(f) && onControlReport(f))) scheduleStateRefresh();
        else if (type === LIVE_MSG.FXParamChanged && !(isReport(f) && onFXParamReport(f))) scheduleStateRefresh();
        else if (type === LIVE_MSG.DeviceStateChanged && !(isReport(f) && onEnableReport(f))) scheduleStateRefresh({ keepModels: true });
        else if (type === LIVE_MSG.CabParamChanged) scheduleStateRefresh();
        return true;
      }
    } catch (err) { log('ERROR: live report ' + type + ': ' + err.message); return true; }
    if (type === MSG.SetPresetSlotsResponse) onPresetAnswer(framePayloadFields(data));
    pedalChanged = type === MSG.SetPresetSlotsRequest;
    try { return coreTyped.apply(this, arguments); } finally { pedalChanged = false; if (type === MSG.PresetDirtyStateChanged) noteDirty(); }
  };

  // Disconnect (or demo stop): drop every timer and what the pedal last reported.
  function reset() {
    cancelStateRefresh();
    cancelExpression();
    recentFXParam = null;
    noteLoadStarted();
    known = false;
    dropPresetChanges();
    Object.assign(lists, { change: 0, known: 0, asked: [], reading: false, link: lists.link + 1, moves: 0, placed: 0 });
    if (state.stateMode === 'lists') state.stateMode = 'idle';
  }

  window.NanoLive = {
    MSG: LIVE_MSG, hooks, edits, editKey, exactBytes, withExactBytes, gate, presetToken, presetSettled,
    saveFor, loadStarts, get readLate() { return readLate; },
    get presetChange() { return presetChange; },
    get dirtyReports() { return dirtyReports; },       // times the pedal said the preset has unsaved changes
    get unsafeSwitches() { return unsafeSwitches; },   // changes that may have left unsaved edits, or an unconfirmed preset
    checkDirty,
    get desynced() { return desynced; },   // a change went unanswered and nothing asked since was answered yet
    presetKnown,   // demo mode fills the state in without a read
    readCurrentState, noteStateRead, get stateReads() { return stateReads; },
    scheduleStateRefresh, cancelStateRefresh,
    expressionAmountParam, expressionTargetState, applyExpressionPosition, reapplyExpression, expressionReadbackKeys,
    queueFXParamReads, get expressionPosition() { return expr.position; },
    reset, positionsKnown, get readingList() { return lists.reading; },
    get placed() { return lists.placed; }, get shifted() { return lists.placed !== lists.moves; },
  };
})();
