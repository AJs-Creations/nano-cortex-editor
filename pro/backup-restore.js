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
  const INTERRUPTED_BANNER_TEXT = 'A backup was interrupted — Mute Guitar Output may still be ON. Check/restore Mute before playing.';
  const HASH_RE = /^[0-9a-f]{64}$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

    if (!disconnected && env.isStillConnected()) {
      const currentAfter = Number(env.getSelectedPreset ? env.getSelectedPreset() : 0);
      if (originIsEmpty) {
        // Never reload an empty origin preset (authoritative emptyPresetEntry may have hidden leftovers in flash).
        originSkippedEmpty = true;
        originRestored = !switchedAny;
        originNote = 'Origin Preset ' + originPreset + ' is empty, so it was not reloaded after the backup.';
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
        if (!env.isStillConnected()) {
          disconnected = true;
          interruptReason = 'Pedal disconnected while returning to preset ' + originPreset + '.';
        } else if (!originRestored) {
          originRestoreWarning = 'Could not return to origin Preset ' + originPreset + '; Mute Guitar Output was kept ON for safety. Switch back to your preset and check Mute before playing.';
          errors.push({ preset: originPreset, message: originRestoreWarning });
        }
      }

      if (!disconnected && env.isStillConnected() && muteWasForcedOn) {
        if (!originRestored && !originSkippedEmpty) {
          // Failed origin restore: DO NOT silently unmute onto the wrong preset!
          muteRestored = false;
          muteRestoreWarning = originRestoreWarning;
        } else {
          emitProgress({
            phase: 'restore-mute',
            done,
            total: totalUsed,
            currentPreset: originPreset,
            message: 'Restoring Mute Guitar Output…',
          });
          const unmuteRes = await env.setAndConfirmMuteOutput(false, { timeoutMs: muteTimeoutMs, retries: 1 });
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
          : (originFailed || (muteWasForcedOn && !muteRestored))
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
          : (originFailed || (muteWasForcedOn && !muteRestored))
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
      interrupted: Boolean(disconnected || cancelled || originFailed || Boolean(storageFailureError)),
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

    const overallOk = !disconnected && !cancelled && !storageFailureError && !originFailed && !(muteWasForcedOn && !muteRestored);
    emitState(finalState);
    return {
      ok: overallOk,
      state: finalState,
      ...(storageFailureError ? { code: 'storage_write_failed', error: storageFailureError } : {}),
      ...(originFailed ? { code: 'origin_restore_failed', error: originRestoreWarning } : {}),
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

  const NanoBackupRestore = Object.freeze({
    EMPTY_PRESET_ENTRY_BYTES,
    CAB_RELINK_WARNING,
    INTERRUPTED_BANNER_TEXT,
    STATES,
    isEmptyPresetEntryBytes,
    checkPreflight,
    buildPedalSection,
    buildBackupDocument,
    countStatuses,
    runBackup,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = NanoBackupRestore;
  else root.NanoBackupRestore = NanoBackupRestore;
})(typeof window !== 'undefined' ? window : globalThis);
