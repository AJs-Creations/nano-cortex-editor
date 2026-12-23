// Nano Cortex Editor — Phase B: muted 64-preset backup state machine (format/backup.schema.json).
// Pure core (no DOM, no Electron): runs in both the editor page (window.NanoBackupRestore) and Node (unit tests).
//
// Real-pedal safety invariants:
//   - Pre-flight refuses start if disconnected, list/positions unknown, unsaved edits exist, another pedal
//     operation is running, or Mute Guitar Output cannot be read yet.
//   - Reads the full 64-preset list, footswitches, and library first.
//   - Flips Mute Guitar Output ON (type 67 field 13 = 1) and confirms via read-back (type 66 field 16 == 1,
//     1 retry, 3 s timeout) BEFORE switching a single preset. Aborts with zero switches if unconfirmed.
//   - Classifies empty slots strictly by authoritative emptyPresetEntry bytes (NEVER by preset name "Empty").
//     Empty presets are recorded as status:"empty", preset:null without ever loading them.
//   - Never queries switched-off effects (type-137 crash risk); switched-off unread effects count as status:"ok"
//     while still recorded transparently as unread:true.
//   - Cancel stops after the current preset, returns to originPreset, restores originalMuteOutput (confirmed via
//     read-back), and keeps a partial backup only if clearly marked interrupted/incomplete.
//   - Mid-backup disconnect or unrestored Mute persists an interrupted marker so a recovery banner appears on
//     next open/reconnect; never silently unmutes on reconnect.
//   - Validates every produced backup.nano-backup.json against format/backup.schema.json via NanoPresetFormat
//     before writing; never writes serial numbers, pedal names, or capture files.
((root) => {
  'use strict';

  const EMPTY_PRESET_ENTRY_BYTES = Object.freeze([0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00]);
  const CAB_RELINK_WARNING = 'Loading a preset whose cab slot differs from what it was saved with can cause the Nano Cortex firmware to relink that preset\'s cab slot (for example, from unlinked -1 to a matching cab slot such as slot 1, or updating cab-mic linkage). The preset\'s sound stays the same, but its stored cab-slot metadata may change.';
  const RESTORE_CAB_RELINK_WARNING = 'Loading or saving Preset 1 or any preset with an unlinked cab slot (-1) can cause Nano Cortex firmware to normalize cabSlot -1 to a matching cab slot (N). If that occurs during read-back verification, it is recorded as verified with a warning rather than a fatal error.';
  const INTERRUPTED_BANNER_TEXT = 'A backup was interrupted — Mute Guitar Output may still be ON. Check/restore Mute before playing.';
  const RESTORE_PAUSED_BANNER_TEXT = 'Restore paused — Mute Guitar Output may still be ON. Choose Resume Remaining or Restore Mute & Stop.';
  const HASH_RE = /^[0-9a-f]{64}$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const MD5_RE = /^[0-9a-f]{32}$/;
  const FLOAT32_TOLERANCE = 1e-4;
  const TEMPO_TOLERANCE_23 = 0.05;
  const FOOTSWITCH_KEYS = Object.freeze([
    { key: 'a1', label: 'IA' },
    { key: 'b1', label: 'IB' },
    { key: 'a2', label: 'IIA' },
    { key: 'b2', label: 'IIB' },
  ]);

  const STATES = Object.freeze({
    IDLE: 'IDLE',
    PRECHECK: 'PRECHECK',
    READ_LIST_AND_LIBRARY: 'READ_LIST_AND_LIBRARY',
    MUTE_OUTPUT: 'MUTE_OUTPUT',
    SCAN_PRESETS: 'SCAN_PRESETS',
    RESTORE_ORIGIN_AND_MUTE: 'RESTORE_ORIGIN_AND_MUTE',
    DONE: 'DONE',
    PARTIAL: 'PARTIAL',
    INTERRUPTED: 'INTERRUPTED',
    CANCELLED: 'CANCELLED',
    FAILED: 'FAILED',
  });

  const RESTORE_STATES = Object.freeze({
    IDLE: 'IDLE',
    PRECHECK: 'PRECHECK',
    MUTE_OUTPUT: 'MUTE_OUTPUT',
    RESTORE_SLOTS: 'RESTORE_SLOTS',
    RESTORE_PRESETS: 'RESTORE_PRESETS',
    RESTORE_FOOTSWITCHES: 'RESTORE_FOOTSWITCHES',
    RESTORE_ORIGIN_AND_MUTE: 'RESTORE_ORIGIN_AND_MUTE',
    DONE: 'DONE',
    PARTIAL: 'PARTIAL',
    PAUSED_DISCONNECTED: 'PAUSED_DISCONNECTED',
    PAUSED_CANCELLED: 'PAUSED_CANCELLED',
    FAILED: 'FAILED',
  });

  const sameName = (a, b) => {
    const x = String(a || '').trim().toLowerCase();
    return x !== '' && x === String(b || '').trim().toLowerCase();
  };
  const normHash = (v) => {
    const s = String(v || '').trim().toLowerCase();
    return HASH_RE.test(s) ? s : null;
  };
  const normUuid = (v) => {
    const s = String(v || '').trim().toLowerCase();
    return UUID_RE.test(s) ? s : null;
  };
  const isoNow = (d = new Date()) => (d instanceof Date ? d : new Date(d)).toISOString().replace(/\.\d{3}Z$/, 'Z');

  // Authoritative check for an empty preset entry in the pedal's FE metadata list (NEVER by name "Empty").
  function isEmptyPresetEntryBytes(bytes) {
    if (!bytes || bytes.length !== EMPTY_PRESET_ENTRY_BYTES.length) return false;
    for (let i = 0; i < EMPTY_PRESET_ENTRY_BYTES.length; i++) {
      if (bytes[i] !== EMPTY_PRESET_ENTRY_BYTES[i]) return false;
    }
    return true;
  }

  function checkPreflight(env) {
    if (!env || !env.isConnected || !env.isConnected()) {
      return { ok: false, code: 'disconnected', message: 'Connect your Nano Cortex before backing up.' };
    }
    if (env.isBusy && env.isBusy()) {
      const why = (env.busyReason && env.busyReason()) || 'Wait for the current pedal operation to finish before starting a backup.';
      return { ok: false, code: 'busy', message: why };
    }
    if (env.isListReady && !env.isListReady()) {
      const why = (env.listUnknownReason && env.listUnknownReason()) || 'The preset list and positions have not finished reading from the pedal yet. Wait a moment or click Refresh.';
      return { ok: false, code: 'list_unknown', message: why };
    }
    if (env.isDirty && env.isDirty()) {
      return {
        ok: false,
        code: 'dirty',
        message: 'Save or discard your unsaved edits first: backing up switches through presets, which would discard unsaved edits.',
      };
    }
    const muteOut = env.getMuteOutput ? env.getMuteOutput() : null;
    if (typeof muteOut !== 'boolean') {
      return {
        ok: false,
        code: 'mute_unreadable',
        message: 'Mute Guitar Output could not be read from the pedal yet. Wait a moment or open Settings → Device and try again.',
      };
    }
    const originPreset = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
    if (!Number.isInteger(originPreset) || originPreset < 1 || originPreset > 64) {
      return { ok: false, code: 'list_unknown', message: 'The currently loaded preset is not known yet. Wait a moment or click Refresh.' };
    }
    let usedCount = 0, emptyCount = 0;
    for (let i = 1; i <= 64; i++) {
      if (env.isPresetEmpty && env.isPresetEmpty(i)) emptyCount++;
      else usedCount++;
    }
    return { ok: true, originPreset, originalMuteOutput: muteOut, usedCount, emptyCount };
  }

  function buildPedalSection({ footswitches, captureNames, irNames, library, cabSlotMics, captureCloudIdFn }) {
    const fsVal = (v) => (Number.isInteger(v) && v >= 1 && v <= 64 ? v : null);
    const fsOut = {
      IA: fsVal(footswitches && footswitches.IA),
      IB: fsVal(footswitches && footswitches.IB),
      IIA: fsVal(footswitches && footswitches.IIA),
      IIB: fsVal(footswitches && footswitches.IIB),
    };

    const libFactory = (library && library.factory) || [];
    const libUser = (library && library.user) || [];
    const irFactory = (library && library.irFactory) || [];
    const irUser = (library && library.irUser) || [];

    const captureSlots = [];
    if (captureNames && typeof captureNames.get === 'function') {
      for (let slot = 1; slot <= 25; slot++) {
        const name = String(captureNames.get(slot) || '').trim();
        if (!name) continue;
        const facHit = libFactory.find((it) => sameName(it.name, name));
        const usrHit = facHit ? null : libUser.find((it) => sameName(it.name, name));
        const hit = facHit || usrHit || null;
        const hash = hit ? normHash(hit.hash) : null;
        const cloudId = hit && typeof captureCloudIdFn === 'function' ? normUuid(captureCloudIdFn(hit.description)) : null;
        const source = cloudId ? 'cloud' : facHit ? 'factory' : usrHit ? 'pedal' : 'unknown';
        const author = hit && hit.author ? String(hit.author).trim() || null : null;
        captureSlots.push({
          slot,
          source,
          name,
          hash,
          cloudId,
          author,
        });
      }
    }

    const cabSlots = [];
    if (irNames && typeof irNames.get === 'function') {
      for (let slot = 1; slot <= 5; slot++) {
        const name = String(irNames.get(slot) || '').trim();
        if (!name) continue;
        const facHit = irFactory.find((it) => sameName(it.name, name));
        const usrHit = facHit ? null : irUser.find((it) => sameName(it.name, name));
        const source = facHit ? 'factory' : usrHit ? 'pedal' : 'unknown';
        const seenMic = facHit && cabSlotMics && typeof cabSlotMics.get === 'function' ? cabSlotMics.get(slot) : null;
        const entry = {
          slot,
          source,
          name,
          cloudId: null,
        };
        if (source === 'factory' && seenMic && seenMic.mic && Number.isInteger(seenMic.position) && seenMic.position >= 1 && seenMic.position <= 6) {
          entry.mic = seenMic.mic;
          entry.position = seenMic.position;
        }
        cabSlots.push(entry);
      }
    }

    return { footswitches: fsOut, captureSlots, cabSlots };
  }

  function countStatuses(entriesByNumber) {
    const counts = { ok: 0, empty: 0, partial: 0, failed: 0 };
    for (const entry of entriesByNumber.values()) {
      if (entry && Object.prototype.hasOwnProperty.call(counts, entry.status)) counts[entry.status]++;
    }
    return counts;
  }

  function buildBackupDocument({ formatVersion, appVersion, firmware, exportedAt, pedal, entriesByNumber }) {
    const version = formatVersion || (root.NanoPresetFormat && root.NanoPresetFormat.VERSION) || '1.0-draft.1';
    const presets = [...entriesByNumber.values()].sort((a, b) => a.number - b.number);
    const complete = presets.length === 64 && presets.every((e) => e.status === 'ok' || e.status === 'empty');
    return {
      format: 'nano-backup',
      formatVersion: version,
      origin: {
        app: 'Nano Cortex Editor',
        appVersion: appVersion ? String(appVersion).trim() || null : null,
        firmware: firmware ? String(firmware).trim() || null : null,
        exportedAt: isoNow(exportedAt || new Date()),
      },
      complete,
      pedal,
      presets,
    };
  }

  // Full Phase B muted 64-preset backup state machine.
  async function runBackup({
    env,
    checker,
    onState = () => {},
    onProgress = () => {},
    isCancelRequested = () => false,
    timing = {},
  }) {
    const muteTimeoutMs = Number.isFinite(Number(timing.muteTimeoutMs)) ? Number(timing.muteTimeoutMs) : 3000;
    const presetTimeoutMs = Number.isFinite(Number(timing.presetTimeoutMs)) ? Number(timing.presetTimeoutMs) : 5000;
    const listTimeoutMs = Number.isFinite(Number(timing.listTimeoutMs)) ? Number(timing.listTimeoutMs) : 10000;
    const checkpointEvery = Number.isInteger(timing.checkpointEvery) && timing.checkpointEvery >= 1 ? timing.checkpointEvery : 4;

    const emitState = (st) => { try { onState(st); } catch { /* ignore */ } };
    const emitProgress = (p) => { try { onProgress(p); } catch { /* ignore */ } };
    const startedAt = isoNow();

    // 1. PRECHECK
    emitState(STATES.PRECHECK);
    const pf = checkPreflight(env);
    if (!pf.ok) {
      emitState(STATES.FAILED);
      return { ok: false, state: STATES.FAILED, code: pf.code, error: pf.message, switchedAny: false };
    }
    if (env.stopAudition) {
      const stopped = await env.stopAudition();
      if (!stopped || !env.isStillConnected()) {
        emitState(STATES.FAILED);
        return {
          ok: false,
          state: STATES.FAILED,
          code: 'audition_stop_failed',
          error: 'Could not stop the active audition before backing up. Nothing was switched.',
          switchedAny: false,
        };
      }
    }

    const originPreset = pf.originPreset;
    const originalMuteOutput = pf.originalMuteOutput;
    const appVersion = (env.getAppVersion && env.getAppVersion()) || null;

    // 2. READ_LIST_AND_LIBRARY
    emitState(STATES.READ_LIST_AND_LIBRARY);
    emitProgress({ phase: 'list', done: 0, total: pf.usedCount, message: 'Reading 64-preset list, footswitches, and library…' });
    const listRes = await env.readFreshListAndLibrary({ timeoutMs: listTimeoutMs });
    if (!env.isStillConnected() || !listRes || !listRes.ok) {
      emitState(STATES.FAILED);
      return {
        ok: false,
        state: STATES.FAILED,
        code: 'list_read_failed',
        error: (listRes && listRes.error) || 'Could not read the full 64-preset list and library from the pedal. Nothing was switched.',
        switchedAny: false,
      };
    }
    if (listRes.presetCount !== 64 || listRes.captureSlotCount < 25 || listRes.cabSlotCount < 5) {
      emitState(STATES.FAILED);
      return {
        ok: false,
        state: STATES.FAILED,
        code: 'list_incomplete',
        error: 'The pedal returned an incomplete preset/slot list (' + listRes.presetCount + ' presets, '
          + listRes.captureSlotCount + ' capture slots, ' + listRes.cabSlotCount + ' cab slots). Nothing was switched.',
        switchedAny: false,
      };
    }

    const listToken = env.getListToken ? env.getListToken() : 0;
    const firmware = (env.getFirmware && env.getFirmware()) || null;
    const entriesByNumber = new Map();
    const usedSlots = [];
    for (let i = 1; i <= 64; i++) {
      const empty = listRes.emptySet ? listRes.emptySet.has(i) : Boolean(env.isPresetEmpty && env.isPresetEmpty(i));
      if (empty) {
        entriesByNumber.set(i, { number: i, status: 'empty', preset: null });
      } else {
        usedSlots.push(i);
      }
    }
    const originIsEmpty = !usedSlots.includes(originPreset);
    // Reuse originPreset's already-settled state first to avoid an unnecessary switch!
    const scanOrder = usedSlots.includes(originPreset)
      ? [originPreset, ...usedSlots.filter((n) => n !== originPreset)]
      : [...usedSlots];
    const totalUsed = scanOrder.length;
    const cabSlotMics = new Map();
    const bypassedUnreadSlots = [];
    const errors = [];

    const safeStorageSave = async (payload) => {
      try {
        const res = await env.storage.save(payload);
        if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'Could not write backup files to disk.' };
        return res;
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    };

    const isFreshMuteRaw = (res, wantRaw) => {
      if (!res || !res.ok || res.fresh === false) return false;
      if (res.reportedMuteOutputRaw !== undefined) return res.reportedMuteOutputRaw === wantRaw;
      return res.reportedMuteOutput === (wantRaw === 1);
    };

    const makePedal = () => buildPedalSection({
      footswitches: listRes.footswitches || (env.getFootswitches ? env.getFootswitches() : {}),
      captureNames: listRes.captureNames || (env.getCaptureNames ? env.getCaptureNames() : null),
      irNames: listRes.irNames || (env.getIrNames ? env.getIrNames() : null),
      library: listRes.library || (env.getLibrary ? env.getLibrary() : null),
      cabSlotMics,
      captureCloudIdFn: env.captureCloudIdFn || null,
    });

    const buildManifest = (overrides = {}) => ({
      schemaVersion: 1,
      state: 'in_progress',
      inProgress: true,
      interrupted: false,
      incomplete: true,
      startedAt,
      finishedAt: null,
      originPreset,
      originSkippedEmpty: false,
      originalMuteOutput,
      muteConfirmed: false,
      muteWasForcedOn: false,
      muteRestored: false,
      relinkedWarningShown: true,
      recoveryDismissed: false,
      lastCompletedPreset: null,
      counts: countStatuses(entriesByNumber),
      bypassedUnreadSlots,
      errors,
      appVersion,
      firmware,
      ...overrides,
    });

    // 3. Allocate backup folder & initial manifest before flipping Mute or switching
    let created;
    try {
      created = await env.storage.create({
        startedAt,
        manifest: buildManifest(),
      });
    } catch (err) {
      created = { ok: false, error: (err && err.message) || String(err) };
    }
    if (!created || !created.ok || !created.backupId) {
      emitState(STATES.FAILED);
      return {
        ok: false,
        state: STATES.FAILED,
        code: 'storage_error',
        error: (created && created.error) || 'Could not create the backup folder in Nano Cortex Library.',
        switchedAny: false,
      };
    }
    const backupId = created.backupId;

    // 4. MUTE_OUTPUT — ALWAYS confirm fresh type 66 field 16 === 1 before switching a single preset!
    // Never trust cached/optimistic ON or any non-1 nonzero byte.
    emitState(STATES.MUTE_OUTPUT);
    let muteConfirmed = false;
    let muteWasForcedOn = false;
    let effectiveOriginalMute = originalMuteOutput;

    if (effectiveOriginalMute === true) {
      emitProgress({ phase: 'mute', done: 0, total: totalUsed, message: 'Confirming Mute Guitar Output is ON…' });
      const freshRead = typeof env.readFreshMuteOutput === 'function'
        ? await env.readFreshMuteOutput({ timeoutMs: muteTimeoutMs, retries: 1 })
        : null;
      if (isFreshMuteRaw(freshRead, 1)) {
        muteConfirmed = true;
        muteWasForcedOn = false;
      } else if (isFreshMuteRaw(freshRead, 0)) {
        // Cached ON was stale — pedal is actually OFF. Fall through to turn Mute ON and restore OFF afterward.
        effectiveOriginalMute = false;
      } else {
        const errMsg = (freshRead && freshRead.error)
          || 'Could not freshly confirm Mute Guitar Output ON (type 66 field 16 === 1) from the pedal. Nothing was switched.';
        const finishedAt = isoNow();
        errors.push({ preset: null, message: errMsg });
        await safeStorageSave({
          backupId,
          manifest: buildManifest({
            state: 'failed',
            inProgress: false,
            interrupted: false,
            incomplete: true,
            finishedAt,
            muteConfirmed: false,
            muteWasForcedOn: false,
            muteRestored: true,
          }),
          interruptedMarker: null,
        });
        emitState(STATES.FAILED);
        return {
          ok: false,
          state: STATES.FAILED,
          code: 'mute_unconfirmed',
          error: errMsg,
          switchedAny: false,
          backupId,
        };
      }
    }

    if (!muteConfirmed) {
      emitProgress({ phase: 'mute', done: 0, total: totalUsed, message: 'Turning Mute Guitar Output ON and confirming…' });
      // Persist crash-safe interrupted marker BEFORE sending Mute ON so a crash/disconnect/dropped readback warns the user.
      const preMuteSave = await safeStorageSave({
        backupId,
        manifest: buildManifest({ originalMuteOutput: effectiveOriginalMute, muteWasForcedOn: true, muteConfirmed: false }),
        interruptedMarker: {
          backupId,
          state: 'in_progress',
          startedAt,
          updatedAt: isoNow(),
          originPreset,
          originalMuteOutput: effectiveOriginalMute,
          muteConfirmed: false,
          muteWasForcedOn: true,
          muteRestored: false,
          lastCompletedPreset: null,
          reason: 'Backup in progress — Mute Guitar Output was requested ON.',
        },
      });
      if (!preMuteSave.ok) {
        emitState(STATES.FAILED);
        return {
          ok: false,
          state: STATES.FAILED,
          code: 'storage_write_failed',
          error: 'Could not persist backup safety marker before muting: ' + preMuteSave.error + ' Nothing was switched.',
          switchedAny: false,
          backupId,
        };
      }

      const muteRes = await env.setAndConfirmMuteOutput(true, { timeoutMs: muteTimeoutMs, retries: 1 });
      const muteOnConfirmed = Boolean(muteRes && muteRes.confirmed && isFreshMuteRaw(muteRes, 1));
      if (!muteOnConfirmed) {
        const errMsg = (muteRes && muteRes.error) || 'Could not confirm Mute Guitar Output ON (type 66 field 16 === 1) from the pedal. Nothing was switched.';
        // NEVER clear the recovery marker on a stale cached OFF or dropped readback!
        // Only clear if a FRESH post-write readback genuinely confirmed field 16 === 0.
        const freshConfirmedOff = Boolean(
          env.isStillConnected()
          && muteRes
          && muteRes.fresh === true
          && (muteRes.reportedMuteOutputRaw !== undefined ? muteRes.reportedMuteOutputRaw === 0 : muteRes.reportedMuteOutput === false)
        );
        const finishedAt = isoNow();
        errors.push({ preset: null, message: errMsg });
        await safeStorageSave({
          backupId,
          manifest: buildManifest({
            state: 'failed',
            inProgress: false,
            interrupted: !freshConfirmedOff,
            incomplete: true,
            finishedAt,
            originalMuteOutput: effectiveOriginalMute,
            muteConfirmed: false,
            muteWasForcedOn: !freshConfirmedOff,
            muteRestored: freshConfirmedOff,
          }),
          interruptedMarker: freshConfirmedOff ? null : {
            backupId,
            state: 'mute_unrestored',
            startedAt,
            updatedAt: finishedAt,
            originPreset,
            originalMuteOutput: effectiveOriginalMute,
            muteConfirmed: false,
            muteWasForcedOn: true,
            muteRestored: false,
            lastCompletedPreset: null,
            reason: errMsg,
          },
        });
        emitState(STATES.FAILED);
        return {
          ok: false,
          state: STATES.FAILED,
          code: 'mute_unconfirmed',
          error: errMsg,
          switchedAny: false,
          backupId,
        };
      }

      muteConfirmed = true;
      muteWasForcedOn = true;
      await safeStorageSave({
        backupId,
        manifest: buildManifest({ originalMuteOutput: effectiveOriginalMute, muteConfirmed: true, muteWasForcedOn: true }),
        interruptedMarker: {
          backupId,
          state: 'in_progress',
          startedAt,
          updatedAt: isoNow(),
          originPreset,
          originalMuteOutput: effectiveOriginalMute,
          muteConfirmed: true,
          muteWasForcedOn: true,
          muteRestored: false,
          lastCompletedPreset: null,
          reason: 'Backup in progress — Mute Guitar Output is ON.',
        },
      });
    }

    // 5. SCAN_PRESETS (non-empty presets only; empty presets already recorded without loading!)
    // Wrapped so ANY checkpoint IPC failure or unexpected error ALWAYS falls through to RESTORE_ORIGIN_AND_MUTE!
    emitState(STATES.SCAN_PRESETS);
    let switchedAny = false;
    let cancelled = false;
    let disconnected = false;
    let interruptReason = '';
    // Latched: once unsaved edits showed (or a refused switch left them unknown), this run switches and unmutes nothing.
    let dirtyLatched = false;
    const unsavedEdits = () => dirtyLatched || (dirtyLatched = Boolean(env.isDirty && env.isDirty()));
    const UNSAVED_STOP = 'Unsaved edits are on the pedal (or could not be ruled out), so the backup stopped switching presets.';
    let storageFailureError = '';
    let lastCompletedPreset = null;
    let done = 0;

    try {
      for (const n of scanOrder) {
        if (isCancelRequested && isCancelRequested()) {
          cancelled = true;
          break;
        }
        if (!env.isStillConnected()) {
          disconnected = true;
          interruptReason = 'Pedal disconnected during backup.';
          break;
        }
        if (env.isListStillValid && !env.isListStillValid(listToken)) {
          disconnected = true;
          interruptReason = 'The preset list changed on the pedal during backup.';
          break;
        }

        if (unsavedEdits()) break;

        const presetLabel = (env.getPresetName && env.getPresetName(n)) || ('Preset ' + n);
        emitProgress({
          phase: 'scan',
          done,
          total: totalUsed,
          currentPreset: n,
          presetName: presetLabel,
          message: 'Backing up preset ' + (done + 1) + ' of ' + totalUsed + ' (#' + n + ' ' + presetLabel + ')…',
        });

        const current = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
        let readRes;
        if (current !== n) {
          switchedAny = true;
          readRes = await env.loadAndSettlePreset(n, { timeoutMs: presetTimeoutMs, retries: 1 });
        } else {
          readRes = await env.settleCurrentPreset(n, { timeoutMs: presetTimeoutMs, retries: 1 });
        }

        if (!env.isStillConnected()) {
          disconnected = true;
          interruptReason = 'Pedal disconnected while reading preset ' + n + '.';
          break;
        }
        if (env.isListStillValid && !env.isListStillValid(listToken)) {
          disconnected = true;
          interruptReason = 'The preset list changed while reading preset ' + n + '.';
          break;
        }

        if (readRes && readRes.dirty) dirtyLatched = true;
        if (unsavedEdits()) {   // what is loaded now may hold them: not serialized either
          if (readRes && readRes.refused) errors.push({ preset: n, message: readRes.error });
          break;
        }

        if (!readRes || !readRes.ok) {
          const errText = (readRes && readRes.error) || ('Preset ' + n + ' did not respond in time.');
          entriesByNumber.set(n, { number: n, status: 'failed', preset: null });
          errors.push({ preset: n, message: errText });
        } else {
          const ser = env.serializeCurrentPreset(n);
          if (!ser || !ser.ok || !ser.data || !ser.data.preset) {
            const errText = (ser && ser.error) || ('Could not serialize preset ' + n + '.');
            entriesByNumber.set(n, { number: n, status: 'failed', preset: null });
            errors.push({ preset: n, message: errText });
          } else {
            const pObj = ser.data.preset;
            entriesByNumber.set(n, { number: n, status: ser.backupStatus || 'ok', preset: pObj });
            if (Array.isArray(ser.bypassedUnreadSlots) && ser.bypassedUnreadSlots.length) {
              bypassedUnreadSlots.push({ preset: n, slots: [...ser.bypassedUnreadSlots] });
            }
            if (pObj.cab && pObj.cab.on && pObj.cab.source === 'factory' && pObj.cab.slotHint && pObj.cab.mic && pObj.cab.position && !cabSlotMics.has(pObj.cab.slotHint)) {
              cabSlotMics.set(pObj.cab.slotHint, { mic: pObj.cab.mic, position: pObj.cab.position });
            }
          }
        }

        lastCompletedPreset = n;
        done++;
        emitProgress({
          phase: 'scan',
          done,
          total: totalUsed,
          currentPreset: n,
          presetName: presetLabel,
          message: 'Backed up ' + done + ' of ' + totalUsed + ' presets…',
        });

        if (done < totalUsed && done % checkpointEvery === 0) {
          const partialDoc = buildBackupDocument({
            formatVersion: checker && root.NanoPresetFormat ? root.NanoPresetFormat.VERSION : '1.0-draft.1',
            appVersion,
            firmware,
            exportedAt: startedAt,
            pedal: makePedal(),
            entriesByNumber,
          });
          const checkedPartial = checker ? checker.check(JSON.stringify(partialDoc, null, 2) + '\n') : { ok: true };
          if (checkedPartial.ok) {
            const cpRes = await safeStorageSave({
              backupId,
              backup: partialDoc,
              manifest: buildManifest({
                originalMuteOutput: effectiveOriginalMute,
                muteConfirmed,
                muteWasForcedOn,
                lastCompletedPreset,
              }),
              interruptedMarker: muteWasForcedOn ? {
                backupId,
                state: 'in_progress',
                startedAt,
                updatedAt: isoNow(),
                originPreset,
                originalMuteOutput: effectiveOriginalMute,
                muteConfirmed,
                muteWasForcedOn,
                muteRestored: false,
                lastCompletedPreset,
                reason: 'Backup in progress (' + done + ' of ' + totalUsed + ' presets).',
              } : undefined,
            });
            if (!cpRes.ok) {
              storageFailureError = 'Backup checkpoint save failed: ' + cpRes.error;
              errors.push({ preset: n, message: storageFailureError });
              break;
            }
          }
        }
      }
    } catch (err) {
      storageFailureError = 'Unexpected error during backup: ' + ((err && err.message) || String(err));
      errors.push({ preset: null, message: storageFailureError });
    }

    // 6. RESTORE_ORIGIN_AND_MUTE — ALWAYS runs after scan/error/cancel!
    emitState(STATES.RESTORE_ORIGIN_AND_MUTE);
    let originRestored = true;
    let originSkippedEmpty = false;
    let originNote = '';
    let originRestoreWarning = '';
    let muteRestored = !muteWasForcedOn;
    let muteRestoreWarning = '';

    const dirtyStop = unsavedEdits() && !disconnected;
    if (dirtyStop) {
      interruptReason = UNSAVED_STOP;
      errors.push({ preset: null, message: UNSAVED_STOP });
    }

    if (!disconnected && env.isStillConnected()) {
      const currentAfter = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
      if (originIsEmpty) {
        // Never reload an empty origin preset (authoritative emptyPresetEntry may have hidden leftovers in flash).
        originSkippedEmpty = true;
        originRestored = !switchedAny;
        originNote = 'Origin Preset ' + originPreset + ' is empty, so it was not reloaded after the backup.';
      } else if (currentAfter !== originPreset && unsavedEdits()) {
        originRestored = false;
        originRestoreWarning = 'Unsaved edits are on the pedal, so it was not switched back to Preset ' + originPreset + ' and Mute Guitar Output was kept ON. Save or discard them, load your preset, then turn Mute off.';
        errors.push({ preset: originPreset, message: originRestoreWarning });
      } else if (currentAfter !== originPreset) {
        emitProgress({
          phase: 'restore-origin',
          done,
          total: totalUsed,
          currentPreset: originPreset,
          message: 'Returning to preset ' + originPreset + '…',
        });
        const backRes = await env.loadAndSettlePreset(originPreset, { timeoutMs: presetTimeoutMs, retries: 1, originRestore: true });
        originRestored = Boolean(backRes && backRes.ok);
        if (backRes && backRes.dirty) dirtyLatched = true;
        if (!env.isStillConnected()) {
          disconnected = true;
          interruptReason = 'Pedal disconnected while returning to preset ' + originPreset + '.';
        } else if (!originRestored) {
          originRestoreWarning = 'Could not return to origin Preset ' + originPreset + '; Mute Guitar Output was kept ON for safety. Switch back to your preset and check Mute before playing.'
            + (backRes && backRes.refused ? ' ' + backRes.error : '');
          errors.push({ preset: originPreset, message: originRestoreWarning });
        }
      }

      if (!disconnected && env.isStillConnected() && muteWasForcedOn) {
        if (!originRestored && !originSkippedEmpty) {
          // Failed origin restore: DO NOT silently unmute onto the wrong preset!
          muteRestored = false;
          muteRestoreWarning = originRestoreWarning;
        } else if (unsavedEdits()) {
          muteRestored = false;
          muteRestoreWarning = 'Unsaved edits are on the pedal, so Mute Guitar Output was kept ON. Save or discard them, then turn Mute off.';
          errors.push({ preset: null, message: muteRestoreWarning });
        } else {
          emitProgress({
            phase: 'restore-mute',
            done,
            total: totalUsed,
            currentPreset: originPreset,
            message: 'Restoring Mute Guitar Output…',
          });
          const unmuteRes = await env.setAndConfirmMuteOutput(false, {
            timeoutMs: muteTimeoutMs,
            retries: 1,
            guard: () => (unsavedEdits() ? 'Unsaved edits appeared before restoring Mute OFF.' : ''),
          });
          if (unmuteRes && unmuteRes.confirmed && isFreshMuteRaw(unmuteRes, 0)) {
            muteRestored = true;
          } else {
            muteRestored = false;
            muteRestoreWarning = 'Backup finished, but Mute Guitar Output could not be confirmed OFF (type 66 field 16 === 0). Check/restore Mute before playing.';
            errors.push({ preset: null, message: muteRestoreWarning });
          }
        }
      }
    } else {
      originRestored = false;
      if (muteWasForcedOn) muteRestored = false;
    }

    // 7. FINALIZE & VALIDATE against format/backup.schema.json
    const finishedAt = isoNow();
    const backupDoc = buildBackupDocument({
      formatVersion: root.NanoPresetFormat ? root.NanoPresetFormat.VERSION : '1.0-draft.1',
      appVersion,
      firmware,
      exportedAt: finishedAt,
      pedal: makePedal(),
      entriesByNumber,
    });
    const backupJson = JSON.stringify(backupDoc, null, 2) + '\n';
    const checkRes = checker ? checker.check(backupJson) : { ok: true, errors: [], warnings: [] };
    const needRecoveryBanner = Boolean(disconnected || (muteWasForcedOn && !muteRestored));
    const originFailed = Boolean(!originRestored && !originSkippedEmpty && !disconnected);

    if (!checkRes.ok) {
      const schemaErr = 'Backup schema validation failed: ' + checkRes.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' ');
      errors.push({ preset: null, message: schemaErr });
      await safeStorageSave({
        backupId,
        manifest: buildManifest({
          state: 'failed',
          inProgress: false,
          interrupted: Boolean(disconnected || cancelled || originFailed),
          incomplete: true,
          finishedAt,
          originSkippedEmpty,
          originalMuteOutput: effectiveOriginalMute,
          muteConfirmed,
          muteWasForcedOn,
          muteRestored,
          lastCompletedPreset,
        }),
        interruptedMarker: needRecoveryBanner ? {
          backupId,
          state: disconnected ? 'interrupted' : 'mute_unrestored',
          startedAt,
          updatedAt: finishedAt,
          originPreset,
          originalMuteOutput: effectiveOriginalMute,
          muteConfirmed,
          muteWasForcedOn,
          muteRestored,
          lastCompletedPreset,
          reason: interruptReason || originRestoreWarning || muteRestoreWarning || schemaErr,
        } : null,
      });
      emitState(STATES.FAILED);
      return {
        ok: false,
        state: STATES.FAILED,
        code: 'schema_invalid',
        error: schemaErr,
        schemaErrors: checkRes.errors,
        backupId,
        switchedAny,
        originPreset,
        originRestored,
        originSkippedEmpty,
        originNote,
        originRestoreWarning,
        originalMuteOutput: effectiveOriginalMute,
        muteConfirmed,
        muteWasForcedOn,
        muteRestored,
        muteRestoreWarning,
      };
    }

    const counts = countStatuses(entriesByNumber);
    const finalState = disconnected
      ? STATES.INTERRUPTED
      : storageFailureError
        ? STATES.FAILED
        : cancelled
          ? STATES.CANCELLED
          : (dirtyStop || originFailed || (muteWasForcedOn && !muteRestored))
            ? STATES.PARTIAL
            : backupDoc.complete
              ? STATES.DONE
              : STATES.PARTIAL;
    const manifestState = disconnected
      ? 'interrupted'
      : storageFailureError
        ? 'failed'
        : cancelled
          ? 'cancelled'
          : (dirtyStop || originFailed || (muteWasForcedOn && !muteRestored))
            ? 'partial'
            : backupDoc.complete
              ? 'complete'
              : 'partial';
    const interruptedMarker = needRecoveryBanner ? {
      backupId,
      state: disconnected ? 'interrupted' : 'mute_unrestored',
      startedAt,
      updatedAt: finishedAt,
      originPreset,
      originalMuteOutput: effectiveOriginalMute,
      muteConfirmed,
      muteWasForcedOn,
      muteRestored,
      lastCompletedPreset,
      reason: interruptReason || originRestoreWarning || muteRestoreWarning || 'Backup was interrupted.',
    } : null;

    const finalManifest = buildManifest({
      state: manifestState,
      inProgress: false,
      interrupted: Boolean(disconnected || cancelled || dirtyStop || originFailed || Boolean(storageFailureError)),
      incomplete: !backupDoc.complete || Boolean(storageFailureError),
      finishedAt,
      originSkippedEmpty,
      originalMuteOutput: effectiveOriginalMute,
      muteConfirmed,
      muteWasForcedOn,
      muteRestored,
      lastCompletedPreset,
      counts,
    });

    const saved = await safeStorageSave({
      backupId,
      backup: backupDoc,
      manifest: finalManifest,
      interruptedMarker,
    });
    if (!saved.ok) {
      const saveErr = storageFailureError
        ? storageFailureError + ' (Final save also failed: ' + saved.error + ')'
        : saved.error;
      errors.push({ preset: null, message: saved.error });
      emitState(STATES.FAILED);
      return {
        ok: false,
        state: STATES.FAILED,
        code: 'storage_write_failed',
        error: saveErr,
        backupId,
        counts,
        bypassedUnreadSlots,
        errors,
        switchedAny,
        originPreset,
        originRestored,
        originSkippedEmpty,
        originNote,
        originRestoreWarning,
        originalMuteOutput: effectiveOriginalMute,
        muteConfirmed,
        muteWasForcedOn,
        muteRestored,
        muteRestoreWarning,
        interruptedMarker,
      };
    }

    const overallOk = !disconnected && !cancelled && !dirtyStop && !storageFailureError && !originFailed && !(muteWasForcedOn && !muteRestored);
    emitState(finalState);
    return {
      ok: overallOk,
      state: finalState,
      ...(storageFailureError ? { code: 'storage_write_failed', error: storageFailureError } : {}),
      ...(originFailed ? { code: 'origin_restore_failed', error: originRestoreWarning } : {}),
      ...(dirtyStop ? { code: 'dirty', error: originRestoreWarning || muteRestoreWarning || UNSAVED_STOP } : {}),
      backupId,
      complete: backupDoc.complete,
      backup: backupDoc,
      manifest: saved.manifest || finalManifest,
      counts,
      bypassedUnreadSlots,
      errors,
      warnings: checkRes.warnings || [],
      originPreset,
      originRestored,
      originSkippedEmpty,
      originNote,
      originRestoreWarning,
      originalMuteOutput: effectiveOriginalMute,
      muteConfirmed,
      muteWasForcedOn,
      muteRestored,
      muteRestoreWarning,
      interruptedMarker,
      switchedAny,
      bytes: saved.bytes || 0,
    };
  }

  // ------------------------------------------------------------------ Phase D: Full & Selected-Preset Restore

  function generateRunToken() {
    const bytes = new Uint8Array(12);
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return 'r_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function trimUtf8Bytes(str, maxBytes) {
    const enc = new TextEncoder();
    let out = '';
    for (const ch of String(str || '')) {
      if (enc.encode(out + ch).length > maxBytes) break;
      out += ch;
    }
    return out;
  }

  function captureKeyFor(capture) {
    if (!capture || typeof capture !== 'object') return '';
    const h = normHash(capture.hash);
    if (h) return 'hash:' + h;
    const n = String(capture.name || '').trim().toLowerCase();
    return n ? 'name:' + n : '';
  }

  function cabKeyFor(cab) {
    if (!cab || typeof cab !== 'object') return '';
    const n = String(cab.name || '').trim().toLowerCase();
    return n ? 'cab:' + n : '';
  }

  // Strictly validates a loaded backup + manifest BEFORE dry-run or restore (fail closed!).
  function validateBackupForRestore({ backupId, backup, manifest, manifestInvalid = false, digestVerified = false, manifestError = null, checker }) {
    if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
      return { ok: false, code: 'backup_missing', error: 'Backup data is missing or unreadable.' };
    }
    if (manifestInvalid || !manifest || typeof manifest !== 'object') {
      return {
        ok: false,
        code: 'manifest_invalid',
        error: 'Cannot restore: backup manifest is missing or invalid (' + (manifestError || 'integrity not verified') + ').',
      };
    }
    if (manifest.state === 'in_progress' || manifest.inProgress === true) {
      return {
        ok: false,
        code: 'backup_in_progress',
        error: 'Cannot restore: this backup is still marked in progress and has no finalized SHA-256 digest.',
      };
    }
    const sha = typeof manifest.backupSha256 === 'string' && HASH_RE.test(manifest.backupSha256) ? manifest.backupSha256 : null;
    if (!sha || digestVerified !== true) {
      return {
        ok: false,
        code: 'digest_unverified',
        error: 'Cannot restore: backup SHA-256 digest could not be verified (' + (manifestError || 'missing or malformed digest') + ').',
      };
    }
    let warnings = [];
    if (checker) {
      const checked = checker.check(JSON.stringify(backup));
      if (!checked.ok || checked.kind !== 'backup') {
        const msg = (checked.errors || []).map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' ')
          || 'Backup failed format validation.';
        return {
          ok: false,
          code: 'format_invalid',
          error: 'Cannot restore: ' + msg,
          errors: checked.errors || [],
        };
      }
      warnings = checked.warnings || [];
    }
    if (!Array.isArray(backup.presets) || backup.presets.length === 0) {
      return { ok: false, code: 'backup_empty', error: 'Cannot restore: backup contains no preset entries.' };
    }

    const counts = { ok: 0, empty: 0, partial: 0, failed: 0 };
    for (const e of backup.presets) {
      if (e && Object.prototype.hasOwnProperty.call(counts, e.status)) counts[e.status]++;
    }
    return {
      ok: true,
      backupId: backupId || manifest.backupId || null,
      backupSha256: sha,
      backup,
      manifest,
      warnings,
      summary: {
        exportedAt: (backup.origin && backup.origin.exportedAt) || manifest.finishedAt || manifest.startedAt || null,
        firmware: (backup.origin && backup.origin.firmware) || manifest.firmware || null,
        complete: Boolean(backup.complete),
        counts,
      },
    };
  }

  function checkRestorePreflight(env) {
    if (!env || !env.isConnected || !env.isConnected()) {
      return { ok: false, code: 'disconnected', message: 'Connect your Nano Cortex before restoring a backup.' };
    }
    if (env.isBusy && env.isBusy()) {
      const why = (env.busyReason && env.busyReason()) || 'Wait for the current pedal operation to finish before restoring.';
      return { ok: false, code: 'busy', message: why };
    }
    if (env.isListReady && !env.isListReady()) {
      const why = (env.listUnknownReason && env.listUnknownReason()) || 'The preset list and positions have not finished reading from the pedal yet. Wait a moment or click Refresh.';
      return { ok: false, code: 'list_unknown', message: why };
    }
    if (env.isDirty && env.isDirty()) {
      return {
        ok: false,
        code: 'dirty',
        message: 'Save or discard your unsaved edits first: restoring switches and overwrites presets, which would discard unsaved edits.',
      };
    }
    const originPreset = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
    if (!Number.isInteger(originPreset) || originPreset < 1 || originPreset > 64) {
      return { ok: false, code: 'list_unknown', message: 'The currently loaded preset is not known yet. Wait a moment or click Refresh.' };
    }
    return { ok: true, originPreset };
  }

  // Dry-run conflict & diff analyzer: compares backup against the connected pedal BEFORE writing a single byte.
  function analyzeRestoreDryRun({
    backup,
    pedal,
    localIrMap = null,
    mode = 'full',
    selectedSlots = null,
    formatWarnings = [],
  }) {
    const byNum = new Map();
    for (const entry of (backup && backup.presets) || []) {
      if (entry && Number.isInteger(entry.number) && entry.number >= 1 && entry.number <= 64) {
        byNum.set(entry.number, entry);
      }
    }

    const wantedNums = mode === 'selected' && Array.isArray(selectedSlots)
      ? [...new Set(selectedSlots.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 64 && byNum.has(n)))].sort((a, b) => a - b)
      : [...byNum.keys()].sort((a, b) => a - b);

    const captureSlots = (pedal && pedal.captureSlots) || new Map();
    const cabSlots = (pedal && pedal.cabSlots) || new Map();
    const libFactory = (pedal && pedal.libraryFactory) || [];
    const libUser = (pedal && pedal.libraryUser) || [];
    const libAllCaps = [...libFactory.map((x) => ({ ...x, kind: 'factory' })), ...libUser.map((x) => ({ ...x, kind: 'user' }))];
    const irFactory = (pedal && pedal.irFactory) || [];
    const irUser = (pedal && pedal.irUser) || [];
    const libAllIrs = [...irFactory.map((x) => ({ ...x, kind: 'irFactory' })), ...irUser.map((x) => ({ ...x, kind: 'irUser' }))];
    const emptyPresets = (pedal && pedal.emptyPresets instanceof Set) ? pedal.emptyPresets : new Set();

    const slotHasCaptureName = (name) => {
      if (!name) return false;
      for (const v of captureSlots.values()) if (sameName(v, name)) return true;
      return false;
    };
    const slotHasCabName = (name) => {
      if (!name) return false;
      for (const v of cabSlots.values()) if (sameName(v, name)) return true;
      return false;
    };

    const missingCapMap = new Map();
    const missingCabMap = new Map();
    const toDelete = [];
    const alreadyEmpty = [];
    const skippedFailed = [];
    const targetSlots = [];

    for (const n of wantedNums) {
      const entry = byNum.get(n);
      if (!entry) continue;
      if (entry.status === 'failed' || (entry.status !== 'empty' && !entry.preset)) {
        skippedFailed.push(n);
        continue;
      }
      targetSlots.push(n);
      if (entry.status === 'empty') {
        if (!emptyPresets.has(n)) toDelete.push(n);
        else alreadyEmpty.push(n);
        continue;
      }

      const p = entry.preset;
      // Check capture availability (hash first, then exact name)
      if (p.capture && p.capture.on) {
        const wantHash = normHash(p.capture.hash);
        const wantName = String(p.capture.name || '').trim();
        let foundInSlot = false;
        let inLibrary = false;

        if (wantHash) {
          if (pedal && pedal.currentCapture && normHash(pedal.currentCapture.id) === wantHash && pedal.activeCaptureSlot) {
            foundInSlot = true;
          }
          const libByHash = libAllCaps.find((it) => normHash(it.hash) === wantHash);
          if (libByHash) {
            inLibrary = true;
            if (slotHasCaptureName(libByHash.name)) foundInSlot = true;
          }
        }
        if (!foundInSlot && wantName) {
          if (slotHasCaptureName(wantName)) foundInSlot = true;
          else if (!inLibrary && libAllCaps.some((it) => sameName(it.name, wantName))) inLibrary = true;
        }

        if (!foundInSlot) {
          const key = captureKeyFor(p.capture);
          if (key) {
            const existing = missingCapMap.get(key);
            if (existing) {
              if (!existing.usedByPresets.includes(n)) existing.usedByPresets.push(n);
            } else {
              missingCapMap.set(key, {
                key,
                name: wantName || (wantHash ? wantHash.slice(0, 12) + '…' : 'Unnamed capture'),
                hash: wantHash,
                cloudId: normUuid(p.capture.cloudId),
                inLibrary,
                usedByPresets: [n],
                defaultChoice: 'keep',
              });
            }
          }
        }
      }

      // Check cab / IR availability (exact name match)
      if (p.cab && p.cab.on) {
        const wantName = String(p.cab.name || '').trim();
        const foundInSlot = wantName ? slotHasCabName(wantName) : false;
        const inLibrary = !foundInSlot && wantName ? libAllIrs.some((it) => sameName(it.name, wantName)) : false;
        if (!foundInSlot && wantName) {
          const key = cabKeyFor(p.cab);
          const wavMd5 = p.cab.wav && typeof p.cab.wav.md5 === 'string' && MD5_RE.test(p.cab.wav.md5.toLowerCase())
            ? p.cab.wav.md5.toLowerCase() : null;
          const localIr = localIrMap
            ? (localIrMap.get(key) || (wavMd5 ? localIrMap.get('md5:' + wavMd5) : null) || null)
            : null;
          const existing = missingCabMap.get(key);
          if (existing) {
            if (!existing.usedByPresets.includes(n)) existing.usedByPresets.push(n);
            if (!existing.localIr && localIr) existing.localIr = localIr;
            if (!existing.wavMd5 && wavMd5) existing.wavMd5 = wavMd5;
          } else {
            missingCabMap.set(key, {
              key,
              name: wantName,
              source: p.cab.source || 'unknown',
              cloudId: normUuid(p.cab.cloudId),
              wavMd5: wavMd5 || (localIr && localIr.md5) || null,
              localIr: localIr && localIr.found ? localIr : null,
              inLibrary,
              usedByPresets: [n],
              defaultChoice: 'keep',
            });
          }
        }
      }
    }

    // Shared slot diffs (OFF by default unless user explicitly enables restoreSlots!)
    const captureSlotDiffs = [];
    for (const cs of (backup && backup.pedal && backup.pedal.captureSlots) || []) {
      if (!cs || !Number.isInteger(cs.slot) || cs.slot < 1 || cs.slot > 25 || !cs.name) continue;
      const curName = String(captureSlots.get(cs.slot) || '').trim();
      if (!sameName(curName, cs.name)) {
        const wantHash = normHash(cs.hash);
        const libItem = (wantHash && libAllCaps.find((it) => normHash(it.hash) === wantHash))
          || libAllCaps.find((it) => sameName(it.name, cs.name))
          || null;
        captureSlotDiffs.push({
          slot: cs.slot,
          backupName: cs.name,
          backupHash: wantHash,
          currentName: curName || '(empty)',
          inLibrary: Boolean(libItem),
          libItem,
        });
      }
    }

    const cabSlotDiffs = [];
    for (const bs of (backup && backup.pedal && backup.pedal.cabSlots) || []) {
      if (!bs || !Number.isInteger(bs.slot) || bs.slot < 1 || bs.slot > 5 || !bs.name) continue;
      const curName = String(cabSlots.get(bs.slot) || '').trim();
      const nameDiffers = !sameName(curName, bs.name);
      const hasMicTarget = bs.source === 'factory' && Boolean(bs.mic) && Number.isInteger(bs.position);
      if (nameDiffers || hasMicTarget) {
        const libItem = libAllIrs.find((it) => sameName(it.name, bs.name)) || null;
        cabSlotDiffs.push({
          slot: bs.slot,
          backupName: bs.name,
          currentName: curName || '(empty)',
          nameDiffers,
          backupMic: hasMicTarget ? bs.mic : null,
          backupPosition: hasMicTarget ? bs.position : null,
          inLibrary: Boolean(libItem),
          libItem,
        });
      }
    }

    // Footswitch diffs
    const footswitchDiffs = [];
    const bkFs = (backup && backup.pedal && backup.pedal.footswitches) || {};
    const curFs = (pedal && pedal.footswitches) || {};
    for (const fs of FOOTSWITCH_KEYS) {
      const want = Number.isInteger(bkFs[fs.label]) && bkFs[fs.label] >= 1 && bkFs[fs.label] <= 64 ? bkFs[fs.label] : null;
      const cur = Number.isInteger(curFs[fs.label]) && curFs[fs.label] >= 1 && curFs[fs.label] <= 64 ? curFs[fs.label] : null;
      if (want !== null && want !== cur) {
        footswitchDiffs.push({ key: fs.key, label: fs.label, backupPreset: want, currentPreset: cur });
      }
    }

    const counts = { ok: 0, empty: 0, partial: 0, failed: 0 };
    for (const e of (backup && backup.presets) || []) {
      if (e && Object.prototype.hasOwnProperty.call(counts, e.status)) counts[e.status]++;
    }

    return {
      mode,
      summary: {
        exportedAt: (backup && backup.origin && backup.origin.exportedAt) || null,
        firmware: (backup && backup.origin && backup.origin.firmware) || null,
        complete: Boolean(backup && backup.complete),
        counts,
        warnings: (formatWarnings || []).map((w) => (typeof w === 'string' ? w : ((w.path ? w.path + ': ' : '') + w.message))),
      },
      targetSlots,
      emptySlotOps: { toDelete, alreadyEmpty },
      skippedFailed,
      missingCaptures: [...missingCapMap.values()],
      missingCabs: [...missingCabMap.values()],
      slotDiffs: { captureSlots: captureSlotDiffs, cabSlots: cabSlotDiffs },
      footswitchDiffs,
      cabRelinkWarning: RESTORE_CAB_RELINK_WARNING,
    };
  }

  // Exact Phase D verification comparator (§6.5):
  //   - ±0 tolerance for integer/byte/enum controls (amp, capture.volume.raw, gate.reduction.raw, expression, enums)
  //   - ±1e-4 tolerance for float32 0..1 controls (cab level/HPF/LPF raw, FX param raw)
  //   - ±0.05 BPM tempo tolerance (NanOS 2.3+) or ±0 (pre-2.3)
  //   - Exact UTF-8 name match (trimmed to 64 bytes)
  //   - cabSlot -1 -> N normalization recorded as verified_with_warnings (NOT mismatch!) when cab name matches
  //   - Bypassed unread FX slots & unknown newer FX & skipped missing refs intentionally ignored
  function compareRestoredPreset({
    expectedPreset,
    plan,
    options = {},
    actual,
    presetIO,
    fwAtLeast23 = true,
  }) {
    const diffs = [];
    const warnings = [];
    if (!actual || !expectedPreset || !plan) {
      return { status: 'mismatch', diffs: ['No fresh pedal state was received to verify the restored preset.'], warnings };
    }

    const missingCapture = options.missingCapture || 'keep';
    const missingCab = options.missingCab || 'keep';
    const applyCabMic = Boolean(options.applyCabMic);
    const applyExpression = Boolean(options.applyExpression);

    // Preset name (exact UTF-8 trimmed to 64 bytes)
    const wantName = trimUtf8Bytes(String(expectedPreset.name || '').trim(), 64);
    if (actual.name !== undefined && actual.name !== null) {
      const gotName = trimUtf8Bytes(String(actual.name).trim(), 64);
      if (gotName !== wantName) {
        diffs.push('Preset name read back as “' + gotName + '” (expected “' + wantName + '”).');
      }
    }

    // Gate (±0 int/byte/bool)
    if (Boolean(actual.gate && actual.gate.on) !== Boolean(plan.gate.on)) {
      diffs.push('Gate is ' + (actual.gate && actual.gate.on ? 'on' : 'off') + ' (expected ' + (plan.gate.on ? 'on' : 'off') + ').');
    }
    if (!actual.gate || actual.gate.raw === null || actual.gate.raw === undefined) {
      diffs.push('Gate reduction could not be verified from read-back.');
    } else if (Math.round(Number(actual.gate.raw)) !== Math.round(Number(plan.gate.raw))) {
      diffs.push('Gate reduction raw read back as ' + actual.gate.raw + ' (expected ' + plan.gate.raw + ').');
    }

    // Amp knobs (±0 byte)
    const ampKeys = (presetIO && presetIO.AMP_KEYS) || ['gain', 'bass', 'mid', 'treble', 'level'];
    for (const k of ampKeys) {
      const got = Math.round(Number(actual.amp && actual.amp[k]));
      const want = Math.round(Number(plan.amp[k]));
      if (!Number.isFinite(got) || got !== want) {
        diffs.push('Amp ' + k + ' raw read back as ' + got + ' (expected ' + want + ').');
      }
    }

    // Capture
    const capApplied = plan.capture.action !== 'missing' || missingCapture === 'bypass';
    if (capApplied) {
      const wantCapOn = plan.capture.action === 'select-slot';
      if (Boolean(actual.capture && actual.capture.on) !== wantCapOn) {
        diffs.push('Capture is ' + (actual.capture && actual.capture.on ? 'on' : 'off') + ' (expected ' + (wantCapOn ? 'on' : 'off') + ').');
      } else if (wantCapOn && plan.capture.name) {
        if (!actual.capture || !actual.capture.name) diffs.push('Capture name could not be verified from read-back.');
        else if (!sameName(actual.capture.name, plan.capture.name)) diffs.push('Capture read back as “' + actual.capture.name + '” (expected “' + plan.capture.name + '”).');
      }
    }
    const gotCapVolRaw = actual.capture && actual.capture.volumeRaw !== undefined && actual.capture.volumeRaw !== null
      ? Math.round(Number(actual.capture.volumeRaw))
      : (presetIO ? presetIO.captureDbToRaw((actual.capture && actual.capture.volumeDb) || 0) : Math.round(Number(plan.capture.volumeRaw)));
    if (gotCapVolRaw !== Math.round(Number(plan.capture.volumeRaw))) {
      diffs.push('Capture volume raw read back as ' + gotCapVolRaw + ' (expected ' + plan.capture.volumeRaw + ').');
    }

    // Cab / IR + firmware cabSlot -1 -> N normalization warning (NOT mismatch!)
    const cabApplied = plan.cab.action !== 'missing' || missingCab === 'bypass';
    const wantCabOn = cabApplied && plan.cab.action === 'select-slot';
    if (cabApplied) {
      if (Boolean(actual.cab && actual.cab.on) !== wantCabOn) {
        diffs.push('Cab / IR is ' + (actual.cab && actual.cab.on ? 'on' : 'off') + ' (expected ' + (wantCabOn ? 'on' : 'off') + ').');
      } else if (wantCabOn) {
        if (plan.cab.name) {
          if (!actual.cab || !actual.cab.name) diffs.push('Cab / IR name could not be verified from read-back.');
          else if (!sameName(actual.cab.name, plan.cab.name)) diffs.push('Cab / IR read back as “' + actual.cab.name + '” (expected “' + plan.cab.name + '”).');
        }
        // Detect firmware cabSlot -1 -> N normalization (logged as warning, NOT fatal mismatch!)
        const expectedUnlinked = expectedPreset.cab && expectedPreset.cab.slotHint === null && !expectedPreset.cab.fromLibrary;
        const gotSlot = actual.cab && Number.isInteger(actual.cab.slot) ? actual.cab.slot : null;
        if ((expectedUnlinked && gotSlot !== null && gotSlot >= 1) || (actual.cab && actual.cab.relinkedFromUnlinked)) {
          if (!plan.cab.name || sameName(actual.cab.name, plan.cab.name)) {
            warnings.push('Firmware relinked cabSlot from -1 to slot ' + (gotSlot || '?') + ' (“' + (actual.cab.name || plan.cab.name || '') + '”).');
          }
        }
        const expectMicPos = plan.cab.factory && (!plan.cab.micChange || applyCabMic);
        if (expectMicPos && plan.cab.wantMic) {
          if (actual.cab.micVerified === false || !actual.cab.mic) {
            diffs.push('Cab microphone could not be verified from read-back (expected “' + plan.cab.wantMic + '”).');
          } else if (!sameName(actual.cab.mic, plan.cab.wantMic)) {
            diffs.push('Cab microphone read back as “' + actual.cab.mic + '” (expected “' + plan.cab.wantMic + '”).');
          }
        }
        if (expectMicPos && plan.cab.wantPos) {
          if (actual.cab.micVerified === false || !actual.cab.position) {
            diffs.push('Cab mic position could not be verified from read-back (expected position ' + plan.cab.wantPos + ').');
          } else if (Number(actual.cab.position) !== Number(plan.cab.wantPos)) {
            diffs.push('Cab mic position read back as ' + actual.cab.position + ' (expected ' + plan.cab.wantPos + ').');
          }
        }
      }
    }

    // Cab tone float32 0..1 controls (±1e-4 tolerance!)
    if (wantCabOn && !(actual.cab && actual.cab.toneKnown)) {
      diffs.push('Cab level and filters could not be verified (no fresh cab settings reply).');
    } else if (actual.cab && actual.cab.toneKnown) {
      const gotLvlRaw = actual.cab.levelRaw !== undefined && actual.cab.levelRaw !== null
        ? Number(actual.cab.levelRaw)
        : (presetIO ? presetIO.cabLevelDbToRaw(actual.cab.levelDb) : null);
      const gotHpRaw = actual.cab.hpRaw !== undefined && actual.cab.hpRaw !== null
        ? Number(actual.cab.hpRaw)
        : (presetIO ? presetIO.cabFilterHzToRaw(actual.cab.highPassHz, 20, 800) : null);
      const gotLpRaw = actual.cab.lpRaw !== undefined && actual.cab.lpRaw !== null
        ? Number(actual.cab.lpRaw)
        : (presetIO ? presetIO.cabFilterHzToRaw(actual.cab.lowPassHz, 1000, 20000) : null);
      if (gotLvlRaw === null || !Number.isFinite(gotLvlRaw) || Math.abs(gotLvlRaw - plan.cab.tone.levelRaw) > FLOAT32_TOLERANCE) {
        diffs.push('Cab level raw read back as ' + (gotLvlRaw !== null ? gotLvlRaw.toFixed(6) : 'null') + ' (expected ' + plan.cab.tone.levelRaw.toFixed(6) + ').');
      }
      if (gotHpRaw === null || !Number.isFinite(gotHpRaw) || Math.abs(gotHpRaw - plan.cab.tone.hpRaw) > FLOAT32_TOLERANCE) {
        diffs.push('Cab high pass raw read back as ' + (gotHpRaw !== null ? gotHpRaw.toFixed(6) : 'null') + ' (expected ' + plan.cab.tone.hpRaw.toFixed(6) + ').');
      }
      if (gotLpRaw === null || !Number.isFinite(gotLpRaw) || Math.abs(gotLpRaw - plan.cab.tone.lpRaw) > FLOAT32_TOLERANCE) {
        diffs.push('Cab low pass raw read back as ' + (gotLpRaw !== null ? gotLpRaw.toFixed(6) : 'null') + ' (expected ' + plan.cab.tone.lpRaw.toFixed(6) + ').');
      }
    }

    // Effects (ZERO type-137 expected for bypassed FX; ±1e-4 float32 for active FX params, ±0 enum)
    const slots = (presetIO && presetIO.SLOTS) || ['pre1', 'pre2', 'post1', 'post2', 'post3'];
    for (const slot of slots) {
      const fx = plan.effects[slot];
      const act = actual.effects && actual.effects[slot];
      if (!fx) continue;
      if (fx.action === 'skip-newer') {
        warnings.push(slot + ': skipped unknown newer-firmware effect (id ' + fx.id + ').');
        continue;
      }
      if (!act) {
        diffs.push(slot + ': missing from pedal read-back.');
        continue;
      }
      if (fx.action === 'clear') {
        if (act.on) diffs.push(slot + ' is still on (expected empty / off).');
        else if (act.model && act.model !== 'None') {
          warnings.push(slot + ': switched off (firmware keeps existing model “' + act.model + '” when bypassed).');
        }
        continue;
      }
      if (!sameName(act.model, fx.model)) {
        diffs.push(slot + ' model read back as “' + (act.model || 'None') + '” (expected “' + fx.model + '”).');
      }
      if (Boolean(act.on) !== Boolean(fx.on)) {
        diffs.push(slot + ' (“' + fx.model + '”) is ' + (act.on ? 'on' : 'off') + ' (expected ' + (fx.on ? 'on' : 'off') + ').');
      }
      // ONLY verify params on switched-ON, non-unread FX slots (bypassed FX are NEVER queried with type 137!)
      if (fx.on && !fx.unread && fx.params.length > 0) {
        const fresh = act.paramsFresh !== undefined ? Boolean(act.paramsFresh) : Boolean(act.paramsKnown);
        if (!fresh) {
          diffs.push(slot + ' (“' + fx.model + '”) parameters could not be verified (no fresh reply).');
          continue;
        }
        if (!Array.isArray(act.params) || act.params.length < fx.params.length) {
          diffs.push(slot + ' (“' + fx.model + '”) parameter read-back incomplete (' + (Array.isArray(act.params) ? act.params.length : 0) + ' of ' + fx.params.length + ').');
        }
        for (const p of fx.params) {
          const ap = Array.isArray(act.params) ? act.params.find((x) => sameName(x.name, p.name)) : null;
          if (!ap) {
            diffs.push(slot + ' ' + fx.model + ' ' + p.name + ' missing from read-back.');
            continue;
          }
          if (p.isEnum) {
            const gotIdx = typeof ap.value === 'number'
              ? Math.round(ap.value)
              : (p.spec && p.spec.options ? p.spec.options.findIndex((o) => sameName(o, ap.value)) : -1);
            if (gotIdx !== Math.round(Number(p.value))) {
              diffs.push(slot + ' ' + fx.model + ' ' + p.name + ' read back as ' + ap.value + ' (expected ' + p.value + ').');
            }
          } else {
            const gotRaw = ap.raw !== undefined && ap.raw !== null && Number.isFinite(Number(ap.raw))
              ? Number(ap.raw)
              : (presetIO && p.spec ? presetIO.paramValueToRaw(p.spec, ap.value) : null);
            if (gotRaw === null || !Number.isFinite(gotRaw) || Math.abs(gotRaw - p.raw) > FLOAT32_TOLERANCE) {
              diffs.push(slot + ' ' + fx.model + ' ' + p.name + ' raw read back as ' + (gotRaw !== null ? gotRaw.toFixed(6) : 'null') + ' (expected ' + p.raw.toFixed(6) + ').');
            }
          }
        }
      }
    }

    // Tempo (±0.05 BPM on 2.3+, exact integer pre-2.3)
    if (plan.tempo.action === 'apply') {
      if (!Number.isFinite(Number(actual.tempo))) {
        diffs.push('Tempo could not be verified from read-back.');
      } else {
        const tol = fwAtLeast23 ? TEMPO_TOLERANCE_23 : 0;
        if (Math.abs(Number(actual.tempo) - Number(plan.tempo.bpm)) > tol) {
          diffs.push('Tempo read back as ' + actual.tempo + ' BPM (expected ' + plan.tempo.bpm + ' BPM).');
        }
      }
    }

    // Expression (ONLY verified when user explicitly opted in!)
    if (applyExpression && plan.expression && plan.expression.action === 'apply') {
      if (!actual.expression || !actual.expression.fresh) {
        diffs.push('Expression assignments could not be verified (no fresh reply).');
      } else {
        const sweepKeys = (presetIO && presetIO.SWEEP_KEYS) || [];
        const switchKeys = (presetIO && presetIO.SWITCH_KEYS) || [];
        for (const [coreKey, fmtKey] of sweepKeys) {
          const want = plan.expression.sweeps[coreKey];
          const got = actual.expression.sweeps && actual.expression.sweeps[coreKey];
          if (Boolean(want) !== Boolean(got)) {
            diffs.push('Expression sweep ' + fmtKey + ' mismatch on read-back.');
          } else if (want && got) {
            if (Math.round(got.heelRaw) !== Math.round(want.heelRaw)
              || Math.round(got.toeRaw) !== Math.round(want.toeRaw)
              || Boolean(got.inverted) !== Boolean(want.inverted)) {
              diffs.push('Expression sweep ' + fmtKey + ' values differed on read-back.');
            }
          }
        }
        for (const k of switchKeys) {
          const want = plan.expression.switches[k];
          const got = actual.expression.switches && actual.expression.switches[k];
          if (Boolean(want) !== Boolean(got)) {
            diffs.push('Expression switch ' + k + ' mismatch on read-back.');
          } else if (want && got) {
            const sameMode = got.mode === want.mode;
            const sameCfg = want.mode === 'switch'
              ? Boolean(got.inverted) === Boolean(want.inverted) && Boolean(got.latch) === Boolean(want.latch)
              : want.mode === 'stop'
                ? Math.round(Number(got.delayMs)) === Math.round(Number(want.delayMs))
                : Boolean(got.inverted) === Boolean(want.inverted) && Math.round(Number(got.delayMs)) === Math.round(Number(want.delayMs));
            if (!sameMode || !sameCfg) diffs.push('Expression switch ' + k + ' settings differed on read-back.');
          }
        }
      }
    }

    const status = diffs.length > 0 ? 'mismatch' : warnings.length > 0 ? 'verified_with_warnings' : 'verified';
    return { status, diffs, warnings };
  }

  function detectUnexpectedPedalChanges({ journal, currentPresetNames, currentEmptySet }) {
    if (!journal || !Array.isArray(journal.pendingSlots)) return [];
    const expNames = journal.expectedPresetNames || {};
    const expEmpty = new Set(Array.isArray(journal.expectedEmptySlots) ? journal.expectedEmptySlots : []);
    const changed = [];
    for (const slot of journal.pendingSlots) {
      const wasEmpty = expEmpty.has(slot);
      const nowEmpty = currentEmptySet instanceof Set ? currentEmptySet.has(slot) : false;
      const prevName = expNames[String(slot)] || null;
      const nowName = nowEmpty ? null : (currentPresetNames && typeof currentPresetNames.get === 'function' ? String(currentPresetNames.get(slot) || '').trim() || null : null);
      if (wasEmpty !== nowEmpty || (!wasEmpty && prevName && nowName && prevName !== nowName)) {
        changed.push({
          slot,
          expected: wasEmpty ? '(empty)' : (prevName || ('Preset ' + slot)),
          actual: nowEmpty ? '(empty)' : (nowName || ('Preset ' + slot)),
        });
      }
    }
    return changed;
  }

  // Exact Phase D restore state machine with resume journal, strict Mute ON/OFF verification,
  // read-back comparison + 1 retry on mismatch, and fail-closed cleanup.
  async function runRestore({
    validatedBackup,
    env,
    presetIO = root.NanoPresetIO,
    effects,
    options = {},
    resumeJournal = null,
    onState = () => {},
    onProgress = () => {},
    isCancelRequested = () => false,
    isUnmuteAborted = () => false,
    timing = {},
  }) {
    const muteTimeoutMs = Number.isFinite(Number(timing.muteTimeoutMs)) ? Number(timing.muteTimeoutMs) : 3000;
    const presetTimeoutMs = Number.isFinite(Number(timing.presetTimeoutMs)) ? Number(timing.presetTimeoutMs) : 5000;
    const listTimeoutMs = Number.isFinite(Number(timing.listTimeoutMs)) ? Number(timing.listTimeoutMs) : 10000;

    const emitState = (st) => { try { onState(st); } catch { /* ignore */ } };
    const emitProgress = (p) => { try { onProgress(p); } catch { /* ignore */ } };
    const isFreshMuteRaw = (res, wantRaw) => {
      if (!res || !res.ok || res.fresh !== true) return false;
      if (res.reportedMuteOutputRaw !== undefined) return res.reportedMuteOutputRaw === wantRaw;
      return res.reportedMuteOutput === (wantRaw === 1);
    };

    // 1. PRECHECK & VALIDATE BACKUP (fail closed!)
    emitState(RESTORE_STATES.PRECHECK);
    if (!validatedBackup || !validatedBackup.ok || !validatedBackup.backup || !validatedBackup.backupSha256) {
      emitState(RESTORE_STATES.FAILED);
      return {
        ok: false,
        state: RESTORE_STATES.FAILED,
        code: (validatedBackup && validatedBackup.code) || 'backup_unverified',
        error: (validatedBackup && validatedBackup.error) || 'Cannot restore: backup integrity was not verified.',
        switchedAny: false,
      };
    }

    const backupId = validatedBackup.backupId;
    const backupSha256 = validatedBackup.backupSha256;
    const backup = validatedBackup.backup;

    if (resumeJournal && (resumeJournal.backupId !== backupId || resumeJournal.backupSha256 !== backupSha256)) {
      emitState(RESTORE_STATES.FAILED);
      return {
        ok: false,
        state: RESTORE_STATES.FAILED,
        code: 'journal_backup_mismatch',
        error: 'Cannot resume: the backup on disk does not match the restore journal’s verified SHA-256 digest.',
        switchedAny: false,
      };
    }

    // P1 (8) defense-in-depth: validate resumeJournal slots & strict boolean flags before touching pedal!
    if (resumeJournal) {
      const boolKeys = [
        'originPresetWasEmpty', 'muteConfirmed', 'muteWasForcedOn', 'muteRestored', 'switchedAny',
        'restoreSlots', 'slotsDone', 'restoreFootswitches', 'footswitchesDone', 'applyExpression', 'ensureEmptyCleared',
      ];
      const badBool = boolKeys.find((k) => resumeJournal[k] !== undefined && typeof resumeJournal[k] !== 'boolean');
      const rTargets = Array.isArray(resumeJournal.targetSlots) ? resumeJournal.targetSlots : [];
      const rPending = Array.isArray(resumeJournal.pendingSlots) ? resumeJournal.pendingSlots : [];
      const rTargetSet = new Set(rTargets);
      const validTargets = rTargets.length >= 1 && rTargets.length <= 64
        && rTargets.every((n) => Number.isInteger(n) && n >= 1 && n <= 64)
        && rTargetSet.size === rTargets.length;
      const validPending = rPending.every((n) => Number.isInteger(n) && rTargetSet.has(n))
        && new Set(rPending).size === rPending.length;
      const validOriginalMute = resumeJournal.originalMuteOutput === null || typeof resumeJournal.originalMuteOutput === 'boolean';
      if (badBool || !validTargets || !validPending || !validOriginalMute) {
        emitState(RESTORE_STATES.FAILED);
        return {
          ok: false,
          state: RESTORE_STATES.FAILED,
          code: 'journal_invalid',
          error: 'Cannot resume: restore journal failed strict validation ('
            + (badBool ? ('non-boolean ' + badBool) : !validOriginalMute ? 'invalid originalMuteOutput' : 'pending/target slots invalid') + ').',
          switchedAny: false,
        };
      }
    }

    const pf = checkRestorePreflight(env);
    if (!pf.ok) {
      emitState(RESTORE_STATES.FAILED);
      return { ok: false, state: RESTORE_STATES.FAILED, code: pf.code, error: pf.message, switchedAny: false };
    }
    if (env.stopAudition) {
      const stopped = await env.stopAudition();
      if (!stopped || !env.isStillConnected()) {
        emitState(RESTORE_STATES.FAILED);
        return {
          ok: false,
          state: RESTORE_STATES.FAILED,
          code: 'audition_stop_failed',
          error: 'Could not stop the active audition before restoring. Nothing was changed.',
          switchedAny: false,
        };
      }
    }

    // Re-read fresh metadata list + library first (mandatory on both fresh restore and resume!)
    emitProgress({ phase: 'list', done: 0, total: 1, message: 'Reading current 64-preset list and library from pedal…' });
    const listRes = await env.readFreshListAndLibrary({ timeoutMs: listTimeoutMs });
    if (!env.isStillConnected() || !listRes || !listRes.ok) {
      emitState(RESTORE_STATES.FAILED);
      return {
        ok: false,
        state: RESTORE_STATES.FAILED,
        code: 'list_read_failed',
        error: (listRes && listRes.error) || 'Could not read the current 64-preset list and library from the pedal. Nothing was changed.',
        switchedAny: false,
      };
    }

    if (resumeJournal && !options.allowUnexpectedChanges) {
      const changed = detectUnexpectedPedalChanges({
        journal: resumeJournal,
        currentPresetNames: listRes.presetNames || (env.getPresetNames ? env.getPresetNames() : null),
        currentEmptySet: listRes.emptySet,
      });
      if (changed.length) {
        emitState(RESTORE_STATES.FAILED);
        return {
          ok: false,
          state: RESTORE_STATES.FAILED,
          code: 'unexpected_pedal_change',
          changedSlots: changed,
          error: 'The pedal changed unexpectedly while restore was paused (' + changed.map((c) => 'Preset ' + c.slot).join(', ') + ').',
          switchedAny: Boolean(resumeJournal.switchedAny),
        };
      }
    }

    // Build preset map and target slots
    const backupByNum = new Map();
    for (const e of backup.presets || []) {
      if (e && Number.isInteger(e.number) && e.number >= 1 && e.number <= 64) backupByNum.set(e.number, e);
    }

    const mode = resumeJournal ? resumeJournal.mode : (options.mode === 'selected' ? 'selected' : 'full');
    const restoreSlots = resumeJournal ? (resumeJournal.restoreSlots === true) : Boolean(options.restoreSlots);
    const restoreFootswitches = resumeJournal ? (resumeJournal.restoreFootswitches === true) : Boolean(options.restoreFootswitches);
    const applyExpression = resumeJournal ? (resumeJournal.applyExpression === true) : Boolean(options.applyExpression);
    const ensureEmptyCleared = resumeJournal ? (resumeJournal.ensureEmptyCleared !== false) : (options.ensureEmptyCleared !== false);
    const missingCaptureChoices = resumeJournal ? { ...(resumeJournal.missingCaptureChoices || {}) } : { ...(options.missingCaptureChoices || {}) };
    const missingCabChoices = resumeJournal ? { ...(resumeJournal.missingCabChoices || {}) } : { ...(options.missingCabChoices || {}) };

    const targetSlots = resumeJournal
      ? [...resumeJournal.targetSlots]
      : (mode === 'selected' && Array.isArray(options.selectedSlots)
        ? [...new Set(options.selectedSlots.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 64 && backupByNum.has(n)))].sort((a, b) => a - b)
        : [...backupByNum.keys()].sort((a, b) => a - b));

    if (!targetSlots.length) {
      emitState(RESTORE_STATES.FAILED);
      return { ok: false, state: RESTORE_STATES.FAILED, code: 'no_slots', error: 'No presets selected to restore.', switchedAny: false };
    }

    const runToken = resumeJournal ? resumeJournal.runToken : generateRunToken();
    const startedAt = resumeJournal ? resumeJournal.startedAt : isoNow();
    const originPreset = resumeJournal && resumeJournal.originPreset ? resumeJournal.originPreset : pf.originPreset;
    const originPresetWasEmpty = resumeJournal
      ? Boolean(resumeJournal.originPresetWasEmpty)
      : Boolean(listRes.emptySet && listRes.emptySet.has(originPreset));
    const originPresetName = resumeJournal
      ? resumeJournal.originPresetName
      : (originPresetWasEmpty ? null : ((env.getPresetName && env.getPresetName(originPreset)) || null));

    const completedSlots = resumeJournal ? { ...(resumeJournal.completedSlots || {}) } : {};
    const pendingSlots = resumeJournal
      ? [...resumeJournal.pendingSlots]
      : targetSlots.filter((n) => !completedSlots[String(n)]);
    const slotResults = resumeJournal && Array.isArray(resumeJournal.slotResults)
      ? resumeJournal.slotResults.map((r) => ({ ...r }))
      : [];
    const footswitchResults = resumeJournal && Array.isArray(resumeJournal.footswitchResults)
      ? resumeJournal.footswitchResults.map((r) => ({ ...r }))
      : [];
    let slotsDone = resumeJournal ? Boolean(resumeJournal.slotsDone) : !restoreSlots;
    let footswitchesDone = resumeJournal ? Boolean(resumeJournal.footswitchesDone) : !restoreFootswitches;
    let switchedAny = resumeJournal ? Boolean(resumeJournal.switchedAny) : false;

    let lastKnownExpectedList = null;
    const snapshotExpectedList = () => {
      if (!env.isStillConnected() && lastKnownExpectedList) return lastKnownExpectedList;
      const names = {};
      const emptyArr = [];
      for (let i = 1; i <= 64; i++) {
        const isEmp = Boolean(env.isPresetEmpty && env.isPresetEmpty(i));
        if (isEmp) {
          emptyArr.push(i);
          names[String(i)] = null;
        } else {
          names[String(i)] = (env.getPresetName && env.getPresetName(i)) || null;
        }
      }
      lastKnownExpectedList = { expectedPresetNames: names, expectedEmptySlots: emptyArr };
      return lastKnownExpectedList;
    };
    snapshotExpectedList();

    // FRESH Mute read BEFORE touching Mute or writing any preset!
    // originalMuteOutput starts as null until fresh read confirms exact 0 or 1 (never trust stale cache!).
    let originalMuteOutput = resumeJournal
      ? (typeof resumeJournal.originalMuteOutput === 'boolean' ? resumeJournal.originalMuteOutput : null)
      : null;
    let muteWasForcedOn = resumeJournal ? Boolean(resumeJournal.muteWasForcedOn) : false;
    let muteConfirmedOn = false;

    emitProgress({ phase: 'mute-read', done: 0, total: targetSlots.length, message: 'Reading current Mute Guitar Output state from pedal…' });
    const freshMute = await env.readFreshMuteOutput({ timeoutMs: muteTimeoutMs, retries: 1 });
    if (!env.isStillConnected() || !freshMute || !freshMute.ok || freshMute.fresh !== true
      || (freshMute.reportedMuteOutputRaw !== 0 && freshMute.reportedMuteOutputRaw !== 1)) {
      emitState(RESTORE_STATES.FAILED);
      return {
        ok: false,
        state: RESTORE_STATES.FAILED,
        code: 'mute_unreadable',
        error: (freshMute && freshMute.error) || 'Could not freshly confirm Mute Guitar Output (exact 0 or 1) from the pedal. Nothing was written or switched.',
        switchedAny,
      };
    }

    const currentMuteIsOn = freshMute.reportedMuteOutputRaw === 1;
    if (!resumeJournal) {
      originalMuteOutput = currentMuteIsOn;
      muteWasForcedOn = !currentMuteIsOn;
    }

    const makeJournal = (overrides = {}) => ({
      schemaVersion: 1,
      backupId,
      runToken,
      backupSha256,
      status: 'in_progress',
      mode,
      startedAt,
      updatedAt: isoNow(),
      originPreset,
      originPresetWasEmpty,
      originPresetName,
      originalMuteOutput,
      muteConfirmed: muteConfirmedOn,
      muteWasForcedOn,
      muteRestored: false,
      switchedAny,
      restoreSlots,
      slotsDone,
      restoreFootswitches,
      footswitchesDone,
      applyExpression,
      ensureEmptyCleared,
      missingCaptureChoices,
      missingCabChoices,
      targetSlots,
      pendingSlots: [...pendingSlots],
      currentSlot: null,
      completedSlots: { ...completedSlots },
      slotResults: slotResults.map((r) => ({ ...r })),
      footswitchResults: footswitchResults.map((r) => ({ ...r })),
      ...snapshotExpectedList(),
      reason: 'Restore in progress.',
      ...overrides,
    });

    const persistJournal = async (overrides = {}, { create = false } = {}) => {
      if (!env.journal || typeof env.journal.write !== 'function') return { ok: true };
      try {
        const res = await env.journal.write({
          backupId,
          runToken,
          create,
          journal: makeJournal(overrides),
        });
        return res && res.ok ? res : { ok: false, error: (res && res.error) || 'Could not persist restore-journal.json.' };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    };

    const clearJournal = async () => {
      if (!env.journal || typeof env.journal.clear !== 'function') return { ok: true, cleared: true };
      try {
        return await env.journal.clear({ backupId, runToken });
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    };

    // Persist initial restore-journal.json BEFORE sending Mute ON or any write!
    const initSave = await persistJournal(
      { status: 'in_progress', muteConfirmed: false, reason: 'Restore starting — confirming Mute Guitar Output ON.' },
      { create: !resumeJournal }
    );
    if (!initSave.ok) {
      emitState(RESTORE_STATES.FAILED);
      return {
        ok: false,
        state: RESTORE_STATES.FAILED,
        code: initSave.conflict ? 'journal_conflict' : 'journal_write_failed',
        error: 'Could not persist restore journal before starting: ' + initSave.error + ' Nothing was written or switched.',
        switchedAny,
      };
    }

    // 2. MUTE_OUTPUT — ALWAYS confirm exact type 66 field 16 === 1 before switching/writing!
    emitState(RESTORE_STATES.MUTE_OUTPUT);
    if (currentMuteIsOn) {
      muteConfirmedOn = true;
      if (typeof env.markMuteConfirmedOn === 'function') env.markMuteConfirmedOn(true);
    } else {
      emitProgress({ phase: 'mute', done: 0, total: targetSlots.length, message: 'Turning Mute Guitar Output ON and confirming…' });
      const muteRes = await env.setAndConfirmMuteOutput(true, { timeoutMs: muteTimeoutMs, retries: 1 });
      if (!muteRes || !muteRes.confirmed || !isFreshMuteRaw(muteRes, 1)) {
        const errMsg = (muteRes && muteRes.error) || 'Could not confirm Mute Guitar Output ON (type 66 field 16 === 1). Nothing was written or switched.';
        const freshConfirmedOff = Boolean(
          env.isStillConnected()
          && muteRes
          && muteRes.fresh === true
          && (muteRes.reportedMuteOutputRaw !== undefined ? muteRes.reportedMuteOutputRaw === 0 : muteRes.reportedMuteOutput === false)
        );
        const jRes = freshConfirmedOff && !resumeJournal
          ? await clearJournal()
          : await persistJournal({ status: 'mute_unrestored', muteConfirmed: false, muteWasForcedOn: true, reason: errMsg });
        const journalError = (!jRes || !jRes.ok) ? ((jRes && jRes.error) || 'Could not update restore-journal.json after Mute ON failed.') : '';
        emitState(RESTORE_STATES.FAILED);
        return {
          ok: false,
          state: RESTORE_STATES.FAILED,
          code: 'mute_unconfirmed',
          error: journalError ? (errMsg + ' (Journal error: ' + journalError + ')') : errMsg,
          ...(journalError ? { journalError } : {}),
          backupId,
          runToken,
          switchedAny,
          muteConfirmedOn: false,
        };
      }
      muteConfirmedOn = true;
      muteWasForcedOn = true;
      if (typeof env.markMuteConfirmedOn === 'function') env.markMuteConfirmedOn(true);
    }

    // P0 (1): Live mute confirmation check — NEVER stays latched after a later OFF or invalid type-66 report!
    const isLiveMuteConfirmedOn = () => {
      if (!muteConfirmedOn) return false;
      if (typeof env.isMuteConfirmedOn === 'function' && env.isMuteConfirmedOn() !== true) {
        muteConfirmedOn = false;
        return false;
      }
      return true;
    };

    const listToken = env.getListToken ? env.getListToken() : 0;
    // Latched: a later read that says clean does not undo it, so cleanup neither switches nor unmutes.
    let dirtyLatched = false;
    const unsavedEdits = () => dirtyLatched || (dirtyLatched = Boolean(env.isDirty && env.isDirty()));
    const canKeepGoing = () => {
      if (isUnmuteAborted && isUnmuteAborted()) return { ok: false, why: 'unmute_aborted' };
      if (isCancelRequested && isCancelRequested()) return { ok: false, why: 'cancelled' };
      if (!env.isStillConnected()) return { ok: false, why: 'disconnected' };
      if (!isLiveMuteConfirmedOn()) return { ok: false, why: 'mute_lost' };
      if (env.isListStillValid && !env.isListStillValid(listToken)) return { ok: false, why: 'list_changed' };
      return { ok: true, why: '' };
    };

    let pauseState = null;   // 'disconnected' | 'cancelled' | 'unmute_aborted' | 'mute_lost' | 'dirty' | 'list_changed' | 'storage_error'
    let pauseReason = '';
    let journalWriteError = '';
    const totalSlots = targetSlots.length;
    const completedCount = () => Object.keys(completedSlots).length;

    // P1 (9): Propagate journal write failure — never ignore failed persistence!
    const persistChecked = async (overrides = {}) => {
      const wr = await persistJournal(overrides);
      if (!wr.ok) {
        journalWriteError = wr.error || 'Could not persist restore-journal.json.';
        if (!pauseState) {
          pauseState = 'storage_error';
          pauseReason = journalWriteError;
        }
      }
      return wr;
    };

    const postMutePersist = await persistChecked({ status: 'in_progress', muteConfirmed: true, muteWasForcedOn, reason: 'Mute Guitar Output confirmed ON.' });

    try {
      // 3. OPTIONAL RESTORE_SLOTS (OFF by default — only runs if user opted in!)
      if (!pauseState && postMutePersist.ok && restoreSlots && !slotsDone) {
        emitState(RESTORE_STATES.RESTORE_SLOTS);
        const capSlotsToRestore = (backup.pedal && backup.pedal.captureSlots) || [];
        for (const cs of capSlotsToRestore) {
          const g = canKeepGoing();
          if (!g.ok) { pauseState = g.why; break; }
          if (!cs || !cs.name || !Number.isInteger(cs.slot)) continue;
          const curName = env.getCaptureSlotName ? env.getCaptureSlotName(cs.slot) : '';
          if (sameName(curName, cs.name)) continue;
          if (unsavedEdits()) { pauseState = 'dirty'; pauseReason = 'Preset became dirty before restoring capture slot ' + cs.slot + '.'; break; }
          emitProgress({ phase: 'slots', done: completedCount(), total: totalSlots, message: 'Restoring capture slot ' + cs.slot + ' (“' + cs.name + '”)…' });
          const r = env.restoreCaptureSlot ? await env.restoreCaptureSlot(cs) : { ok: false, error: 'Capture slot restore unavailable.' };
          slotResults.push({ kind: 'capture', slot: cs.slot, name: cs.name, ok: Boolean(r && r.ok), warning: (r && r.warning) || null, error: (r && r.error) || null });
          const gAfter = canKeepGoing();
          if (!gAfter.ok || (r && r.aborted)) {
            pauseState = !gAfter.ok ? gAfter.why : ((r && r.code) || 'mute_lost');
            pauseReason = (r && r.error) || 'Aborted during capture slot restore.';
            break;
          }
          if (!(await persistChecked({ slotsDone: false })).ok) break;
        }
        if (!pauseState) {
          const cabSlotsToRestore = (backup.pedal && backup.pedal.cabSlots) || [];
          for (const bs of cabSlotsToRestore) {
            const g = canKeepGoing();
            if (!g.ok) { pauseState = g.why; break; }
            if (!bs || !bs.name || !Number.isInteger(bs.slot)) continue;
            if (unsavedEdits()) { pauseState = 'dirty'; pauseReason = 'Preset became dirty before restoring cab slot ' + bs.slot + '.'; break; }
            emitProgress({ phase: 'slots', done: completedCount(), total: totalSlots, message: 'Restoring cab slot ' + bs.slot + ' (“' + bs.name + '”)…' });
            const r = env.restoreCabSlot ? await env.restoreCabSlot(bs) : { ok: false, error: 'Cab slot restore unavailable.' };
            slotResults.push({ kind: 'cab', slot: bs.slot, name: bs.name, ok: Boolean(r && r.ok), warning: (r && r.warning) || null, error: (r && r.error) || null });
            const gAfter = canKeepGoing();
            if (!gAfter.ok || (r && r.aborted)) {
              pauseState = !gAfter.ok ? gAfter.why : ((r && r.code) || 'mute_lost');
              pauseReason = (r && r.error) || 'Aborted during cab slot restore.';
              break;
            }
            if (!(await persistChecked({ slotsDone: false })).ok) break;
          }
        }
        if (!pauseState) {
          slotsDone = true;
          await persistChecked({ slotsDone: true });
        }
      }

      // 4. RESTORE_PRESETS
      if (!pauseState) {
        emitState(RESTORE_STATES.RESTORE_PRESETS);
        while (pendingSlots.length > 0) {
          const g = canKeepGoing();
          if (!g.ok) { pauseState = g.why; break; }

          const slotNum = pendingSlots[0];
          const entry = backupByNum.get(slotNum);
          if (!entry || entry.status === 'failed') {
            completedSlots[String(slotNum)] = {
              status: 'skipped',
              name: null,
              warnings: ['Backup entry for Preset ' + slotNum + ' had status “' + ((entry && entry.status) || 'missing') + '”; skipped.'],
              diffs: [],
              error: null,
            };
            pendingSlots.shift();
            if (!(await persistChecked({ currentSlot: null })).ok) break;
            continue;
          }

          // Guard against dirty state before switching/operating on a new slot!
          const curPresetBefore = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
          if (curPresetBefore !== slotNum && unsavedEdits()) {
            pauseState = 'dirty';
            pauseReason = 'Refused to switch away from dirty Preset ' + curPresetBefore + ' before restoring Preset ' + slotNum + '.';
            break;
          }

          const jp = await persistChecked({ currentSlot: slotNum, reason: 'Restoring Preset ' + slotNum + '…' });
          if (!jp.ok) break;

          // CASE A: backup status === 'empty'
          if (entry.status === 'empty') {
            const pedalEmptyNow = Boolean(env.isPresetEmpty && env.isPresetEmpty(slotNum));
            if (pedalEmptyNow) {
              completedSlots[String(slotNum)] = { status: 'skipped_already_empty', name: null, warnings: [], diffs: [], error: null };
              pendingSlots.shift();
              if (!(await persistChecked({ currentSlot: null })).ok) break;
              emitProgress({ phase: 'presets', done: completedCount(), total: totalSlots, currentPreset: slotNum, message: 'Preset ' + slotNum + ' already empty.' });
              continue;
            }
            if (!ensureEmptyCleared) {
              completedSlots[String(slotNum)] = { status: 'skipped', name: null, warnings: ['Empty-slot clearing was turned off.'], diffs: [], error: null };
              pendingSlots.shift();
              if (!(await persistChecked({ currentSlot: null })).ok) break;
              continue;
            }
            if (unsavedEdits()) {
              pauseState = 'dirty';
              pauseReason = 'Cannot delete Preset ' + slotNum + ' while unsaved edits are present.';
              break;
            }
            emitProgress({ phase: 'presets', done: completedCount(), total: totalSlots, currentPreset: slotNum, message: 'Clearing empty Preset ' + slotNum + '…' });
            switchedAny = true;
            const delRes = await env.deleteAndVerifyEmptyPreset(slotNum, { timeoutMs: listTimeoutMs });
            const gAfterDel = canKeepGoing();
            if (!gAfterDel.ok) { pauseState = gAfterDel.why; break; }
            if (delRes && delRes.ok && delRes.verifiedEmpty) {
              completedSlots[String(slotNum)] = { status: 'verified', name: '(empty)', warnings: [], diffs: [], error: null };
            } else {
              completedSlots[String(slotNum)] = {
                status: 'failed',
                name: '(empty)',
                warnings: [],
                diffs: [],
                error: (delRes && delRes.error) || ('Preset ' + slotNum + ' could not be confirmed empty after delete.'),
              };
            }
            pendingSlots.shift();
            if (!(await persistChecked({ currentSlot: null })).ok) break;
            continue;
          }

          // CASE B: backup status === 'ok' | 'partial'
          const targetPreset = entry.preset;
          const capKey = targetPreset.capture && targetPreset.capture.on ? captureKeyFor(targetPreset.capture) : '';
          const cabKey = targetPreset.cab && targetPreset.cab.on ? cabKeyFor(targetPreset.cab) : '';
          const capChoice = capKey && missingCaptureChoices[capKey] ? missingCaptureChoices[capKey] : 'keep';
          const cabChoice = cabKey && missingCabChoices[cabKey] ? missingCabChoices[cabKey] : 'keep';

          // Check whether this preset uses a missing capture/cab that user opted to SKIP
          const snap0 = env.buildPedalSnapshot();
          const plan0 = presetIO.planImport({ preset: targetPreset, pedal: snap0, effects });
          if (plan0.capture.action === 'missing' && capChoice === 'skip') {
            completedSlots[String(slotNum)] = {
              status: 'skipped',
              name: targetPreset.name,
              warnings: ['Skipped: missing capture “' + plan0.capture.name + '”.'],
              diffs: [],
              error: null,
            };
            pendingSlots.shift();
            if (!(await persistChecked({ currentSlot: null })).ok) break;
            emitProgress({ phase: 'presets', done: completedCount(), total: totalSlots, currentPreset: slotNum, message: 'Skipped Preset ' + slotNum + ' (missing capture).' });
            continue;
          }
          if (plan0.cab.action === 'missing' && cabChoice === 'skip') {
            completedSlots[String(slotNum)] = {
              status: 'skipped',
              name: targetPreset.name,
              warnings: ['Skipped: missing cab / IR “' + plan0.cab.name + '”.'],
              diffs: [],
              error: null,
            };
            pendingSlots.shift();
            if (!(await persistChecked({ currentSlot: null })).ok) break;
            emitProgress({ phase: 'presets', done: completedCount(), total: totalSlots, currentPreset: slotNum, message: 'Skipped Preset ' + slotNum + ' (missing cab / IR).' });
            continue;
          }

          let finalOutcome = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            const gAtt = canKeepGoing();
            if (!gAtt.ok) { pauseState = gAtt.why; break; }
            if (attempt > 0) {
              // Guard EVERY retry switch on live confirmed mute ON + !dirty + !cancelled!
              if (!isLiveMuteConfirmedOn() || (unsavedEdits())) {
                pauseState = unsavedEdits() ? 'dirty' : 'mute_lost';
                pauseReason = 'Aborted retry of Preset ' + slotNum + ' because pedal state was dirty or Mute ON was not confirmed.';
                break;
              }
            }
            emitProgress({
              phase: 'presets',
              done: completedCount(),
              total: totalSlots,
              currentPreset: slotNum,
              presetName: targetPreset.name,
              message: (attempt === 0 ? 'Restoring' : 'Retrying') + ' Preset ' + slotNum + ' · “' + targetPreset.name + '” (' + (completedCount() + 1) + ' of ' + totalSlots + ')…',
            });

            // 1. Load target slot i (P0-2: guard EVERY switch & retry on live confirmed mute ON + !dirty + !cancelled!)
            const curNow = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
            if (curNow !== slotNum) {
              if (!isLiveMuteConfirmedOn() || (unsavedEdits())) {
                pauseState = unsavedEdits() ? 'dirty' : 'mute_lost';
                pauseReason = 'Refused to switch to Preset ' + slotNum + ' while dirty or unmuted.';
                break;
              }
              switchedAny = true;
              const ld = await env.loadAndSettlePreset(slotNum, {
                timeoutMs: presetTimeoutMs,
                retries: 1,
                canSwitch: () => {
                  const gSw = canKeepGoing();
                  if (!gSw.ok) return gSw.why;
                  if (unsavedEdits()) return 'dirty';
                  return '';
                },
              });
              const gLd = canKeepGoing();
              if (!gLd.ok) { pauseState = gLd.why; break; }
              if (ld && ld.aborted) {
                pauseState = ld.code || 'cancelled';
                pauseReason = ld.error || ('Switch to Preset ' + slotNum + ' aborted.');
                break;
              }
              if (ld && ld.dirty) {
                dirtyLatched = true;
                pauseState = 'dirty';
                pauseReason = (ld.error || ('Could not load Preset ' + slotNum + '.')) + ' Unsaved edits may be on the pedal.';
                break;
              }
              if (!ld || !ld.ok) {
                finalOutcome = { status: 'failed', name: targetPreset.name, warnings: [], diffs: [], error: (ld && ld.error) || ('Could not load Preset ' + slotNum + '.') };
                break;
              }
            } else {
              switchedAny = true;
            }

            // 2. Plan & apply via shared PresetApplyPlan (ZERO type-137 reads/writes for bypassed FX; expression OFF by default!)
            const snap = env.buildPedalSnapshot();
            const plan = presetIO.planImport({ preset: targetPreset, pedal: snap, effects });
            const cabSlotFailed = Boolean(
              plan && plan.cab && Number.isInteger(plan.cab.slot)
              && slotResults.some((r) => r.kind === 'cab' && !r.ok && r.slot === plan.cab.slot)
            );
            const applyOpts = {
              missingCapture: capChoice === 'disable' ? 'bypass' : 'keep',
              missingCab: cabChoice === 'disable' ? 'bypass' : 'keep',
              applyCabMic: Boolean(restoreSlots && !cabSlotFailed),
              applyExpression: Boolean(applyExpression),
            };
            const applyRes = await env.applyPresetPlan({ slotNum, plan, options: applyOpts });
            const gAp = canKeepGoing();
            if (!gAp.ok) { pauseState = gAp.why; break; }
            if (!applyRes || !applyRes.ok) {
              if (applyRes && applyRes.aborted === 'disconnected') { pauseState = 'disconnected'; break; }
              if (applyRes && (applyRes.aborted === 'mute-lost' || applyRes.aborted === 'cancelled')) {
                pauseState = applyRes.aborted === 'mute-lost' ? 'mute_lost' : 'cancelled';
                pauseReason = applyRes.message || 'Apply stopped.';
                break;
              }
              finalOutcome = {
                status: 'failed',
                name: targetPreset.name,
                warnings: [],
                diffs: Array.isArray(applyRes && applyRes.failed) ? applyRes.failed.map((f) => 'Failed write: ' + f) : [],
                error: (applyRes && (applyRes.error || applyRes.message)) || ('Failed to apply settings to Preset ' + slotNum + '.'),
              };
              break;
            }
            // P1 (6): NEVER commit a partial preset via Save (type 3) when ANY apply step failed!
            if (Array.isArray(applyRes.failed) && applyRes.failed.length > 0) {
              finalOutcome = {
                status: 'failed',
                name: targetPreset.name,
                warnings: [],
                diffs: applyRes.failed.map((f) => 'Failed write: ' + f),
                error: 'Apply had ' + applyRes.failed.length + ' failed step' + (applyRes.failed.length === 1 ? '' : 's') + '; skipped Save (type 3) to avoid committing a partial preset.',
              };
              break;
            }

            // 3. Save preset i with backup name (type 3; handles preset 1 omitted field 3 as index 0!)
            const saveRes = await env.savePresetSlot(slotNum, targetPreset.name, { timeoutMs: listTimeoutMs });
            const gSv = canKeepGoing();
            if (!gSv.ok) { pauseState = gSv.why; break; }
            if (!saveRes || !saveRes.ok) {
              finalOutcome = {
                status: 'failed',
                name: targetPreset.name,
                warnings: [],
                diffs: [],
                error: (saveRes && saveRes.error) || ('Could not confirm saving Preset ' + slotNum + '.'),
              };
              break;
            }

            // 4. Reload & read back preset i from flash, then compare with exact tolerances
            const expectOnFxSlots = presetIO.SLOTS.filter((s) => plan.effects[s] && plan.effects[s].action === 'apply' && plan.effects[s].on && !plan.effects[s].unread);
            const expectCabTone = Boolean(plan.cab.action === 'select-slot' && plan.cab.on);
            const rb = await env.reloadAndReadBackPreset(slotNum, {
              timeoutMs: presetTimeoutMs,
              expectCabTone,
              expectOnFxSlots,
              readExpression: Boolean(applyExpression && plan.expression && plan.expression.action === 'apply'),
              canSwitch: () => {
                const gSw = canKeepGoing();
                if (!gSw.ok) return gSw.why;
                if (unsavedEdits()) return 'dirty';
                return '';
              },
            });
            const gRb = canKeepGoing();
            if (!gRb.ok) { pauseState = gRb.why; break; }
            if (rb && rb.aborted) {
              pauseState = rb.code || 'cancelled';
              pauseReason = rb.error || ('Reload of Preset ' + slotNum + ' aborted.');
              break;
            }

            if (rb && rb.dirty) dirtyLatched = true;
            if (rb && rb.refused) {   // asked again it says the same: nothing is applied or saved a second time
              finalOutcome = {
                status: 'failed',
                name: targetPreset.name,
                warnings: [],
                diffs: [],
                error: (rb.error || 'The pedal refused to reload the preset.') + ' Preset ' + slotNum + ' was saved but could not be verified.',
              };
              if (dirtyLatched) { pauseState = 'dirty'; pauseReason = finalOutcome.error; }
              break;
            }

            if (!rb || !rb.ok || !rb.actual) {
              finalOutcome = {
                status: 'mismatch',
                name: targetPreset.name,
                warnings: [],
                diffs: [(rb && rb.error) || ('Could not read back Preset ' + slotNum + ' after saving.')],
                error: null,
              };
              if (dirtyLatched) { pauseState = 'dirty'; pauseReason = (rb && rb.error) || 'The reload was not confirmed.'; }
              break;   // an unconfirmed reload is not followed by applying and saving again
            }

            const cmp = compareRestoredPreset({
              expectedPreset: targetPreset,
              plan,
              options: applyOpts,
              actual: rb.actual,
              presetIO,
              fwAtLeast23: env.fwAtLeast23 ? env.fwAtLeast23() : true,
            });
            finalOutcome = {
              status: cmp.status,
              name: targetPreset.name,
              warnings: cmp.warnings,
              diffs: cmp.diffs,
              error: null,
              retries: attempt,
            };
            if (cmp.status !== 'mismatch') break;
          }

          if (pauseState) break;
          completedSlots[String(slotNum)] = finalOutcome || { status: 'failed', name: targetPreset.name, warnings: [], diffs: [], error: 'Unknown restore error.' };
          pendingSlots.shift();
          if (!(await persistChecked({ currentSlot: null })).ok) break;
          emitProgress({ phase: 'presets', done: completedCount(), total: totalSlots, currentPreset: slotNum, presetName: targetPreset.name, message: 'Restored ' + completedCount() + ' of ' + totalSlots + ' presets…' });
        }
      }

      // 5. OPTIONAL RESTORE_FOOTSWITCHES
      if (!pauseState && restoreFootswitches && !footswitchesDone) {
        emitState(RESTORE_STATES.RESTORE_FOOTSWITCHES);
        const bkFs = (backup.pedal && backup.pedal.footswitches) || {};
        for (const fs of FOOTSWITCH_KEYS) {
          const g = canKeepGoing();
          if (!g.ok) { pauseState = g.why; break; }
          const want = bkFs[fs.label];
          if (!Number.isInteger(want) || want < 1 || want > 64) continue;
          const cur = env.getFootswitchPreset ? env.getFootswitchPreset(fs.key) : null;
          if (cur === want) continue;
          if (unsavedEdits()) { pauseState = 'dirty'; pauseReason = 'Preset dirty before footswitch ' + fs.label + ' restore.'; break; }
          emitProgress({ phase: 'footswitches', done: completedCount(), total: totalSlots, message: 'Assigning footswitch ' + fs.label + ' to Preset ' + want + '…' });
          const r = env.assignFootswitchQuiet ? await env.assignFootswitchQuiet(fs.key, want - 1) : { ok: false, error: 'Footswitch restore unavailable.' };
          footswitchResults.push({ label: fs.label, preset: want, ok: Boolean(r && r.ok), error: (r && r.error) || null });
          const gAfter = canKeepGoing();
          if (!gAfter.ok || (r && r.aborted)) {
            pauseState = !gAfter.ok ? gAfter.why : ((r && r.code) || 'mute_lost');
            pauseReason = (r && r.error) || 'Aborted during footswitch restore.';
            break;
          }
          if (!(await persistChecked({ footswitchesDone: false })).ok) break;
        }
        if (!pauseState) {
          footswitchesDone = true;
          await persistChecked({ footswitchesDone: true });
        }
      }
    } catch (err) {
      pauseState = 'storage_error';
      pauseReason = 'Unexpected error during restore: ' + ((err && err.message) || String(err));
    }

    // 6. RESTORE_ORIGIN_AND_MUTE (FAIL-CLOSED CLEANUP — P0-1, P0-2, P0-3!)
    //   - Return to origin ONLY if switchedAny && live mute confirmed ON && !dirty && !cancelled && origin still exists/non-empty
    //     (skip deleted/empty origin; fail closed on origin_changed / state_unconfirmed!).
    //   - ALWAYS require a FRESH unanimous origin verification before unmuting (never trust cached origin!).
    //   - Restore originalMuteOutput ONLY when origin verified AND originalMuteOutput is a known boolean,
    //     rechecking cancel, dirty, and conflicting state before EVERY OFF write/retry!
    //   - Keep restore-journal.json if paused/interrupted/mute unconfirmed; clear by matching (backupId, runToken) only!
    emitState(RESTORE_STATES.RESTORE_ORIGIN_AND_MUTE);
    let originVerified = false;
    let originSkippedEmpty = false;
    let originWarning = '';
    let muteRestored = !muteWasForcedOn;
    let muteRestoreWarning = '';
    let journalCleared = false;

    const cleanupStillAllowed = () => (
      !pauseState
      && !(isCancelRequested && isCancelRequested())
      && !(isUnmuteAborted && isUnmuteAborted())
      && env.isStillConnected()
      && isLiveMuteConfirmedOn()
      && !(unsavedEdits())
    );

    const verifyOriginUnanimous = async () => {
      if (!cleanupStillAllowed()) return { ok: false, reason: 'state_changed' };
      if (typeof env.verifyFreshOriginState === 'function') {
        const vr = await env.verifyFreshOriginState(originPreset, { timeoutMs: presetTimeoutMs });
        if (!vr || !vr.ok) return { ok: false, empty: Boolean(vr && vr.empty), reason: (vr && vr.reason) || 'state_unconfirmed' };
        return { ok: cleanupStillAllowed() && Number(env.getSelectedPreset()) === originPreset, reason: '' };
      }
      const confirmedHere = typeof env.confirmPresetSettled === 'function' ? await env.confirmPresetSettled(originPreset) : true;
      const isEmp = Boolean(env.isPresetEmpty && env.isPresetEmpty(originPreset));
      if (isEmp) return { ok: false, empty: true, reason: 'origin_empty' };
      const ok = Boolean(confirmedHere && cleanupStillAllowed() && Number(env.getSelectedPreset()) === originPreset);
      return { ok, reason: ok ? '' : 'state_unconfirmed' };
    };

    const paused = Boolean(pauseState);
    if (!paused && env.isStillConnected() && isLiveMuteConfirmedOn() && !(isCancelRequested && isCancelRequested()) && !(isUnmuteAborted && isUnmuteAborted())) {
      const dirtyNow = Boolean(unsavedEdits());
      const originEmptyNow = Boolean(env.isPresetEmpty && env.isPresetEmpty(originPreset));
      const curAfter = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);

      if (dirtyNow) {
        originVerified = false;
        originWarning = 'Origin preset could not be restored because unsaved edits remain on the pedal; Mute Guitar Output was kept ON for safety.';
      } else if (!switchedAny) {
        const vr = await verifyOriginUnanimous();
        if (vr.ok) {
          originVerified = true;
        } else {
          originVerified = false;
          originWarning = 'Could not freshly confirm origin Preset ' + originPreset + ' (' + (vr.reason || 'origin_changed') + '); Mute Guitar Output was kept ON for safety.';
        }
      } else if (originEmptyNow) {
        // Skip reloading deleted/empty origin! Because we switched away to other presets and cannot return to
        // the deleted/empty origin, fail closed and keep Mute ON rather than unmuting onto a different preset!
        originSkippedEmpty = true;
        originVerified = false;
        originWarning = 'Origin Preset ' + originPreset + ' is empty or was deleted during restore, so it was not reloaded. Mute Guitar Output was kept ON for safety — select a preset and check Mute before playing.';
      } else if (curAfter === originPreset) {
        const vr = await verifyOriginUnanimous();
        if (vr.ok) {
          originVerified = true;
        } else {
          if (vr.empty) originSkippedEmpty = true;
          originVerified = false;
          originWarning = 'Could not freshly confirm origin Preset ' + originPreset + ' (' + (vr.reason || 'state_unconfirmed') + '); Mute Guitar Output was kept ON for safety.';
        }
      } else {
        // switchedAny && live mute confirmed ON && !dirty && !cancelled && origin still exists & non-empty -> switch back and freshly verify!
        emitProgress({ phase: 'restore-origin', done: completedCount(), total: totalSlots, currentPreset: originPreset, message: 'Returning to origin Preset ' + originPreset + '…' });
        const backRes = await env.loadAndSettlePreset(originPreset, {
          timeoutMs: presetTimeoutMs,
          retries: 1,
          originRestore: true,
          canSwitch: () => (cleanupStillAllowed() ? '' : 'cleanup_blocked'),
        });
        if (backRes && backRes.dirty) dirtyLatched = true;
        if (backRes && backRes.ok && cleanupStillAllowed()) {
          const vr = await verifyOriginUnanimous();
          if (vr.ok) {
            originVerified = true;
          } else {
            if (vr.empty) originSkippedEmpty = true;
            originVerified = false;
            originWarning = 'Could not freshly confirm return to origin Preset ' + originPreset + ' (' + (vr.reason || 'state_unconfirmed') + '); Mute Guitar Output was kept ON for safety.';
          }
        } else {
          originVerified = false;
          originWarning = 'Could not confirm return to origin Preset ' + originPreset + ' (' + (backRes && backRes.refused ? 'refused' : 'state_unconfirmed') + '); Mute Guitar Output was kept ON for safety.'
            + (backRes && backRes.refused ? ' ' + backRes.error : '');
        }
      }

      // Restore originalMuteOutput ONLY when originVerified AND originalMuteOutput is a known boolean,
      // rechecking cancel, dirty, settled state, and conflicting raw replies BEFORE every OFF write/retry!
      const canUnmuteGuard = () => {
        if (isCancelRequested && isCancelRequested()) return 'Restore was cancelled before restoring Mute OFF.';
        if (isUnmuteAborted && isUnmuteAborted()) return 'Restore was aborted before restoring Mute OFF.';
        if (!env.isStillConnected()) return 'Pedal disconnected before restoring Mute OFF.';
        if (unsavedEdits()) return 'Unsaved edits appeared before restoring Mute OFF.';
        if (Number(env.getSelectedPreset ? env.getSelectedPreset() : 0) !== originPreset) return 'Active preset changed away from origin before restoring Mute OFF.';
        if (env.isPresetEmpty && env.isPresetEmpty(originPreset)) return 'Origin preset became empty before restoring Mute OFF.';
        if (typeof env.checkOriginStillUnanimous === 'function') {
          const conflictErr = env.checkOriginStillUnanimous(originPreset);
          if (conflictErr) return String(conflictErr);
        }
        return '';
      };

      if (originVerified && typeof originalMuteOutput === 'boolean' && !canUnmuteGuard()) {
        if (muteWasForcedOn && originalMuteOutput === false) {
          emitProgress({ phase: 'restore-mute', done: completedCount(), total: totalSlots, message: 'Restoring Mute Guitar Output to OFF…' });
          const unmuteRes = await env.setAndConfirmMuteOutput(false, {
            timeoutMs: muteTimeoutMs,
            retries: 1,
            guard: canUnmuteGuard,
          });
          if (unmuteRes && unmuteRes.confirmed && isFreshMuteRaw(unmuteRes, 0)) {
            muteRestored = true;
          } else {
            muteRestored = false;
            muteRestoreWarning = (unmuteRes && unmuteRes.aborted && unmuteRes.error)
              || 'Restore finished, but Mute Guitar Output could not be confirmed OFF (type 66 field 16 === 0). Check/restore Mute before playing.';
          }
        } else {
          muteRestored = true;
        }
      } else if (muteWasForcedOn) {
        muteRestored = false;
        if (!originWarning && typeof originalMuteOutput !== 'boolean') {
          muteRestoreWarning = 'Original Mute Guitar Output state was unknown; Mute was kept ON for safety.';
        } else if (!muteRestoreWarning) {
          muteRestoreWarning = originWarning || canUnmuteGuard();
        }
      }
    } else if (muteWasForcedOn) {
      muteRestored = false;
    }

    // Journal disposition: clear ONLY when fully finished & mute confirmed restored & no journal write failure & matching (backupId, runToken)!
    // P1 (6): NEVER report DONE if clearing restore-journal.json fails!
    if (!paused && !journalWriteError && pendingSlots.length === 0 && originVerified && muteRestored) {
      const clr = await clearJournal();
      journalCleared = Boolean(clr && clr.ok);
      if (!journalCleared) {
        journalWriteError = (clr && clr.error) || 'Could not clear restore-journal.json after restore completed.';
      }
    } else {
      const jStatus = pauseState === 'disconnected'
        ? 'paused_disconnected'
        : (pauseState === 'cancelled' || pauseState === 'unmute_aborted')
          ? 'paused_cancelled'
          : 'mute_unrestored';
      const jReason = pauseState === 'unmute_aborted'
        ? 'Restore aborted immediately because Mute Guitar Output unmute was attempted in Settings.'
        : pauseState === 'mute_lost'
          ? 'Restore aborted because Mute Guitar Output was reported OFF or invalid during restore.'
          : pauseState === 'cancelled'
            ? 'Restore paused by user cancel.'
            : pauseState === 'disconnected'
              ? 'Restore paused because the pedal disconnected.'
              : (pauseReason || originWarning || muteRestoreWarning || 'Restore paused or Mute Guitar Output not yet restored.');
      const finalPersist = await persistJournal({
        status: jStatus,
        muteConfirmed: muteConfirmedOn,
        muteWasForcedOn,
        muteRestored,
        currentSlot: pendingSlots.length ? pendingSlots[0] : null,
        reason: jReason,
      });
      if (!finalPersist.ok && !journalWriteError) {
        journalWriteError = finalPersist.error || 'Could not persist final restore-journal.json.';
      }
    }

    // Tally report
    const summaryCounts = { verified: 0, verified_with_warnings: 0, skipped: 0, skipped_already_empty: 0, mismatch: 0, failed: 0 };
    const slotOutcomes = Object.entries(completedSlots)
      .map(([k, v]) => ({ number: Number(k), ...v }))
      .sort((a, b) => a.number - b.number);
    for (const s of slotOutcomes) {
      if (Object.prototype.hasOwnProperty.call(summaryCounts, s.status)) summaryCounts[s.status]++;
    }
    const sharedFailed = slotResults.some((r) => !r.ok) || footswitchResults.some((r) => !r.ok);

    const finalState = pauseState === 'disconnected'
      ? RESTORE_STATES.PAUSED_DISCONNECTED
      : (pauseState === 'cancelled' || pauseState === 'unmute_aborted')
        ? RESTORE_STATES.PAUSED_CANCELLED
        : (pauseState || journalWriteError)
          ? RESTORE_STATES.FAILED
          : (summaryCounts.mismatch > 0 || summaryCounts.failed > 0 || sharedFailed || !originVerified || !muteRestored)
            ? RESTORE_STATES.PARTIAL
            : RESTORE_STATES.DONE;

    emitState(finalState);
    return {
      ok: finalState === RESTORE_STATES.DONE,
      state: finalState,
      ...(journalWriteError ? { code: 'journal_write_failed', error: journalWriteError } : {}),
      backupId,
      runToken,
      mode,
      startedAt,
      finishedAt: isoNow(),
      totalSlots,
      completedCount: slotOutcomes.length,
      pendingSlots: [...pendingSlots],
      counts: summaryCounts,
      slotOutcomes,
      slotResults,
      footswitchResults,
      switchedAny,
      originPreset,
      originVerified,
      originSkippedEmpty,
      originWarning,
      originalMuteOutput,
      muteConfirmedOn,
      muteWasForcedOn,
      muteRestored,
      muteRestoreWarning,
      pauseState,
      pauseReason,
      journalCleared,
    };
  }

  function formatRestoreReportText(report) {
    if (!report || typeof report !== 'object') return 'Nano Cortex Restore Report\n(no report data)\n';
    const lines = [
      'Nano Cortex Editor — Restore Report',
      '===================================',
      'Backup ID: ' + (report.backupId || 'unknown'),
      'Mode: ' + (report.mode === 'selected' ? 'Selected Presets Only' : 'Full Restore'),
      'Status: ' + (report.state || 'unknown'),
      'Started: ' + (report.startedAt || '—'),
      'Finished: ' + (report.finishedAt || '—'),
      '',
    ];
    const c = report.counts || {};
    lines.push('Summary:');
    lines.push('  Verified: ' + (c.verified || 0));
    lines.push('  Verified with warnings: ' + (c.verified_with_warnings || 0));
    lines.push('  Skipped: ' + (c.skipped || 0));
    lines.push('  Already empty: ' + (c.skipped_already_empty || 0));
    lines.push('  Mismatches: ' + (c.mismatch || 0));
    lines.push('  Failed: ' + (c.failed || 0));
    if (Array.isArray(report.pendingSlots) && report.pendingSlots.length) {
      lines.push('  Remaining (paused): ' + report.pendingSlots.join(', '));
    }
    if (report.originWarning) lines.push('', 'Origin warning: ' + report.originWarning);
    if (report.muteRestoreWarning) lines.push('Mute warning: ' + report.muteRestoreWarning);
    if (report.pauseReason) lines.push('Pause reason: ' + report.pauseReason);

    if (Array.isArray(report.slotResults) && report.slotResults.length) {
      lines.push('', 'Shared Slots:');
      for (const sr of report.slotResults) {
        lines.push('  ' + sr.kind + ' slot ' + sr.slot + ' (“' + sr.name + '”): ' + (sr.ok ? 'OK' : 'FAILED' + (sr.error ? ' — ' + sr.error : '')));
      }
    }
    if (Array.isArray(report.footswitchResults) && report.footswitchResults.length) {
      lines.push('', 'Footswitches:');
      for (const fr of report.footswitchResults) {
        lines.push('  ' + fr.label + ' -> Preset ' + fr.preset + ': ' + (fr.ok ? 'OK' : 'FAILED' + (fr.error ? ' — ' + fr.error : '')));
      }
    }

    lines.push('', 'Preset Details:');
    for (const s of report.slotOutcomes || []) {
      lines.push('  Preset #' + s.number + (s.name ? ' (“' + s.name + '”)' : '') + ': ' + s.status);
      for (const w of s.warnings || []) lines.push('    [warning] ' + w);
      for (const d of s.diffs || []) lines.push('    [diff] ' + d);
      if (s.error) lines.push('    [error] ' + s.error);
    }
    return lines.join('\n') + '\n';
  }

  const NanoBackupRestore = Object.freeze({
    EMPTY_PRESET_ENTRY_BYTES,
    CAB_RELINK_WARNING,
    RESTORE_CAB_RELINK_WARNING,
    INTERRUPTED_BANNER_TEXT,
    RESTORE_PAUSED_BANNER_TEXT,
    FLOAT32_TOLERANCE,
    TEMPO_TOLERANCE_23,
    STATES,
    RESTORE_STATES,
    isEmptyPresetEntryBytes,
    checkPreflight,
    buildPedalSection,
    buildBackupDocument,
    countStatuses,
    runBackup,
    generateRunToken,
    captureKeyFor,
    cabKeyFor,
    validateBackupForRestore,
    checkRestorePreflight,
    analyzeRestoreDryRun,
    compareRestoredPreset,
    detectUnexpectedPedalChanges,
    runRestore,
    formatRestoreReportText,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = NanoBackupRestore;
  else root.NanoBackupRestore = NanoBackupRestore;
})(typeof window !== 'undefined' ? window : globalThis);
