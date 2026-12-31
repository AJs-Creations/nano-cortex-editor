// Shared local preset library store (Item 332, §2.1).
// Pure Node (no Electron): main.js wires it to IPC (`window.nanoLibrary`), and tests pass temporary folders.
//
// Folder layout (shared with the native macOS edition and future iOS app):
//   <libraryDir>/
//     index.json                              # Local-only sidecar (tags, folders, favorites, notes, search cache)
//     .index.lock                             # Persistent cross-process lock file on macOS/Linux (OS flock(LOCK_EX), never unlinked; Windows stores locks under %LOCALAPPDATA%\Nano Cortex Editor\locks\)
//     presets/<slug>-<short8>.nano-preset.json # Open nano-preset JSON (UTF-8, <= 256 KB; no capture data, no serial)
//     backups/                                # Whole-pedal backups (Phase B)
//     irs/                                    # Optional local cache of Cortex Cloud IR WAVs (NEVER captures)
//     .trash/                                 # Soft-deleted entries
//
// Security & I/O invariants (matching src/preset-files.js and Mac LibraryStore.swift):
//   - Renderer never passes filesystem paths; every operation uses strict untrimmed opaque IDs (`^p_[0-9a-f]{8}$`).
//   - Dot-segments ('.' / '..'), NUL bytes, and symlinks (in root, subdirs, lock, or files) are refused.
//   - Files are opened with O_NOFOLLOW (and O_NONBLOCK on POSIX so FIFOs never block), verified via fstat() to be
//     regular files, and read in strictly bounded chunks up to MAX_PRESET_BYTES / MAX_INDEX_BYTES (16 MiB).
//   - index.json access is coordinated via the persistent .index.lock with a real OS flock(LOCK_EX) matching Mac
//     LibraryStore.swift (O_CREAT|O_EXCL then O_NOFOLLOW open on EEXIST, fstat regular-file check, NEVER unlinked).
//   - index.json writes are capped at 16 MiB before writing, refuse to clobber newer schemaVersion > 1 or
//     unreadable/oversized files, and strictly validate UTF-8 + v1 shape — preserving corrupt/malformed files as
//     index.json.corrupt-<timestamp> before rebuilding.
//   - Two-pass sync matches exact (file, sha256) first and keeps an ordered multi-entry fallback queue per sha256
//     so swapped files and renamed duplicates never lose IDs or user notes.
//   - Preset publication uses kernel-atomic no-replace (hard-link complete fsynced temp -> target + unlink temp;
//     on filesystems without link(2), verifies target ENOENT and renames complete temp so no partial destination
//     is ever exposed or left behind on failure).
//   - Hard capture, privacy & sidecar guard: rejects .cns/.nam/.bin/.aidata files, raw capture/weight payloads,
//     serial numbers / pedal names, inline sidecar fields (tags/folder/favorite/notes), and unknown extra fields
//     on BOTH save() and get() (with full sha256 re-verification on get()).
'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const NanoPresetFormat = require('../pro/preset-format');
const { checkWav, MAX_IR_BYTES } = require('./cloud-ir');
const { loadFormat, hasDotSegment, checkSafePath, PRESET_EXT, MAX_PRESET_BYTES } = require('./preset-files');

const LIBRARY_FOLDER_NAME = 'Nano Cortex Library';
const INDEX_SCHEMA_VERSION = 1;
const MANIFEST_SCHEMA_VERSION = 1;
const RESTORE_JOURNAL_SCHEMA_VERSION = 1;
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_WAV_BYTES = 16 * 1024 * 1024;
const MAX_IMPORT_TOTAL_WAV_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_BATCH = 200;
const MAX_BACKUP_BYTES = NanoPresetFormat.MAX_BYTES.backup;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const BACKUP_FILENAME = 'backup.nano-backup.json';
const MANIFEST_FILENAME = 'manifest.json';
const INTERRUPTED_FILENAME = 'interrupted-backup.json';
const RESTORE_JOURNAL_FILENAME = 'restore-journal.json';
const BACKUP_ID_RE = /^\d{4}-\d{2}-\d{2}-\d{6}(?:-\d{2})?$/;
const RUN_TOKEN_RE = /^r_[0-9a-f]{12,64}$/;
const READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const SLOTS = Object.freeze(['pre1', 'pre2', 'post1', 'post2', 'post3']);
const ID_RE = /^p_[0-9a-f]{8}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MD5_RE = /^[0-9a-f]{32}$/;
const RESERVED_WIN = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const FORBIDDEN_CAPTURE_EXT = /\.(cns|nam|bin|aidata)$/i;
const CAPTURE_REJECT_MESSAGE = 'Capture files can’t be stored in the preset library. Presets reference captures on Cortex Cloud or your pedal.';
const FORBIDDEN_PAYLOAD_KEYS = new Set([
  'cns', 'weights', 'neuralweights', 'modeldata', 'capturedata', 'capturefile',
  'audiodata', 'pcm', 'wavdata', 'rawaudio', 'samples',
]);
const FORBIDDEN_PRIVACY_KEYS = new Set(['serial', 'serialnumber', 'pedalname', 'devicename']);
const FORBIDDEN_SIDECAR_KEYS = new Set(['tags', 'folder', 'favorite', 'notes']);
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

// Persistent .index.lock OS flock helpers (aligned with Mac LibraryStore.swift: O_CREAT|O_EXCL -> O_NOFOLLOW on EEXIST,
// fstat regular-file check, flock(LOCK_EX), NEVER unlinks .index.lock; releases automatically on stdin EOF or exit).
const PERL_FLOCK_SCRIPT = [
  'use strict; use warnings; use Fcntl qw(:DEFAULT :flock); use Errno qw(EEXIST ELOOP); use Time::HiRes qw(time sleep);',
  'my ($p, $ms) = @ARGV;',
  'my $nf = eval { O_NOFOLLOW } || 0;',
  'my $fh;',
  'if (!sysopen($fh, $p, O_RDWR | O_CREAT | O_EXCL | $nf, 0600)) {',
  '  if ($!{EEXIST}) {',
  '    if (!sysopen($fh, $p, O_RDWR | $nf)) { print STDERR ($!{ELOOP} ? "ERR:symlink\\n" : "ERR:open:$!\\n"); exit 2; }',
  '  } else { print STDERR ($!{ELOOP} ? "ERR:symlink\\n" : "ERR:open:$!\\n"); exit 2; }',
  '}',
  'if (!-f $fh) { print STDERR "ERR:nonregular\\n"; exit 3; }',
  'my $deadline = time() + ($ms / 1000.0);',
  'while (!flock($fh, LOCK_EX | LOCK_NB)) {',
  '  if (time() >= $deadline) { print STDERR "ERR:timeout\\n"; exit 4; }',
  '  sleep(0.015);',
  '}',
  '$| = 1; print "LOCKED\\n"; my $eof = <STDIN>; exit 0;',
].join(' ');

const PYTHON_FLOCK_SCRIPT = [
  'import errno, fcntl, os, stat, sys, time',
  'p, ms = sys.argv[1], float(sys.argv[2])',
  'nf = getattr(os, "O_NOFOLLOW", 0)',
  'try:',
  '  fd = os.open(p, os.O_RDWR | os.O_CREAT | os.O_EXCL | nf, 0o600)',
  'except OSError as e:',
  '  if e.errno == errno.EEXIST:',
  '    try: fd = os.open(p, os.O_RDWR | nf)',
  '    except OSError as e2: sys.stderr.write("ERR:symlink\\n" if e2.errno == errno.ELOOP else f"ERR:open:{e2}\\n"); sys.exit(2)',
  '  else: sys.stderr.write("ERR:symlink\\n" if e.errno == errno.ELOOP else f"ERR:open:{e}\\n"); sys.exit(2)',
  'if not stat.S_ISREG(os.fstat(fd).st_mode): sys.stderr.write("ERR:nonregular\\n"); sys.exit(3)',
  'deadline = time.monotonic() + (ms / 1000.0)',
  'while True:',
  '  try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); break',
  '  except BlockingIOError:',
  '    if time.monotonic() >= deadline: sys.stderr.write("ERR:timeout\\n"); sys.exit(4)',
  '    time.sleep(0.015)',
  'sys.stdout.write("LOCKED\\n"); sys.stdout.flush(); sys.stdin.read()',
].join('\n');

const WIN_REPARSE_TAGS = Object.freeze({
  SYMLINK: 0xA000000C,        // IO_REPARSE_TAG_SYMLINK
  MOUNT_POINT: 0xA0000003,    // IO_REPARSE_TAG_MOUNT_POINT (junction / volume mount point)
  CLOUD: 0x9000001A,          // IO_REPARSE_TAG_CLOUD (0x9000001A..0x9000F01A via mask 0xFFFF0FFF)
  CLOUD_INV_MASK: 0xFFFF0FFF, // ~IO_REPARSE_TAG_CLOUD_MASK (0x0000F000)
  ONEDRIVE: 0x80000021,       // legacy IO_REPARSE_TAG_ONEDRIVE
});

function classifyWindowsReparseTag(tag) {
  if (typeof tag !== 'number' || !Number.isInteger(tag) || tag < 0 || tag > 0xFFFFFFFF) {
    return 'unknown';
  }
  const u = tag >>> 0;
  if (u === WIN_REPARSE_TAGS.SYMLINK) return 'symlink';
  if (u === WIN_REPARSE_TAGS.MOUNT_POINT) return 'junction';
  if (((u & WIN_REPARSE_TAGS.CLOUD_INV_MASK) >>> 0) === WIN_REPARSE_TAGS.CLOUD) return 'cloud';
  if (u === WIN_REPARSE_TAGS.ONEDRIVE) return 'cloud';
  return 'unknown';
}

function isAllowedWindowsReparseTag(tag) {
  return classifyWindowsReparseTag(tag) === 'cloud';
}

function canonicalizeWinLibraryKey(libraryDir, { realpathFn = fs.realpathSync, pMod = path.win32 } = {}) {
  let abs = pMod.resolve(String(libraryDir).replace(/\//g, '\\'));
  const suffix = [];
  let cur = abs;
  let resolved = null;
  for (let i = 0; i < 64; i++) {
    try {
      resolved = realpathFn(cur);
      break;
    } catch {
      const parent = pMod.dirname(cur);
      if (!parent || parent === cur) break;
      suffix.unshift(pMod.basename(cur));
      cur = parent;
    }
  }
  if (resolved !== null) {
    abs = suffix.length ? pMod.join(resolved, ...suffix) : resolved;
  }
  let norm = abs.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!/^[a-zA-Z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, '');
  }
  return norm.toLowerCase();
}

// Resolve the OS lock file path for a library folder.
// - macOS / Linux: <libraryDir>/.index.lock (unchanged, preserving same-machine cross-app locking with LibraryStore.swift).
// - Windows: %LOCALAPPDATA%\Nano Cortex Editor\locks\<sha256(canonicalKey)>.lock (outside OneDrive/synced folders).
function resolveIndexLockPath(libraryDir, {
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  lockDir = null,
  fallbackLockBase = null,
  realpathFn = fs.realpathSync,
} = {}) {
  if (platform !== 'win32') {
    return path.join(libraryDir, '.index.lock');
  }
  const envLocal = env && typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()
    ? env.LOCALAPPDATA.trim()
    : null;
  const base = (typeof lockDir === 'string' && lockDir.trim())
    ? lockDir.trim()
    : (envLocal
      || (typeof fallbackLockBase === 'string' && fallbackLockBase.trim() ? fallbackLockBase.trim() : null)
      || path.win32.join(home, 'AppData', 'Local'));
  const canonicalKey = canonicalizeWinLibraryKey(libraryDir, { realpathFn });
  const hash = crypto.createHash('sha256').update(canonicalKey, 'utf8').digest('hex');
  const pMod = (platform === 'win32' && process.platform === 'win32') || path.win32.isAbsolute(base)
    ? path.win32
    : path;
  return pMod.join(base, 'Nano Cortex Editor', 'locks', hash + '.lock');
}

const _hexU32 = (n) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0') + 'u';

const WIN_LOCK_SCRIPT = [
  '$p = $env:NANO_LOCK_PATH',
  '$ms = [int]$env:NANO_LOCK_TIMEOUT_MS',
  '$deadline = [DateTime]::UtcNow.AddMilliseconds($ms)',
  '$fs = $null',
  'function Test-SafeReparsePoint([string]$path) {',
  '  if (-not ("NanoLockReparse" -as [type])) {',
  '    Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class NanoLockReparse {',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  struct FILE_ATTRIBUTE_TAG_INFO { public uint FileAttributes; public uint ReparseTag; }',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool GetFileInformationByHandleEx(IntPtr hFile, int FileInformationClass, out FILE_ATTRIBUTE_TAG_INFO lpFileInformation, uint dwBufferSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool CloseHandle(IntPtr hObject);',
  '  public static long GetTag(string path) {',
  '    IntPtr h = CreateFileW(path, 0x80u, 7u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero);',
  '    if (h == new IntPtr(-1)) { int e = Marshal.GetLastWin32Error(); return e == 2 ? -2 : -(1000L + e); }',
  '    try {',
  '      FILE_ATTRIBUTE_TAG_INFO info;',
  '      if (!GetFileInformationByHandleEx(h, 9, out info, 8u)) { return -(2000L + Marshal.GetLastWin32Error()); }',
  '      if ((info.FileAttributes & 0x400u) == 0u) return 0L;',
  '      return (long)info.ReparseTag;',
  '    } finally { CloseHandle(h); }',
  '  }',
  '  public static string Classify(uint tag) {',
  `    if (tag == ${_hexU32(WIN_REPARSE_TAGS.SYMLINK)} || tag == ${_hexU32(WIN_REPARSE_TAGS.MOUNT_POINT)}) return "symlink";`,
  `    if ((tag & ${_hexU32(WIN_REPARSE_TAGS.CLOUD_INV_MASK)}) == ${_hexU32(WIN_REPARSE_TAGS.CLOUD)} || tag == ${_hexU32(WIN_REPARSE_TAGS.ONEDRIVE)}) return "cloud";`,
  '    return "reparse";',
  '  }',
  '}',
  '"@',
  '  }',
  '  $tag = [NanoLockReparse]::GetTag($path)',
  '  if ($tag -eq -2 -or $tag -eq 0) { return }',
  '  if ($tag -lt 0) { [Console]::Error.WriteLine("ERR:io:reparse-query:" + $tag); exit 5 }',
  '  $u = [uint32]$tag',
  '  $kind = [NanoLockReparse]::Classify($u)',
  '  if ($kind -eq "symlink") { [Console]::Error.WriteLine("ERR:symlink"); exit 2 }',
  '  if ($kind -ne "cloud") { [Console]::Error.WriteLine(("ERR:reparse:0x{0:X8}" -f $u)); exit 2 }',
  '}',
  'while ($null -eq $fs) {',
  '  try {',
  '    $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue',
  '    if ($null -ne $item) {',
  '      if ($item.PSIsContainer) {',
  '        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { Test-SafeReparsePoint $p }',
  '        [Console]::Error.WriteLine("ERR:nonregular"); exit 3',
  '      }',
  '      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {',
  '        if ($item.LinkType -eq "SymbolicLink" -or $item.LinkType -eq "Junction") { [Console]::Error.WriteLine("ERR:symlink"); exit 2 }',
  '        Test-SafeReparsePoint $p',
  '      }',
  '    }',
  '    $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
  '  } catch {',
  '    $ex = $_.Exception',
  '    while ($null -ne $ex.InnerException -and -not ($ex -is [System.IO.IOException])) { $ex = $ex.InnerException }',
  '    $hr = if ($null -ne $ex) { $ex.HResult } else { 0 }',
  '    if (($ex -is [System.IO.IOException]) -and ($hr -eq 0x80070020 -or $hr -eq 0x80070021)) {',
  '      if ([DateTime]::UtcNow -ge $deadline) { [Console]::Error.WriteLine("ERR:timeout"); exit 4 }',
  '      Start-Sleep -Milliseconds 15',
  '    } else {',
  '      $msg = if ($null -ne $ex) { $ex.Message } else { $_.ToString() }',
  '      [Console]::Error.WriteLine("ERR:io:" + $msg); exit 5',
  '    }',
  '  }',
  '}',
  '[Console]::Out.WriteLine("LOCKED"); [Console]::Out.Flush()',
  'try { [Console]::In.ReadToEnd() | Out-Null } finally { $fs.Dispose() }',
].join('\n');

function isLockReadyOutput(stdout) {
  return typeof stdout === 'string' && /(?:^|\r?\n)LOCKED\r?\n/.test(stdout);
}

function buildLockCommandSpec(platform, lockPath, timeoutMs) {
  if (platform === 'win32') {
    return [{
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', WIN_LOCK_SCRIPT],
      env: { NANO_LOCK_PATH: lockPath, NANO_LOCK_TIMEOUT_MS: String(timeoutMs) },
    }];
  }
  return [
    { cmd: '/usr/bin/perl', args: ['-e', PERL_FLOCK_SCRIPT, lockPath, String(timeoutMs)], env: null },
    { cmd: 'perl', args: ['-e', PERL_FLOCK_SCRIPT, lockPath, String(timeoutMs)], env: null },
    { cmd: 'python3', args: ['-c', PYTHON_FLOCK_SCRIPT, lockPath, String(timeoutMs)], env: null },
  ];
}

function isValidLibraryId(value) {
  return typeof value === 'string' && value.length === 10 && ID_RE.test(value);
}

function isValidBackupId(value) {
  return typeof value === 'string' && BACKUP_ID_RE.test(value);
}

function isValidRunToken(value) {
  return typeof value === 'string' && RUN_TOKEN_RE.test(value);
}

const VALID_RESTORE_JOURNAL_STATUSES = new Set([
  'in_progress',
  'paused_disconnected',
  'paused_cancelled',
  'mute_unrestored',
]);
const VALID_MISSING_CHOICES = new Set(['skip', 'keep', 'disable']);
const VALID_SLOT_OUTCOMES = new Set([
  'verified',
  'verified_with_warnings',
  'skipped',
  'skipped_already_empty',
  'mismatch',
  'failed',
]);

const RESTORE_JOURNAL_BOOL_FIELDS = Object.freeze([
  'originPresetWasEmpty',
  'muteConfirmed',
  'muteWasForcedOn',
  'muteRestored',
  'switchedAny',
  'restoreSlots',
  'slotsDone',
  'restoreFootswitches',
  'footswitchesDone',
  'applyExpression',
  'ensureEmptyCleared',
]);

function strictBool(v, fallback = false) {
  return typeof v === 'boolean' ? v : fallback;
}

function isValidRestoreJournalShape(parsed, expectedBackupId) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.schemaVersion !== RESTORE_JOURNAL_SCHEMA_VERSION) return false;
  if (parsed.backupId !== expectedBackupId) return false;
  if (!isValidRunToken(parsed.runToken)) return false;
  if (typeof parsed.backupSha256 !== 'string' || !SHA256_RE.test(parsed.backupSha256)) return false;
  if (typeof parsed.status !== 'string' || !VALID_RESTORE_JOURNAL_STATUSES.has(parsed.status)) return false;
  if (parsed.mode !== 'full' && parsed.mode !== 'selected') return false;
  // NEVER coerce missing/non-boolean originalMuteOutput to false! Must strictly be null or boolean.
  if (parsed.originalMuteOutput !== null && typeof parsed.originalMuteOutput !== 'boolean') return false;
  // Reject non-boolean values (e.g. string "false") for EVERY boolean flag in the journal!
  for (const key of RESTORE_JOURNAL_BOOL_FIELDS) {
    if (parsed[key] !== undefined && typeof parsed[key] !== 'boolean') return false;
  }
  if (!Array.isArray(parsed.targetSlots) || parsed.targetSlots.length < 1 || parsed.targetSlots.length > 64) return false;
  if (!parsed.targetSlots.every((n) => Number.isInteger(n) && n >= 1 && n <= 64)) return false;
  const targetSet = new Set(parsed.targetSlots);
  if (targetSet.size !== parsed.targetSlots.length) return false;
  if (!Array.isArray(parsed.pendingSlots) || parsed.pendingSlots.length > 64) return false;
  if (!parsed.pendingSlots.every((n) => Number.isInteger(n) && n >= 1 && n <= 64 && targetSet.has(n))) return false;
  if (new Set(parsed.pendingSlots).size !== parsed.pendingSlots.length) return false;
  if (parsed.currentSlot !== undefined && parsed.currentSlot !== null) {
    if (!Number.isInteger(parsed.currentSlot) || !targetSet.has(parsed.currentSlot)) return false;
  }
  if (parsed.slotResults !== undefined) {
    if (!Array.isArray(parsed.slotResults) || parsed.slotResults.length > 48) return false;
    if (!parsed.slotResults.every((r) => {
      if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.ok !== 'boolean') return false;
      const maxSlot = r.kind === 'capture' ? 25 : (r.kind === 'cab' ? 16 : 0);
      return maxSlot > 0 && Number.isInteger(r.slot) && r.slot >= 1 && r.slot <= maxSlot;
    })) return false;
  }
  if (parsed.footswitchResults !== undefined) {
    if (!Array.isArray(parsed.footswitchResults) || parsed.footswitchResults.length > 16) return false;
    if (!parsed.footswitchResults.every((r) => r && typeof r === 'object' && !Array.isArray(r) && typeof r.ok === 'boolean')) return false;
  }
  return true;
}

function sanitizeChoiceMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 128)) {
    const key = String(k || '').trim().slice(0, 128);
    if (key && VALID_MISSING_CHOICES.has(v)) out[key] = v;
  }
  return out;
}

function sanitizeCompletedSlots(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 64)) {
    const n = Number(k);
    if (!Number.isInteger(n) || n < 1 || n > 64 || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const status = VALID_SLOT_OUTCOMES.has(v.status) ? v.status : 'failed';
    out[String(n)] = {
      status,
      name: typeof v.name === 'string' ? v.name.slice(0, 128) : null,
      warnings: Array.isArray(v.warnings) ? v.warnings.slice(0, 32).map((s) => String(s || '').slice(0, 300)).filter(Boolean) : [],
      diffs: Array.isArray(v.diffs) ? v.diffs.slice(0, 64).map((s) => String(s || '').slice(0, 300)).filter(Boolean) : [],
      error: typeof v.error === 'string' && v.error.trim() ? v.error.trim().slice(0, 400) : null,
    };
  }
  return out;
}

function sanitizeExpectedPresetNames(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 64)) {
    const n = Number(k);
    if (!Number.isInteger(n) || n < 1 || n > 64) continue;
    out[String(n)] = typeof v === 'string' ? v.slice(0, 128) : null;
  }
  return out;
}

function sanitizeSlotResults(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw.slice(0, 48)) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.ok !== 'boolean') continue;
    const kind = r.kind === 'capture' || r.kind === 'cab' ? r.kind : null;
    const slot = Number(r.slot);
    const maxSlot = kind === 'capture' ? 25 : 16;
    if (!kind || !Number.isInteger(slot) || slot < 1 || slot > maxSlot) continue;
    out.push({
      kind,
      slot,
      name: typeof r.name === 'string' ? r.name.slice(0, 128) : '',
      ok: r.ok,
      warning: typeof r.warning === 'string' && r.warning.trim() ? r.warning.trim().slice(0, 300) : null,
      error: typeof r.error === 'string' && r.error.trim() ? r.error.trim().slice(0, 300) : null,
    });
  }
  return out;
}

function sanitizeFootswitchResults(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const validLabels = new Set(['IA', 'IB', 'IIA', 'IIB']);
  for (const r of raw.slice(0, 16)) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.ok !== 'boolean') continue;
    const label = typeof r.label === 'string' ? r.label.trim() : '';
    const preset = Number(r.preset);
    if (!validLabels.has(label) || !Number.isInteger(preset) || preset < 1 || preset > 64) continue;
    out.push({
      label,
      preset,
      ok: r.ok,
      error: typeof r.error === 'string' && r.error.trim() ? r.error.trim().slice(0, 300) : null,
    });
  }
  return out;
}

function sanitizeRestoreJournal(raw, backupId, runToken) {
  const j = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const sha = typeof j.backupSha256 === 'string' && SHA256_RE.test(j.backupSha256) ? j.backupSha256 : null;
  if (!sha) return null;
  // Reject non-boolean values (e.g. string "false") rather than coercing truthy strings to true!
  for (const key of RESTORE_JOURNAL_BOOL_FIELDS) {
    if (j[key] !== undefined && typeof j[key] !== 'boolean') return null;
  }
  const status = VALID_RESTORE_JOURNAL_STATUSES.has(j.status) ? j.status : 'in_progress';
  const mode = j.mode === 'selected' ? 'selected' : 'full';
  const targetSlots = Array.isArray(j.targetSlots)
    ? [...new Set(j.targetSlots.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 64))]
    : [];
  const targetSet = new Set(targetSlots);
  const rawPending = Array.isArray(j.pendingSlots) ? j.pendingSlots : [];
  // Fail closed if any pending slot falls outside targetSlots!
  if (!rawPending.every((n) => Number.isInteger(n) && targetSet.has(n))) return null;
  const pendingSlots = [...new Set(rawPending)];
  const currentSlot = j.currentSlot === undefined || j.currentSlot === null ? null : sanitizePresetSlotNum(j.currentSlot);
  if (currentSlot !== null && !targetSet.has(currentSlot)) return null;
  const expectedEmptySlots = Array.isArray(j.expectedEmptySlots)
    ? [...new Set(j.expectedEmptySlots.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 64))].sort((a, b) => a - b)
    : [];
  return {
    schemaVersion: RESTORE_JOURNAL_SCHEMA_VERSION,
    backupId,
    runToken,
    backupSha256: sha,
    status,
    mode,
    startedAt: sanitizeIso(j.startedAt, nowIso),
    updatedAt: sanitizeIso(j.updatedAt, nowIso),
    originPreset: sanitizePresetSlotNum(j.originPreset),
    originPresetWasEmpty: strictBool(j.originPresetWasEmpty, false),
    originPresetName: typeof j.originPresetName === 'string' && j.originPresetName.trim() ? j.originPresetName.trim().slice(0, 128) : null,
    originalMuteOutput: typeof j.originalMuteOutput === 'boolean' ? j.originalMuteOutput : null,
    muteConfirmed: strictBool(j.muteConfirmed, false),
    muteWasForcedOn: strictBool(j.muteWasForcedOn, false),
    muteRestored: strictBool(j.muteRestored, false),
    switchedAny: strictBool(j.switchedAny, false),
    restoreSlots: strictBool(j.restoreSlots, false),
    slotsDone: strictBool(j.slotsDone, false),
    restoreFootswitches: strictBool(j.restoreFootswitches, false),
    footswitchesDone: strictBool(j.footswitchesDone, false),
    applyExpression: strictBool(j.applyExpression, false),
    ensureEmptyCleared: strictBool(j.ensureEmptyCleared, true),
    missingCaptureChoices: sanitizeChoiceMap(j.missingCaptureChoices),
    missingCabChoices: sanitizeChoiceMap(j.missingCabChoices),
    targetSlots,
    pendingSlots,
    currentSlot,
    completedSlots: sanitizeCompletedSlots(j.completedSlots),
    slotResults: sanitizeSlotResults(j.slotResults),
    footswitchResults: sanitizeFootswitchResults(j.footswitchResults),
    expectedPresetNames: sanitizeExpectedPresetNames(j.expectedPresetNames),
    expectedEmptySlots,
    reason: typeof j.reason === 'string' ? j.reason.trim().slice(0, 400) : '',
  };
}

function formatBackupId(date = new Date()) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function sanitizeIso(v, fallback = null) {
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 40);
  return fallback;
}

function sanitizePresetSlotNum(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : null;
}

const VALID_MANIFEST_STATES = new Set(['in_progress', 'complete', 'partial', 'cancelled', 'interrupted', 'failed']);

// Strict validation for an existing manifest.json read from disk: never default missing fields to in_progress!
// Also rejects any malformed backupSha256 (must be null/undefined or exact 64 lowercase hex).
function isValidExistingManifestShape(parsed, expectedBackupId) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.schemaVersion !== MANIFEST_SCHEMA_VERSION) return false;
  if (parsed.backupId !== expectedBackupId) return false;
  if (typeof parsed.state !== 'string' || !VALID_MANIFEST_STATES.has(parsed.state)) return false;
  if (typeof parsed.inProgress !== 'boolean') return false;
  if (parsed.state === 'in_progress' && parsed.inProgress !== true) return false;
  if (parsed.state !== 'in_progress' && parsed.inProgress !== false) return false;
  if (parsed.backupSha256 !== undefined && parsed.backupSha256 !== null) {
    if (typeof parsed.backupSha256 !== 'string' || !SHA256_RE.test(parsed.backupSha256)) return false;
  }
  return true;
}

function sanitizeManifest(raw, backupId) {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const state = VALID_MANIFEST_STATES.has(m.state) ? m.state : 'in_progress';
  const c = m.counts && typeof m.counts === 'object' ? m.counts : {};
  const nonNegInt = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
  const bypassedUnreadSlots = Array.isArray(m.bypassedUnreadSlots)
    ? m.bypassedUnreadSlots.slice(0, 64).map((item) => ({
      preset: sanitizePresetSlotNum(item && item.preset),
      slots: Array.isArray(item && item.slots)
        ? item.slots.filter((s) => SLOTS.includes(s)).slice(0, 5)
        : [],
    })).filter((x) => x.preset !== null && x.slots.length > 0)
    : [];
  const errors = Array.isArray(m.errors)
    ? m.errors.slice(0, 128).map((item) => ({
      preset: sanitizePresetSlotNum(item && item.preset),
      message: String((item && item.message) || '').slice(0, 500),
    })).filter((x) => x.message)
    : [];
  const sha = typeof m.backupSha256 === 'string' && SHA256_RE.test(m.backupSha256) ? m.backupSha256 : null;
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    backupId,
    state,
    inProgress: state === 'in_progress' ? true : Boolean(m.inProgress),
    interrupted: Boolean(m.interrupted),
    incomplete: Boolean(m.incomplete),
    startedAt: sanitizeIso(m.startedAt, nowIso),
    finishedAt: sanitizeIso(m.finishedAt, null),
    originPreset: sanitizePresetSlotNum(m.originPreset),
    originSkippedEmpty: Boolean(m.originSkippedEmpty),
    originalMuteOutput: typeof m.originalMuteOutput === 'boolean' ? m.originalMuteOutput : null,
    muteConfirmed: Boolean(m.muteConfirmed),
    muteWasForcedOn: Boolean(m.muteWasForcedOn),
    muteRestored: Boolean(m.muteRestored),
    relinkedWarningShown: Boolean(m.relinkedWarningShown),
    recoveryDismissed: Boolean(m.recoveryDismissed),
    lastCompletedPreset: sanitizePresetSlotNum(m.lastCompletedPreset),
    counts: {
      ok: nonNegInt(c.ok),
      empty: nonNegInt(c.empty),
      partial: nonNegInt(c.partial),
      failed: nonNegInt(c.failed),
    },
    bypassedUnreadSlots,
    errors,
    backupSha256: sha,
    appVersion: typeof m.appVersion === 'string' && m.appVersion.trim() ? m.appVersion.trim().slice(0, 40) : null,
    firmware: typeof m.firmware === 'string' && m.firmware.trim() ? m.firmware.trim().slice(0, 64) : null,
  };
}

function sanitizeInterruptedMarker(raw, fallbackBackupId = null) {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const backupId = isValidBackupId(m.backupId) ? m.backupId : (isValidBackupId(fallbackBackupId) ? fallbackBackupId : null);
  if (!backupId) return null;
  const validStates = new Set(['in_progress', 'interrupted', 'mute_unrestored']);
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    backupId,
    state: validStates.has(m.state) ? m.state : 'interrupted',
    startedAt: sanitizeIso(m.startedAt, nowIso),
    updatedAt: sanitizeIso(m.updatedAt, nowIso),
    originPreset: sanitizePresetSlotNum(m.originPreset),
    originSkippedEmpty: Boolean(m.originSkippedEmpty),
    originalMuteOutput: typeof m.originalMuteOutput === 'boolean' ? m.originalMuteOutput : null,
    muteConfirmed: Boolean(m.muteConfirmed),
    muteWasForcedOn: Boolean(m.muteWasForcedOn),
    muteRestored: Boolean(m.muteRestored),
    lastCompletedPreset: sanitizePresetSlotNum(m.lastCompletedPreset),
    reason: typeof m.reason === 'string' ? m.reason.trim().slice(0, 300) : '',
  };
}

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

function validateIrWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return { ok: false, error: 'IR file is not a valid RIFF/WAVE (.wav) file.' };
  if (buf.length > MAX_WAV_BYTES) return { ok: false, error: 'IR WAV file exceeds the 16 MB limit.' };
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return { ok: false, error: 'IR file is not a valid RIFF/WAVE (.wav) file.' };
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 36 || 8 + riffSize > buf.length || buf.length - (8 + riffSize) > 1) {
    return { ok: false, error: 'IR WAV header size does not match file length.' };
  }
  const riffEnd = 8 + riffSize;
  const bounded = buf.subarray(0, riffEnd);
  let info;
  try {
    info = checkWav(bounded);
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'IR WAV chunk validation failed.' };
  }
  const frameBytes = info.channels * (info.bits / 8);
  if (!frameBytes || (info.dataBytes % frameBytes) !== 0) {
    return { ok: false, error: 'IR WAV audio data is not aligned to whole sample frames.' };
  }
  return { ok: true, info };
}

function isValidRiffWave(buf) {
  return validateIrWavBuffer(buf).ok;
}

function normalizeGuardKey(key) {
  return String(key || '').toLowerCase().replace(/^x[-_]/, '').replace(/[^a-z0-9]/g, '');
}

// Reject capture binary payloads, raw neural weight arrays, serial numbers / pedal names, and sidecar-only fields
// anywhere in a preset JSON (normalizing underscores/hyphens and optional x- prefixes).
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
    const norm = normalizeGuardKey(k);
    const at = pathStr ? pathStr + '.' + k : k;
    if (FORBIDDEN_PAYLOAD_KEYS.has(norm)) {
      return 'Refused: capture or audio payload field “' + at + '” cannot be stored in the preset library. Presets reference captures only.';
    }
    if (FORBIDDEN_PRIVACY_KEYS.has(norm) && v !== null && v !== undefined && String(v).trim() !== '') {
      return 'Refused: private field “' + at + '” (serial number or pedal name) cannot be stored in a preset file.';
    }
    if (FORBIDDEN_SIDECAR_KEYS.has(norm)) {
      return 'Refused: local sidecar field “' + at + '” belongs in index.json only, never inside a .nano-preset.json file.';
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
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, symlink: true, error: 'Symbolic links are not allowed.' };
    if (err && err.code === 'ENOENT') return { ok: false, notFound: true, error: 'File not found.' };
    return { ok: false, ioError: true, code: err && err.code, error: 'Could not open file: ' + err.message };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, nonRegular: true, error: 'Only regular files are allowed.' };
    if (st.size > maxBytes) {
      const capLabel = maxBytes >= 1024 * 1024 ? (maxBytes / (1024 * 1024)) + ' MiB' : Math.round(maxBytes / 1024) + ' KB';
      return { ok: false, tooLarge: true, error: 'The file exceeds the ' + capLabel + ' limit.' };
    }
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const remaining = (maxBytes + 1) - total;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        const capLabel = maxBytes >= 1024 * 1024 ? (maxBytes / (1024 * 1024)) + ' MiB' : Math.round(maxBytes / 1024) + ' KB';
        return { ok: false, tooLarge: true, error: 'The file exceeds the ' + capLabel + ' limit.' };
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total), mtimeMs: st.mtimeMs };
  } catch (err) {
    return { ok: false, ioError: true, code: err && err.code, error: 'Could not read file: ' + err.message };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function writeAll(fh, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, null);
    if (bytesWritten <= 0) throw new Error('Short write while saving file.');
    offset += bytesWritten;
  }
  // Propagate fsync errors: fail closed rather than publishing an un-synced file.
  await fh.sync();
}

// Atomic file writer.
// - Default (noOverwrite: false): exclusive temp file -> fsync -> rename (atomic replace for index.json).
// - noOverwrite: true (preset publication): exclusive temp file -> fsync -> kernel-atomic link(2) + unlink temp.
//   If link(2) is unsupported on the filesystem (EPERM/ENOSYS/ENOTSUP/EXDEV), fails closed without using
//   lstat+replace-rename so a destination created in any gap can NEVER be overwritten and no partial file is left.
async function writeAtomicFile(targetPath, buf, { noOverwrite = false } = {}) {
  const pathErr = await checkSafePath(targetPath, { allowMissingTarget: true });
  if (pathErr) return { ok: false, error: pathErr };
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
    await writeAll(fh, buf);
    await fh.close();
    fh = null;

    const recheck = await checkSafePath(targetPath, { allowMissingTarget: true });
    if (recheck) throw new Error(recheck);

    if (noOverwrite) {
      try {
        await fs.promises.link(tmpPath, targetPath);
        await fs.promises.unlink(tmpPath).catch(() => {});
      } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        if (err && err.code === 'EEXIST') {
          return { ok: false, exists: true, error: 'Target preset file already exists.' };
        }
        if (err && ['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(err.code)) {
          return {
            ok: false,
            error: 'Cannot publish preset atomically without overwrite on this filesystem (hard links unsupported: ' + err.code + ').',
          };
        }
        throw err;
      }
    } else {
      await fs.promises.rename(tmpPath, targetPath);
    }

    const finalStat = await fs.promises.lstat(targetPath);
    return { ok: true, mtimeMs: finalStat.mtimeMs };
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.unlink(tmpPath).catch(() => {});
    return { ok: false, error: 'Could not save file atomically: ' + err.message };
  }
}

function spawnFlockHolder(lockPath, timeoutMs, { platform = process.platform, spawnFn = spawn } = {}) {
  const candidates = buildLockCommandSpec(platform, lockPath, timeoutMs);
  const lockName = (platform === 'win32' ? path.win32 : path).basename(lockPath);

  const tryCandidate = (idx) => new Promise((resolve) => {
    if (idx >= candidates.length) {
      resolve({ ok: false, error: 'Could not acquire OS file lock on ' + lockName + ' (no lock helper available).' });
      return;
    }
    const { cmd, args, env } = candidates[idx];
    let settled = false;
    let stdout = '';
    let stderr = '';
    const opts = { stdio: ['pipe', 'pipe', 'pipe'] };
    if (env) opts.env = { ...process.env, ...env };
    const child = spawnFn(cmd, args, opts);
    const done = (res) => { if (!settled) { settled = true; clearTimeout(safetyTimer); resolve(res); } };
    const safetyTimer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      done({ ok: false, error: 'Timed out waiting for shared library lock (' + lockName + '); another editor process may be updating the library.' });
    }, timeoutMs + 2000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (isLockReadyOutput(stdout)) done({ ok: true, child });
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        clearTimeout(safetyTimer);
        if (!settled) { settled = true; tryCandidate(idx + 1).then(resolve); }
        return;
      }
      done({ ok: false, error: 'Could not start library lock helper: ' + err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      const reparseMatch = /ERR:reparse:(0x[0-9a-fA-F]+)/.exec(stderr);
      const ioMatch = /ERR:io:([^\r\n]+)/.exec(stderr);
      if (/ERR:symlink/.test(stderr)) done({ ok: false, error: 'Library lock file ' + lockName + ' cannot be a symbolic link.' });
      else if (reparseMatch) done({ ok: false, error: 'Library lock file ' + lockName + ' cannot be an unsupported reparse point (' + reparseMatch[1] + ').' });
      else if (/ERR:nonregular/.test(stderr)) done({ ok: false, error: 'Library lock file ' + lockName + ' must be a regular file.' });
      else if (ioMatch) done({ ok: false, error: 'Could not access shared library lock (' + lockName + '): ' + ioMatch[1].trim() });
      else if (/ERR:timeout/.test(stderr) || code === 4) {
        done({ ok: false, error: 'Timed out waiting for shared library lock (' + lockName + '); another editor process may be updating the library.' });
      } else {
        done({ ok: false, error: 'Could not acquire shared library lock (' + lockName + '): ' + (stderr.trim() || 'exit ' + code) });
      }
    });
  });

  return tryCandidate(0);
}

// Persistent .index.lock (macOS/Linux) or %LOCALAPPDATA% hash lock (Windows) coordinated via OS flock(LOCK_EX).
// NEVER unlinks the lock file so concurrent processes always lock the exact same persistent inode/file!
async function withIndexLock(rootDir, {
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  lockDir = null,
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  fallbackLockBase = null,
  spawnFn = spawn,
} = {}, fn) {
  const lockPath = resolveIndexLockPath(rootDir, { platform, env, home, lockDir, fallbackLockBase });
  const lockName = (platform === 'win32' ? path.win32 : path).basename(lockPath);
  if (platform === 'win32') {
    const lockParent = path.dirname(lockPath);
    const parentErr = await checkSafeDir(lockParent, { allowMissing: true });
    if (parentErr) return { ok: false, error: 'Library lock folder is not safe: ' + parentErr };
    try {
      fs.mkdirSync(lockParent, { recursive: true });
    } catch (err) {
      return { ok: false, error: 'Could not create library lock folder: ' + err.message };
    }
    const postErr = await checkSafeDir(lockParent, { allowMissing: false });
    if (postErr) return { ok: false, error: 'Library lock folder is not safe: ' + postErr };
  }
  const pathErr = await checkSafePath(lockPath, { allowMissingTarget: true });
  if (pathErr) return { ok: false, error: 'Library lock file ' + lockName + ' is not safe: ' + pathErr };

  const timeoutMs = Math.max(50, Number(lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
  const acquired = await spawnFlockHolder(lockPath, timeoutMs, { platform, spawnFn });
  if (!acquired.ok) return acquired;

  const { child } = acquired;
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    return await fn();
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    const killTimer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } }, 1000);
    await closed;
    clearTimeout(killTimer);
  }
}

async function preserveCorruptIndex(rootDir, rawBytes) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '').replace(/Z$/, 'Z');
  for (let i = 0; i < 8; i++) {
    const suffix = i === 0 ? stamp : stamp + '-' + crypto.randomBytes(2).toString('hex');
    const backupPath = path.join(rootDir, 'index.json.corrupt-' + suffix);
    const wr = await writeAtomicFile(backupPath, rawBytes, { noOverwrite: true });
    if (wr.ok) return { ok: true, backupName: path.basename(backupPath) };
    if (!wr.exists) return wr;
  }
  return { ok: false, error: 'Could not allocate a unique backup filename for corrupt index.json.' };
}

function safePresetRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) return null;
  if (hasDotSegment(rel)) return null;
  const parts = rel.split('/');
  if (parts.length !== 2 || parts[0] !== 'presets') return null;
  if (!isAllowedLibraryFilename('preset', parts[1])) return null;
  return parts[1];
}

function isValidV1Summary(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  if (typeof s.formatVersion !== 'string' || !s.formatVersion.trim()) return false;
  if (s.tempoBpm !== null && s.tempoBpm !== undefined && (typeof s.tempoBpm !== 'number' || !Number.isFinite(s.tempoBpm))) return false;
  if (s.captureName !== null && s.captureName !== undefined && typeof s.captureName !== 'string') return false;
  if (typeof s.captureSource !== 'string' || !s.captureSource.trim()) return false;
  if (s.captureHash !== null && s.captureHash !== undefined && typeof s.captureHash !== 'string') return false;
  if (s.cabName !== null && s.cabName !== undefined && typeof s.cabName !== 'string') return false;
  if (typeof s.cabSource !== 'string' || !s.cabSource.trim()) return false;
  if (s.cabMic !== null && s.cabMic !== undefined && typeof s.cabMic !== 'string') return false;
  if (!Array.isArray(s.effects) || !s.effects.every((e) => typeof e === 'string')) return false;
  if (!s.effectSlots || typeof s.effectSlots !== 'object' || Array.isArray(s.effectSlots)) return false;
  for (const slot of SLOTS) {
    const v = s.effectSlots[slot];
    if (v !== null && v !== undefined && typeof v !== 'string') return false;
  }
  return true;
}

// Matches Mac LibraryStore.swift v1 Codable schema exactly: accepts notes: null (and folder/irMd5: null),
// while requiring timestamps (addedAt, updatedAt), finite mtimeMs, and full summary fields.
function isValidV1Entry(id, entry) {
  if (!isValidLibraryId(id)) return false;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (!safePresetRelPath(entry.file)) return false;
  if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) return false;
  if (typeof entry.mtimeMs !== 'number' || !Number.isFinite(entry.mtimeMs)) return false;
  if (typeof entry.name !== 'string' || !entry.name.trim()) return false;
  if (!Array.isArray(entry.tags) || !entry.tags.every((t) => typeof t === 'string')) return false;
  if (entry.folder !== null && entry.folder !== undefined && typeof entry.folder !== 'string') return false;
  if (typeof entry.favorite !== 'boolean') return false;
  if (entry.notes !== null && entry.notes !== undefined && typeof entry.notes !== 'string') return false;
  if (entry.irMd5 !== null && entry.irMd5 !== undefined && (typeof entry.irMd5 !== 'string' || !/^[0-9a-f]{32}$/i.test(entry.irMd5))) return false;
  if (typeof entry.addedAt !== 'string' || !entry.addedAt.trim()) return false;
  if (typeof entry.updatedAt !== 'string' || !entry.updatedAt.trim()) return false;
  if (!isValidV1Summary(entry.summary)) return false;
  return true;
}

function isValidV1IndexShape(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.schemaVersion !== INDEX_SCHEMA_VERSION) return false;
  if (typeof parsed.updatedAt !== 'string' || !parsed.updatedAt.trim()) return false;
  if (!Array.isArray(parsed.folders) || !parsed.folders.every((f) => typeof f === 'string')) return false;
  if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return false;
  for (const [id, entry] of Object.entries(parsed.entries)) {
    if (!isValidV1Entry(id, entry)) return false;
  }
  return true;
}

const ALLOWED_LIBRARY_OPTIONS = new Set([
  'dir',
  'getDir',
  'useDefaultDir',
  'documentsDir',
  'getDocumentsDir',
  'lockDir',
  'formatDir',
  'maxIndexBytes',
  'lockTimeoutMs',
  'log',
]);

function createPresetLibrary(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createPresetLibrary requires an options object with dir, getDir, or useDefaultDir: true.');
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_LIBRARY_OPTIONS.has(key)) {
      throw new TypeError('createPresetLibrary: unrecognized option "' + key + '". Pass dir, getDir, or useDefaultDir: true.');
    }
  }
  const {
    dir,
    getDir,
    useDefaultDir = false,
    documentsDir,
    getDocumentsDir,
    lockDir,
    formatDir,
    maxIndexBytes = MAX_INDEX_BYTES,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    log = () => {},
  } = options;

  if (typeof useDefaultDir !== 'boolean') {
    throw new TypeError('createPresetLibrary: useDefaultDir must be a boolean.');
  }
  if (dir !== undefined && (typeof dir !== 'string' || !dir.trim())) {
    throw new TypeError('createPresetLibrary: dir must be a non-empty string.');
  }
  if (getDir !== undefined && typeof getDir !== 'function') {
    throw new TypeError('createPresetLibrary: getDir must be a function.');
  }
  if (documentsDir !== undefined && documentsDir !== null && (typeof documentsDir !== 'string' || !documentsDir.trim())) {
    throw new TypeError('createPresetLibrary: documentsDir must be a non-empty string or null.');
  }
  if (getDocumentsDir !== undefined && typeof getDocumentsDir !== 'function') {
    throw new TypeError('createPresetLibrary: getDocumentsDir must be a function.');
  }
  if (documentsDir !== undefined && getDocumentsDir !== undefined) {
    throw new TypeError('createPresetLibrary: pass either documentsDir or getDocumentsDir, not both.');
  }
  if (lockDir !== undefined && lockDir !== null && (typeof lockDir !== 'string' || !lockDir.trim())) {
    throw new TypeError('createPresetLibrary: lockDir must be a non-empty string or null.');
  }
  if (dir !== undefined && getDir !== undefined) {
    throw new TypeError('createPresetLibrary: pass either dir or getDir, not both.');
  }
  if (dir !== undefined && useDefaultDir) {
    throw new TypeError('createPresetLibrary: pass either dir or useDefaultDir: true, not both.');
  }
  if (dir === undefined && getDir === undefined && !useDefaultDir) {
    throw new TypeError('createPresetLibrary requires an explicit dir, getDir, or useDefaultDir: true.');
  }

  let cachedFormat = null;
  let cachedChecker = null;
  let queue = Promise.resolve();

  function currentDefaultDir() {
    if (typeof getDocumentsDir === 'function') {
      const docs = getDocumentsDir();
      if (docs && typeof docs === 'string' && path.isAbsolute(docs)) {
        return defaultLibraryDir({ documentsDir: docs });
      }
    } else if (documentsDir && typeof documentsDir === 'string' && path.isAbsolute(documentsDir)) {
      return defaultLibraryDir({ documentsDir });
    }
    return defaultLibraryDir();
  }

  function currentDir() {
    if (typeof getDir === 'function') {
      const d = getDir();
      if (typeof d === 'string' && d.trim()) return d.trim();
      if (useDefaultDir) return currentDefaultDir();
      throw new Error('createPresetLibrary: getDir() returned an empty or invalid path and useDefaultDir is not enabled.');
    }
    if (typeof dir === 'string' && dir.trim()) return dir.trim();
    if (useDefaultDir) return currentDefaultDir();
    throw new Error('createPresetLibrary: no library folder configured.');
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

  function newPresetId(existingEntries) {
    for (let i = 0; i < 128; i++) {
      const id = 'p_' + crypto.randomBytes(4).toString('hex');
      if (!existingEntries[id]) return id;
    }
    return null;
  }

  function idFromFilename(fileName, usedIds) {
    const m = /-([0-9a-f]{8})\.nano-preset\.json$/i.exec(fileName);
    if (m) {
      const candidate = 'p_' + m[1].toLowerCase();
      if (isValidLibraryId(candidate) && !usedIds.has(candidate)) return candidate;
    }
    for (let i = 0; i < 128; i++) {
      const id = 'p_' + crypto.randomBytes(4).toString('hex');
      if (!usedIds.has(id)) return id;
    }
    return null;
  }

  // Every file written says the current format version, whatever 1.x or draft it was read from (FORMAT.md, "Versions").
  // Only for a document the check has passed as it came: checked after this, a later 1.x would lose its format.newer.
  function asCurrentVersion(checkedDoc) {
    checkedDoc.formatVersion = NanoPresetFormat.VERSION;
    return checkedDoc;
  }
  const jsonBytes = (doc) => Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
  const warningText = (w) => (w.path ? w.path + ': ' : '') + w.message;

  function validatePresetSafety(bytes) {
    const checked = getChecker().check(bytes);
    if (!checked.ok || checked.kind !== 'preset' || !checked.data) {
      const errs = checked.errors.length
        ? checked.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' ')
        : 'This is not a valid nano-preset JSON document.';
      return { ok: false, error: 'Preset validation failed: ' + errs, errors: checked.errors };
    }
    const guardErr = checkNoCaptureOrPrivacyViolation(checked.data);
    if (guardErr) return { ok: false, error: guardErr };
    const unknownFields = checked.warnings.filter((w) => w.code === 'field.unknown');
    if (unknownFields.length) {
      return {
        ok: false,
        error: 'Refused: preset JSON contains unknown extra field(s) (' + unknownFields.map((w) => w.path).join(', ')
          + '). Remove non-standard fields before saving or reading in the local library.',
      };
    }
    return { ok: true, checked };
  }

  function validateBackupSafety(bytes) {
    if (bytes.length > MAX_BACKUP_BYTES) {
      return { ok: false, error: 'The backup JSON exceeds the 4 MB limit.' };
    }
    const checked = getChecker().check(bytes);
    if (!checked.ok || checked.kind !== 'backup' || !checked.data) {
      const errs = checked.errors.length
        ? checked.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' ')
        : 'This is not a valid nano-backup JSON document.';
      return { ok: false, error: 'Backup validation failed: ' + errs, errors: checked.errors };
    }
    const guardErr = checkNoCaptureOrPrivacyViolation(checked.data);
    if (guardErr) return { ok: false, error: guardErr };
    const unknownFields = checked.warnings.filter((w) => w.code === 'field.unknown');
    if (unknownFields.length) {
      return {
        ok: false,
        error: 'Refused: backup JSON contains unknown extra field(s) (' + unknownFields.map((w) => w.path).join(', ') + ').',
      };
    }
    return { ok: true, checked };
  }

  async function allocateBackupDir(rootDir, startedAt) {
    const backupsRoot = path.join(rootDir, 'backups');
    const base = formatBackupId(startedAt ? new Date(startedAt) : new Date());
    for (let i = 0; i <= 99; i++) {
      const backupId = i === 0 ? base : base + '-' + String(i).padStart(2, '0');
      if (!isValidBackupId(backupId)) continue;
      const dirPath = path.join(backupsRoot, backupId);
      const safeErr = await checkSafeDir(dirPath, { allowMissing: true });
      if (safeErr) return { ok: false, error: safeErr };
      try {
        await fs.promises.mkdir(dirPath);   // non-recursive: atomic EEXIST on collision
        return { ok: true, backupId, dirPath };
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        return { ok: false, error: 'Could not create backup folder: ' + err.message };
      }
    }
    return { ok: false, error: 'Could not allocate a unique backup folder name.' };
  }

  async function writeInterruptedMarkerFile(rootDir, markerObj) {
    const markerPath = path.join(rootDir, 'backups', INTERRUPTED_FILENAME);
    if (markerObj === null) {
      const safeErr = await checkSafePath(markerPath, { allowMissingTarget: true });
      if (safeErr) return { ok: false, error: safeErr };
      try { await fs.promises.unlink(markerPath); } catch (err) {
        if (!err || err.code !== 'ENOENT') return { ok: false, error: 'Could not clear interrupted backup marker: ' + err.message };
      }
      return { ok: true };
    }
    const clean = sanitizeInterruptedMarker(markerObj);
    if (!clean) return { ok: false, error: 'Invalid interrupted backup marker.' };
    const buf = Buffer.from(JSON.stringify(clean, null, 2) + '\n', 'utf8');
    if (buf.length > MAX_MANIFEST_BYTES) return { ok: false, error: 'Interrupted backup marker exceeds size limit.' };
    return writeAtomicFile(markerPath, buf, { noOverwrite: false });
  }

  function isFinalizedManifest(m) {
    return Boolean(m && m.inProgress === false && ['complete', 'partial', 'cancelled', 'interrupted', 'failed'].includes(m.state));
  }

  async function withLockedRoot(fn) {
    return serialized(async () => {
      const rootDir = currentDir();
      const prep = await ensureStructure(rootDir);
      if (!prep.ok) return prep;
      return withIndexLock(rootDir, { lockTimeoutMs, lockDir }, () => fn(rootDir));
    });
  }

  async function backupCreate(arg = {}) {
    if (arg.manifest !== undefined && (!arg.manifest || typeof arg.manifest !== 'object' || Array.isArray(arg.manifest))) {
      return { ok: false, error: 'manifest must be a plain object.' };
    }
    if (arg.manifest) {
      const guardErr = checkNoCaptureOrPrivacyViolation(arg.manifest);
      if (guardErr) return { ok: false, error: guardErr };
    }
    return withLockedRoot(async (rootDir) => {
      const alloc = await allocateBackupDir(rootDir, arg.startedAt);
      if (!alloc.ok) return alloc;

      const manifest = sanitizeManifest(arg.manifest || { startedAt: arg.startedAt }, alloc.backupId);
      const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      if (manifestBuf.length > MAX_MANIFEST_BYTES) {
        return { ok: false, error: 'Backup manifest exceeds size limit.' };
      }
      if (arg.interruptedMarker !== undefined && arg.interruptedMarker !== null) {
        if (typeof arg.interruptedMarker !== 'object' || Array.isArray(arg.interruptedMarker)) {
          return { ok: false, error: 'interruptedMarker must be a plain object or null.' };
        }
        const cleanMarker = sanitizeInterruptedMarker({ ...arg.interruptedMarker, backupId: alloc.backupId });
        if (!cleanMarker) return { ok: false, error: 'Invalid interrupted backup marker.' };
      }

      const mWr = await writeAtomicFile(path.join(alloc.dirPath, MANIFEST_FILENAME), manifestBuf, { noOverwrite: false });
      if (!mWr.ok) return mWr;

      if (arg.interruptedMarker && typeof arg.interruptedMarker === 'object') {
        const iWr = await writeInterruptedMarkerFile(rootDir, { ...arg.interruptedMarker, backupId: alloc.backupId });
        if (!iWr.ok) return iWr;
      }

      log('Created backup folder backups/' + alloc.backupId);
      return { ok: true, backupId: alloc.backupId, relDir: 'backups/' + alloc.backupId, manifest };
    });
  }

  async function backupSave(arg = {}) {
    const backupId = arg && arg.backupId;
    if (!isValidBackupId(backupId)) return { ok: false, error: 'backupId is not a valid backup folder id.' };

    return withLockedRoot(async (rootDir) => {
      const backupDir = path.join(rootDir, 'backups', backupId);
      const dirErr = await checkSafeDir(backupDir, { allowMissing: false });
      if (dirErr) return { ok: false, error: dirErr };

      // Finalized-folder guard: inspect existing manifest.json under .index.lock before ANY write!
      const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
      let existingManifest = null;
      let existingManifestPresent = false;
      try {
        const mst = await fs.promises.lstat(manifestPath);
        if (mst.isSymbolicLink() || !mst.isFile()) {
          return { ok: false, error: 'Backup manifest.json must be a regular file (not a symbolic link).' };
        }
        existingManifestPresent = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          return { ok: false, error: 'Could not inspect existing backup manifest.json: ' + err.message };
        }
      }
      if (existingManifestPresent) {
        const mRd = await readBoundedRegularFile(manifestPath, MAX_MANIFEST_BYTES);
        if (!mRd.ok) return { ok: false, error: 'Could not read existing backup manifest.json: ' + mRd.error };
        let parsedExisting;
        try {
          parsedExisting = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mRd.bytes));
        } catch {
          return { ok: false, error: 'Existing backup manifest.json is corrupt; refusing to overwrite.' };
        }
        if (!isValidExistingManifestShape(parsedExisting, backupId)) {
          return { ok: false, error: 'Existing backup manifest.json is invalid; refusing to overwrite.' };
        }
        existingManifest = sanitizeManifest(parsedExisting, backupId);
        if (isFinalizedManifest(existingManifest)) {
          return { ok: false, finalized: true, error: 'Backup folder “' + backupId + '” is already finalized and cannot be overwritten.' };
        }
      } else {
        // Refuse overwriting a folder that already has backup.nano-backup.json without a valid in-progress manifest.
        try {
          await fs.promises.lstat(path.join(backupDir, BACKUP_FILENAME));
          return { ok: false, finalized: true, error: 'Backup folder “' + backupId + '” has no in-progress manifest; refusing to overwrite.' };
        } catch (err) {
          if (!err || err.code !== 'ENOENT') return { ok: false, error: 'Could not inspect backup folder: ' + err.message };
        }
      }

      // Phase 1: Validate ALL inputs (backup JSON, manifest, interruptedMarker) BEFORE writing ANY file!
      let backupBuf = null;
      let sha256 = null;
      let bytesWritten = 0;
      let warnings = [];

      if (arg.backup !== undefined && arg.backup !== null) {
        let doc;
        if (typeof arg.backup === 'string') {
          if (Buffer.byteLength(arg.backup, 'utf8') > MAX_BACKUP_BYTES) {
            return { ok: false, error: 'The backup JSON exceeds the 4 MB limit.' };
          }
          try { doc = JSON.parse(arg.backup); } catch (err) {
            return { ok: false, error: 'backup is not valid JSON: ' + err.message };
          }
        } else if (typeof arg.backup === 'object' && !Array.isArray(arg.backup)) {
          try { doc = structuredClone(arg.backup); } catch {
            return { ok: false, error: 'backup could not be cloned as plain JSON.' };
          }
        } else {
          return { ok: false, error: 'backup must be a nano-backup JSON object.' };
        }

        const safe = validateBackupSafety(jsonBytes(doc));
        if (!safe.ok) return safe;

        const buf = jsonBytes(asCurrentVersion(safe.checked.data));
        backupBuf = buf;
        sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        bytesWritten = buf.length;
        warnings = safe.checked.warnings.map((w) => ({ code: w.code, path: w.path, message: w.message }));
      }

      let savedManifest = null;
      let manifestBuf = null;
      if (arg.manifest !== undefined && arg.manifest !== null) {
        if (typeof arg.manifest !== 'object' || Array.isArray(arg.manifest)) {
          return { ok: false, error: 'manifest must be a plain object.' };
        }
        const mGuardErr = checkNoCaptureOrPrivacyViolation(arg.manifest);
        if (mGuardErr) return { ok: false, error: mGuardErr };
        const merged = { ...arg.manifest };
        if (sha256) merged.backupSha256 = sha256;
        else if (!merged.backupSha256 && existingManifest && existingManifest.backupSha256) merged.backupSha256 = existingManifest.backupSha256;
        savedManifest = sanitizeManifest(merged, backupId);
        manifestBuf = Buffer.from(JSON.stringify(savedManifest, null, 2) + '\n', 'utf8');
        if (manifestBuf.length > MAX_MANIFEST_BYTES) {
          return { ok: false, error: 'Backup manifest exceeds size limit.' };
        }
      } else if (backupBuf !== null) {
        // Backup-only save: keep manifest.json's backupSha256 strictly consistent with backup.nano-backup.json!
        const baseManifest = existingManifest
          ? { ...existingManifest, backupSha256: sha256 }
          : { state: 'in_progress', inProgress: true, backupSha256: sha256 };
        savedManifest = sanitizeManifest(baseManifest, backupId);
        manifestBuf = Buffer.from(JSON.stringify(savedManifest, null, 2) + '\n', 'utf8');
        if (manifestBuf.length > MAX_MANIFEST_BYTES) {
          return { ok: false, error: 'Backup manifest exceeds size limit.' };
        }
      }

      if (arg.interruptedMarker !== undefined && arg.interruptedMarker !== null) {
        if (typeof arg.interruptedMarker !== 'object' || Array.isArray(arg.interruptedMarker)) {
          return { ok: false, error: 'interruptedMarker must be a plain object or null.' };
        }
        const cleanMarker = sanitizeInterruptedMarker({ ...arg.interruptedMarker, backupId });
        if (!cleanMarker) return { ok: false, error: 'Invalid interrupted backup marker.' };
        if (Buffer.byteLength(JSON.stringify(cleanMarker, null, 2) + '\n', 'utf8') > MAX_MANIFEST_BYTES) {
          return { ok: false, error: 'Interrupted backup marker exceeds size limit.' };
        }
      }

      // Phase 2: Publish atomically ONLY after every payload has passed validation!
      if (backupBuf !== null) {
        const wr = await writeAtomicFile(path.join(backupDir, BACKUP_FILENAME), backupBuf, { noOverwrite: false });
        if (!wr.ok) return wr;
      }
      if (manifestBuf !== null) {
        const mWr = await writeAtomicFile(manifestPath, manifestBuf, { noOverwrite: false });
        if (!mWr.ok) return mWr;
      }
      if (arg.interruptedMarker === null) {
        const clr = await writeInterruptedMarkerFile(rootDir, null);
        if (!clr.ok) return clr;
      } else if (arg.interruptedMarker && typeof arg.interruptedMarker === 'object') {
        const iWr = await writeInterruptedMarkerFile(rootDir, { ...arg.interruptedMarker, backupId });
        if (!iWr.ok) return iWr;
      }

      return { ok: true, backupId, bytes: bytesWritten, sha256, manifest: savedManifest, warnings };
    });
  }

  async function backupList() {
    return withLockedRoot(async (rootDir) => {
      const backupsRoot = path.join(rootDir, 'backups');
      let entries;
      try { entries = await fs.promises.readdir(backupsRoot); } catch (err) {
        return { ok: false, error: 'Could not read backups folder: ' + err.message };
      }

      const out = [];
      for (const name of entries.sort().reverse()) {
        if (!isValidBackupId(name)) continue;
        const dirPath = path.join(backupsRoot, name);
        let st;
        try { st = await fs.promises.lstat(dirPath); } catch { continue; }
        if (st.isSymbolicLink() || !st.isDirectory()) continue;

        let manifest = null;
        let manifestInvalid = false;
        const manifestPath = path.join(dirPath, MANIFEST_FILENAME);
        let manifestPresent = false;
        try {
          const mst = await fs.promises.lstat(manifestPath);
          manifestPresent = true;
          if (mst.isSymbolicLink() || !mst.isFile()) manifestInvalid = true;
        } catch (err) {
          if (err && err.code !== 'ENOENT') manifestInvalid = true;
        }
        if (manifestPresent && !manifestInvalid) {
          const mRd = await readBoundedRegularFile(manifestPath, MAX_MANIFEST_BYTES);
          if (mRd.ok) {
            try {
              const parsedM = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mRd.bytes));
              if (isValidExistingManifestShape(parsedM, name)) manifest = sanitizeManifest(parsedM, name);
              else manifestInvalid = true;
            } catch { manifestInvalid = true; }
          } else {
            manifestInvalid = true;
          }
        }
        let hasBackupFile = false;
        let backupBytes = 0;
        try {
          const bst = await fs.promises.lstat(path.join(dirPath, BACKUP_FILENAME));
          if (!bst.isSymbolicLink() && bst.isFile()) {
            hasBackupFile = true;
            backupBytes = bst.size;
          }
        } catch { /* no backup file yet */ }
        if (hasBackupFile && manifest && manifest.state !== 'in_progress' && !manifest.backupSha256) {
          manifest = null;
          manifestInvalid = true;
        }
        out.push({ backupId: name, relDir: 'backups/' + name, hasBackupFile, backupBytes, manifest, manifestInvalid });
      }
      return { ok: true, backups: out };
    });
  }

  async function backupGet(arg = {}) {
    const backupId = arg && arg.backupId;
    if (!isValidBackupId(backupId)) return { ok: false, error: 'backupId is not a valid backup folder id.' };

    return withLockedRoot(async (rootDir) => {
      const backupDir = path.join(rootDir, 'backups', backupId);
      const dirErr = await checkSafeDir(backupDir, { allowMissing: false });
      if (dirErr) return { ok: false, error: dirErr };

      let manifest = null;
      let manifestInvalid = false;
      let manifestError = null;
      const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
      let manifestPresent = false;
      try {
        const mst = await fs.promises.lstat(manifestPath);
        if (mst.isSymbolicLink() || !mst.isFile()) {
          return { ok: false, error: 'Backup manifest.json must be a regular file (not a symbolic link).' };
        }
        manifestPresent = true;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          manifestInvalid = true;
          manifestError = 'Could not inspect manifest.json: ' + err.message;
        }
      }
      if (manifestPresent) {
        const mRd = await readBoundedRegularFile(manifestPath, MAX_MANIFEST_BYTES);
        if (!mRd.ok) {
          manifestInvalid = true;
          manifestError = 'Could not read manifest.json: ' + mRd.error;
        } else {
          try {
            const parsedM = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mRd.bytes));
            if (isValidExistingManifestShape(parsedM, backupId)) {
              manifest = sanitizeManifest(parsedM, backupId);
            } else {
              manifestInvalid = true;
              manifestError = 'Backup manifest.json failed schema validation; sha256 integrity was not verified.';
            }
          } catch {
            manifestInvalid = true;
            manifestError = 'Backup manifest.json is not valid UTF-8 JSON; sha256 integrity was not verified.';
          }
        }
      }

      const bRd = await readBoundedRegularFile(path.join(backupDir, BACKUP_FILENAME), MAX_BACKUP_BYTES);
      if (!bRd.ok) return bRd;

      if (manifest && manifest.state !== 'in_progress' && !manifest.backupSha256) {
        manifest = null;
        manifestInvalid = true;
        manifestError = 'Backup manifest.json is missing a valid backupSha256 digest; integrity cannot be verified.';
      }

      let digestVerified = false;
      if (manifest && manifest.backupSha256) {
        const actualSha256 = crypto.createHash('sha256').update(bRd.bytes).digest('hex');
        if (actualSha256 !== manifest.backupSha256) {
          return { ok: false, error: 'The stored backup file failed integrity verification (sha256 mismatch).' };
        }
        digestVerified = true;
      }
      const safe = validateBackupSafety(bRd.bytes);
      if (!safe.ok) return safe;

      const warnings = safe.checked.warnings.map((w) => ({ code: w.code, path: w.path, message: w.message }));
      if (manifestInvalid && manifestError) {
        warnings.push({ code: 'manifest.invalid', path: 'manifest.json', message: manifestError });
      } else if (!digestVerified) {
        warnings.push({
          code: 'manifest.unverified',
          path: 'manifest.json',
          message: 'Backup has no verified sha256 digest (in-progress or missing manifest); extraction and export are blocked.',
        });
      }
      return {
        ok: true,
        backupId,
        backup: safe.checked.data,
        manifest,
        manifestInvalid,
        digestVerified,
        ...(manifestError ? { manifestError } : {}),
        warnings,
      };
    });
  }

  async function backupInterrupted() {
    return withLockedRoot(async (rootDir) => {
      const markerPath = path.join(rootDir, 'backups', INTERRUPTED_FILENAME);
      let markerExists = false;
      try {
        const mst = await fs.promises.lstat(markerPath);
        if (mst.isSymbolicLink() || !mst.isFile()) {
          return { ok: false, error: 'Interrupted backup marker must be a regular file (not a symbolic link).' };
        }
        markerExists = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          return { ok: false, error: 'Could not inspect interrupted backup marker: ' + err.message };
        }
      }
      if (markerExists) {
        const rd = await readBoundedRegularFile(markerPath, MAX_MANIFEST_BYTES);
        if (rd.ok) {
          try {
            const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes));
            const clean = sanitizeInterruptedMarker(parsed);
            if (clean) return { ok: true, interrupted: clean };
          } catch { /* fall through to manifest scan */ }
        } else if (!rd.notFound) {
          return { ok: false, error: 'Could not read interrupted backup marker: ' + rd.error };
        }
      }

      // Crash-recovery fallback: check newest manifests for leftover in_progress or unrestored forced mute.
      const backupsRoot = path.join(rootDir, 'backups');
      let entries = [];
      try { entries = await fs.promises.readdir(backupsRoot); } catch { /* empty */ }
      for (const name of entries.sort().reverse()) {
        if (!isValidBackupId(name)) continue;
        const dirPath = path.join(backupsRoot, name);
        let st;
        try { st = await fs.promises.lstat(dirPath); } catch { continue; }
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const mRd = await readBoundedRegularFile(path.join(dirPath, MANIFEST_FILENAME), MAX_MANIFEST_BYTES);
        if (!mRd.ok) continue;
        try {
          const parsedM = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mRd.bytes));
          if (!isValidExistingManifestShape(parsedM, name)) continue;
          const manifest = sanitizeManifest(parsedM, name);
          if (!manifest.recoveryDismissed && (manifest.inProgress || (manifest.interrupted && manifest.muteWasForcedOn && !manifest.muteRestored))) {
            return {
              ok: true,
              interrupted: sanitizeInterruptedMarker({
                backupId: name,
                state: manifest.inProgress ? 'in_progress' : 'interrupted',
                startedAt: manifest.startedAt,
                updatedAt: manifest.finishedAt || manifest.startedAt,
                originPreset: manifest.originPreset,
                originalMuteOutput: manifest.originalMuteOutput,
                muteConfirmed: manifest.muteConfirmed,
                muteWasForcedOn: manifest.muteWasForcedOn,
                muteRestored: manifest.muteRestored,
                lastCompletedPreset: manifest.lastCompletedPreset,
                reason: manifest.inProgress ? 'The previous backup did not finish cleanly.' : 'The previous backup was interrupted.',
              }, name),
            };
          }
        } catch { /* ignore */ }
      }
      return { ok: true, interrupted: null };
    });
  }

  async function backupClearInterrupted(arg = {}) {
    return withLockedRoot(async (rootDir) => {
      const clr = await writeInterruptedMarkerFile(rootDir, null);
      if (!clr.ok) return clr;

      const backupId = arg && isValidBackupId(arg.backupId) ? arg.backupId : null;
      if (backupId) {
        const backupDir = path.join(rootDir, 'backups', backupId);
        const dirErr = await checkSafeDir(backupDir, { allowMissing: false });
        if (!dirErr) {
          const mPath = path.join(backupDir, MANIFEST_FILENAME);
          const mRd = await readBoundedRegularFile(mPath, MAX_MANIFEST_BYTES);
          if (mRd.ok) {
            try {
              const parsedPrev = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mRd.bytes));
              if (isValidExistingManifestShape(parsedPrev, backupId)) {
                const prev = sanitizeManifest(parsedPrev, backupId);
                const next = sanitizeManifest({
                  ...prev,
                  state: prev.state === 'in_progress' ? 'interrupted' : prev.state,
                  inProgress: false,
                  interrupted: prev.state === 'in_progress' ? true : prev.interrupted,
                  muteRestored: arg.muteRestored ? true : prev.muteRestored,
                  recoveryDismissed: arg.dismissed ? true : prev.recoveryDismissed,
                }, backupId);
                await writeAtomicFile(mPath, Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8'), { noOverwrite: false });
              }
            } catch { /* ignore corrupt manifest */ }
          }
        }
      }
      return { ok: true };
    });
  }

  async function scanRestoreJournalsLocked(rootDir) {
    const backupsRoot = path.join(rootDir, 'backups');
    let entries = [];
    try { entries = await fs.promises.readdir(backupsRoot); } catch { return { ok: true, journals: [], invalid: [] }; }
    const journals = [];
    const invalid = [];
    for (const name of entries.sort().reverse()) {
      if (!isValidBackupId(name)) continue;
      const dirPath = path.join(backupsRoot, name);
      let dst;
      try { dst = await fs.promises.lstat(dirPath); } catch { continue; }
      if (dst.isSymbolicLink() || !dst.isDirectory()) continue;
      const jPath = path.join(dirPath, RESTORE_JOURNAL_FILENAME);
      let jst;
      try { jst = await fs.promises.lstat(jPath); } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        invalid.push({ backupId: name, error: 'Could not inspect restore-journal.json: ' + err.message });
        continue;
      }
      if (jst.isSymbolicLink() || !jst.isFile()) {
        return { ok: false, error: 'Restore journal restore-journal.json must be a regular file (not a symbolic link).' };
      }
      const rd = await readBoundedRegularFile(jPath, MAX_MANIFEST_BYTES);
      if (!rd.ok) {
        invalid.push({ backupId: name, error: 'Could not read restore-journal.json: ' + rd.error });
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes));
      } catch {
        invalid.push({ backupId: name, error: 'Restore journal restore-journal.json is not valid UTF-8 JSON.' });
        continue;
      }
      if (!isValidRestoreJournalShape(parsed, name)) {
        invalid.push({ backupId: name, error: 'Restore journal restore-journal.json failed schema validation.' });
        continue;
      }
      const clean = sanitizeRestoreJournal(parsed, name, parsed.runToken);
      if (!clean) {
        invalid.push({ backupId: name, error: 'Restore journal restore-journal.json is invalid.' });
        continue;
      }
      journals.push(clean);
    }
    journals.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { ok: true, journals, invalid };
  }

  async function restoreJournalGet(arg = {}) {
    const wantBackupId = arg && arg.backupId !== undefined && arg.backupId !== null ? arg.backupId : null;
    if (wantBackupId !== null && !isValidBackupId(wantBackupId)) {
      return { ok: false, error: 'backupId is not a valid backup folder id.' };
    }
    return withLockedRoot(async (rootDir) => {
      if (wantBackupId !== null) {
        const backupDir = path.join(rootDir, 'backups', wantBackupId);
        const dirErr = await checkSafeDir(backupDir, { allowMissing: false });
        if (dirErr) return { ok: false, error: dirErr };
        const jPath = path.join(backupDir, RESTORE_JOURNAL_FILENAME);
        let jst;
        try { jst = await fs.promises.lstat(jPath); } catch (err) {
          if (err && err.code === 'ENOENT') return { ok: true, journal: null };
          return { ok: false, error: 'Could not inspect restore-journal.json: ' + err.message };
        }
        if (jst.isSymbolicLink() || !jst.isFile()) {
          return { ok: false, error: 'Restore journal restore-journal.json must be a regular file (not a symbolic link).' };
        }
        const rd = await readBoundedRegularFile(jPath, MAX_MANIFEST_BYTES);
        if (!rd.ok) return { ok: false, error: 'Could not read restore-journal.json: ' + rd.error };
        let parsed;
        try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes)); } catch {
          return { ok: true, journal: null, journalInvalid: true, error: 'Restore journal is not valid UTF-8 JSON.' };
        }
        if (!isValidRestoreJournalShape(parsed, wantBackupId)) {
          return { ok: true, journal: null, journalInvalid: true, error: 'Restore journal failed validation.' };
        }
        return { ok: true, journal: sanitizeRestoreJournal(parsed, wantBackupId, parsed.runToken) };
      }

      const scanned = await scanRestoreJournalsLocked(rootDir);
      if (!scanned.ok) return scanned;
      if (scanned.journals.length) {
        return { ok: true, journal: scanned.journals[0], count: scanned.journals.length };
      }
      if (scanned.invalid.length) {
        return { ok: true, journal: null, journalInvalid: true, error: scanned.invalid[0].error, backupId: scanned.invalid[0].backupId };
      }
      return { ok: true, journal: null };
    });
  }

  async function restoreJournalWrite(arg = {}) {
    const backupId = arg && arg.backupId;
    const runToken = arg && arg.runToken;
    const create = Boolean(arg && arg.create);
    if (!isValidBackupId(backupId)) return { ok: false, error: 'backupId is not a valid backup folder id.' };
    if (!isValidRunToken(runToken)) return { ok: false, error: 'runToken is not a valid restore run identifier.' };
    if (!arg || !arg.journal || typeof arg.journal !== 'object' || Array.isArray(arg.journal)) {
      return { ok: false, error: 'journal must be a plain object.' };
    }
    const guardErr = checkNoCaptureOrPrivacyViolation(arg.journal);
    if (guardErr) return { ok: false, error: guardErr };

    const sanitized = sanitizeRestoreJournal(arg.journal, backupId, runToken);
    if (!sanitized || !isValidRestoreJournalShape(sanitized, backupId)) {
      return { ok: false, error: 'Restore journal payload is invalid (requires valid backupSha256 and status).' };
    }
    const buf = Buffer.from(JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
    if (buf.length > MAX_MANIFEST_BYTES) {
      return { ok: false, error: 'Restore journal exceeds size limit.' };
    }

    return withLockedRoot(async (rootDir) => {
      const backupDir = path.join(rootDir, 'backups', backupId);
      const dirErr = await checkSafeDir(backupDir, { allowMissing: false });
      if (dirErr) return { ok: false, error: dirErr };

      const jPath = path.join(backupDir, RESTORE_JOURNAL_FILENAME);
      if (create) {
        const scanned = await scanRestoreJournalsLocked(rootDir);
        if (!scanned.ok) return scanned;
        const other = scanned.journals.find((j) => j.backupId !== backupId || j.runToken !== runToken);
        if (other) {
          return {
            ok: false,
            conflict: true,
            existingJournal: other,
            error: 'Another restore session (' + other.backupId + ') is already paused or in progress. Resume or stop it first.',
          };
        }
        if (scanned.invalid.length) {
          return {
            ok: false,
            conflict: true,
            error: 'A corrupt restore journal exists (' + scanned.invalid[0].backupId + '). Clear or inspect it before starting a new restore.',
          };
        }
      } else {
        let jst;
        try { jst = await fs.promises.lstat(jPath); } catch (err) {
          return { ok: false, notFound: Boolean(err && err.code === 'ENOENT'), error: 'Existing restore journal not found for update.' };
        }
        if (jst.isSymbolicLink() || !jst.isFile()) {
          return { ok: false, error: 'Restore journal restore-journal.json must be a regular file (not a symbolic link).' };
        }
        const rd = await readBoundedRegularFile(jPath, MAX_MANIFEST_BYTES);
        if (!rd.ok) return { ok: false, error: 'Could not read existing restore journal: ' + rd.error };
        let prev;
        try { prev = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes)); } catch {
          return { ok: false, error: 'Existing restore journal is corrupt; refusing to overwrite.' };
        }
        if (!isValidRestoreJournalShape(prev, backupId) || prev.runToken !== runToken) {
          return {
            ok: false,
            mismatch: true,
            error: 'Refused: restore journal identity (runToken) does not match; refusing to overwrite a newer journal.',
          };
        }
      }

      const wr = await writeAtomicFile(jPath, buf, { noOverwrite: false });
      if (!wr.ok) return wr;
      return { ok: true, backupId, runToken, journal: sanitized };
    });
  }

  async function restoreJournalClear(arg = {}) {
    const backupId = arg && arg.backupId;
    const runToken = arg && arg.runToken;
    if (!isValidBackupId(backupId)) return { ok: false, error: 'backupId is not a valid backup folder id.' };
    if (!isValidRunToken(runToken)) return { ok: false, error: 'runToken is required to clear a restore journal.' };

    return withLockedRoot(async (rootDir) => {
      const backupDir = path.join(rootDir, 'backups', backupId);
      const dirErr = await checkSafeDir(backupDir, { allowMissing: false });
      if (dirErr) return { ok: false, error: dirErr };
      const jPath = path.join(backupDir, RESTORE_JOURNAL_FILENAME);
      let jst;
      try { jst = await fs.promises.lstat(jPath); } catch (err) {
        if (err && err.code === 'ENOENT') return { ok: true, cleared: false, notFound: true };
        return { ok: false, error: 'Could not inspect restore-journal.json: ' + err.message };
      }
      if (jst.isSymbolicLink() || !jst.isFile()) {
        return { ok: false, error: 'Restore journal restore-journal.json must be a regular file (not a symbolic link).' };
      }
      const rd = await readBoundedRegularFile(jPath, MAX_MANIFEST_BYTES);
      if (!rd.ok) return { ok: false, error: 'Could not read restore-journal.json: ' + rd.error };
      let parsed;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes)); } catch {
        return { ok: false, error: 'Restore journal is corrupt; refusing identity-mismatched clear.' };
      }
      if (parsed.backupId !== backupId || parsed.runToken !== runToken) {
        return {
          ok: false,
          mismatch: true,
          error: 'Refused: restore journal identity (backupId/runToken) does not match; preserving newer restore journal.',
        };
      }
      try {
        await fs.promises.unlink(jPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') return { ok: true, cleared: false, notFound: true };
        return { ok: false, error: 'Could not clear restore-journal.json: ' + err.message };
      }
      return { ok: true, cleared: true, backupId, runToken };
    });
  }

  // P0 (4): Validate active restore journal identity AND known boolean originalMuteOutput under .index.lock
  // BEFORE sending any Mute OFF write from the "Restore Mute & Stop" banner!
  async function restoreJournalVerify(arg = {}) {
    const backupId = arg && arg.backupId;
    const runToken = arg && arg.runToken;
    if (!isValidBackupId(backupId)) return { ok: false, mismatch: true, error: 'backupId is not a valid backup folder id.' };
    if (!isValidRunToken(runToken)) return { ok: false, mismatch: true, error: 'runToken is required to verify a restore journal.' };

    return withLockedRoot(async (rootDir) => {
      const scanned = await scanRestoreJournalsLocked(rootDir);
      if (!scanned.ok) return scanned;
      if (!scanned.journals.length) {
        return { ok: false, notFound: true, mismatch: true, error: 'No active restore journal exists on disk; no Mute write was sent.' };
      }
      const active = scanned.journals[0];
      if (active.backupId !== backupId || active.runToken !== runToken) {
        return {
          ok: false,
          mismatch: true,
          activeJournal: active,
          error: 'Refused: a newer or different restore journal is active on disk; no Mute write was sent.',
        };
      }
      if (typeof active.originalMuteOutput !== 'boolean') {
        return {
          ok: false,
          unknownMute: true,
          journal: active,
          error: 'Refused: original Mute Guitar Output state in the restore journal is unknown; no Mute write was sent.',
        };
      }
      return { ok: true, backupId, runToken, journal: active };
    });
  }

  // Verified local IR WAV lookup/read for Phase D missing-cab resolution.
  // Strictly validates RIFF/WAVE chunk structure (via checkWav), matching MD5, and <= 1 MB pedal transfer limit!
  async function resolveVerifiedLocalIrLocked(loaded, { md5, name } = {}) {
    let targetMd5 = typeof md5 === 'string' && MD5_RE.test(md5.trim().toLowerCase()) ? md5.trim().toLowerCase() : null;
    let suggestedName = typeof name === 'string' && name.trim() ? name.trim() : null;
    if (!targetMd5 && suggestedName) {
      const want = suggestedName.toLowerCase();
      for (const entry of Object.values(loaded.index.entries || {})) {
        if (!entry || !entry.irMd5 || !MD5_RE.test(String(entry.irMd5).toLowerCase())) continue;
        const cabName = entry.summary && typeof entry.summary.cabName === 'string' ? entry.summary.cabName.trim().toLowerCase() : '';
        if (cabName && cabName === want) {
          targetMd5 = String(entry.irMd5).toLowerCase();
          break;
        }
      }
    }
    if (!targetMd5) return { ok: true, found: false };

    const wavPath = path.join(loaded.rootDir, 'irs', targetMd5 + '.wav');
    const safeErr = await checkSafePath(wavPath, { allowMissingTarget: false });
    if (safeErr) return { ok: false, found: false, error: 'Local IR WAV path is unsafe: ' + safeErr };

    const rd = await readBoundedRegularFile(wavPath, MAX_IR_BYTES);
    if (!rd.ok) {
      if (rd.notFound) return { ok: true, found: false };
      return {
        ok: false,
        found: false,
        error: rd.tooLarge
          ? 'Cached local IR WAV exceeds the 1 MB pedal transfer limit.'
          : ('Could not read cached local IR WAV: ' + rd.error),
      };
    }

    const validWav = validateIrWavBuffer(rd.bytes);
    if (!validWav.ok) return { ok: false, found: false, error: validWav.error };

    const actualMd5 = crypto.createHash('md5').update(rd.bytes).digest('hex');
    if (actualMd5 !== targetMd5) {
      return { ok: false, found: false, error: 'Cached local IR WAV failed MD5 verification.' };
    }

    const filename = sanitizeWavFilename(suggestedName || ('ir-' + targetMd5.slice(0, 8)));
    return {
      ok: true,
      found: true,
      md5: targetMd5,
      bytes: rd.bytes,
      bytesLength: rd.bytes.length,
      sampleRate: validWav.fmt ? validWav.fmt.sampleRate : null,
      bits: validWav.fmt ? validWav.fmt.bits : null,
      channels: validWav.fmt ? validWav.fmt.channels : null,
      filename,
    };
  }

  async function irFindLocal(arg = {}) {
    return withLockedLibrary(async (loaded) => {
      const res = await resolveVerifiedLocalIrLocked(loaded, { md5: arg && arg.md5, name: arg && arg.name });
      if (!res.ok || !res.found) return res;
      return {
        ok: true,
        found: true,
        md5: res.md5,
        bytesLength: res.bytesLength,
        sampleRate: res.sampleRate,
        bits: res.bits,
        channels: res.channels,
        filename: res.filename,
      };
    });
  }

  async function irReadVerified(arg = {}) {
    return withLockedLibrary(async (loaded) => {
      const res = await resolveVerifiedLocalIrLocked(loaded, { md5: arg && arg.md5, name: arg && arg.name });
      if (!res.ok) return res;
      if (!res.found) return { ok: false, notFound: true, error: 'No verified local IR WAV matching this cab was found in Nano Cortex Library/irs/.' };
      return {
        ok: true,
        md5: res.md5,
        wavBase64: res.bytes.toString('base64'),
        bytesLength: res.bytesLength,
        sampleRate: res.sampleRate,
        bits: res.bits,
        channels: res.channels,
        filename: res.filename,
      };
    });
  }

  async function exportRestoreReportToPath({ text, targetPath }) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Restore report text is empty.' };
    const buf = Buffer.from(text, 'utf8');
    if (buf.length > MAX_REPORT_BYTES) return { ok: false, error: 'Restore report exceeds size limit.' };
    const pathErr = await checkSafePath(targetPath, { allowMissingTarget: true });
    if (pathErr) return { ok: false, error: pathErr };
    try { await fs.promises.mkdir(path.dirname(targetPath), { recursive: true }); }
    catch (err) { return { ok: false, error: 'Could not create target folder: ' + err.message }; }
    const wr = await writeAtomicFile(targetPath, buf, { noOverwrite: false });
    if (!wr.ok) return wr;
    return { ok: true, name: path.basename(targetPath), bytes: buf.length };
  }

  async function writeIndexCapped(indexPath, index) {
    const buf = Buffer.from(JSON.stringify(index, null, 2) + '\n', 'utf8');
    if (buf.length > maxIndexBytes) {
      const capLabel = maxIndexBytes >= 1024 * 1024 ? (maxIndexBytes / (1024 * 1024)) + ' MiB' : maxIndexBytes + ' bytes';
      return { ok: false, error: 'Library index.json exceeds the ' + capLabel + ' write limit; refusing to write.' };
    }
    return writeAtomicFile(indexPath, buf, { noOverwrite: false });
  }

  // Must be called while holding .index.lock so index.json is reloaded fresh and written atomically inside the lock.
  async function loadAndSyncIndexLocked(rootDir) {
    const indexPath = path.join(rootDir, 'index.json');
    const presetsDir = path.join(rootDir, 'presets');
    let rawIndex = null;
    let indexMissing = false;
    let corruptRawBytes = null;

    try {
      const st = await fs.promises.lstat(indexPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: 'Library index.json must be a regular file (not a symbolic link).' };
      }
      const rd = await readBoundedRegularFile(indexPath, maxIndexBytes);
      if (!rd.ok) {
        return { ok: false, error: 'Could not read library index.json (refusing to overwrite): ' + rd.error };
      }
      let decodedText = null;
      try {
        decodedText = new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes);
      } catch {
        corruptRawBytes = rd.bytes;
      }
      if (corruptRawBytes === null) {
        let parsed;
        try {
          parsed = JSON.parse(decodedText);
        } catch {
          corruptRawBytes = rd.bytes;
        }
        if (corruptRawBytes === null) {
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            corruptRawBytes = rd.bytes;
          } else if (typeof parsed.schemaVersion === 'number' && Number.isInteger(parsed.schemaVersion) && parsed.schemaVersion > INDEX_SCHEMA_VERSION) {
            return {
              ok: false,
              error: 'Library index.json uses newer schemaVersion ' + parsed.schemaVersion
                + ' (this editor supports version ' + INDEX_SCHEMA_VERSION + '); refusing to overwrite.',
            };
          } else if (!isValidV1IndexShape(parsed)) {
            corruptRawBytes = rd.bytes;
            // Salvage any individually valid entries while still preserving the corrupt original as index.json.corrupt-*!
            if (parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
              rawIndex = parsed;
            }
          } else {
            rawIndex = parsed;
          }
        }
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') indexMissing = true;
      else return { ok: false, error: 'Could not inspect library index.json (refusing to overwrite): ' + err.message };
    }

    const oldEntries = (rawIndex && rawIndex.entries && typeof rawIndex.entries === 'object' && !Array.isArray(rawIndex.entries))
      ? rawIndex.entries
      : {};
    const byFile = new Map();
    const oldList = [];
    for (const [id, entry] of Object.entries(oldEntries)) {
      if (!isValidV1Entry(id, entry)) continue;
      const base = safePresetRelPath(entry.file);
      const rel = 'presets/' + base;
      const item = { id, rel, entry };
      byFile.set(rel, item);
      oldList.push(item);
    }

    let dirItems;
    try {
      dirItems = await fs.promises.readdir(presetsDir);
    } catch (err) {
      return { ok: false, error: 'Could not read presets folder: ' + err.message };
    }

    // Collect and hash every regular .nano-preset.json candidate (failing safely on any I/O error other than ENOENT).
    // Always hashing prevents same-mtime replacements from bypassing swap detection or privacy checks.
    const candidates = [];
    for (const fileName of dirItems.sort()) {
      if (fileName.startsWith('.')) continue;
      if (!isAllowedLibraryFilename('preset', fileName)) continue;
      const fullPath = path.join(presetsDir, fileName);
      let st;
      try {
        st = await fs.promises.lstat(fullPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not inspect preset file “' + fileName + '”: ' + err.message };
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      const rd = await readBoundedRegularFile(fullPath, MAX_PRESET_BYTES);
      if (!rd.ok) {
        if (rd.notFound || rd.symlink || rd.nonRegular || rd.tooLarge) continue;
        return { ok: false, error: 'Could not read preset file “' + fileName + '”: ' + rd.error };
      }
      const sha256 = crypto.createHash('sha256').update(rd.bytes).digest('hex');
      candidates.push({ fileName, rel: 'presets/' + fileName, fullPath, rd, sha256 });
    }

    const nextEntries = {};
    const usedIds = new Set();
    const claimedPrevIds = new Set();
    let dirty = indexMissing || corruptRawBytes !== null;
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const folderSet = new Set(Array.isArray(rawIndex && rawIndex.folders)
      ? rawIndex.folders.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
      : []);

    const buildEntry = (cand, checked, meta) => {
      const folder = sanitizeFolder(meta.folder) || null;
      if (folder) folderSet.add(folder);
      return {
        file: cand.rel,
        sha256: cand.sha256,
        mtimeMs: cand.rd.mtimeMs,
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
    };

    // Pass 1: exact (file, sha256) matches ONLY — swapped files and modified files fall through to Pass 2!
    const unmatched = [];
    for (const cand of candidates) {
      const prevByFile = byFile.get(cand.rel);
      if (!prevByFile || prevByFile.entry.sha256 !== cand.sha256 || usedIds.has(prevByFile.id)) {
        unmatched.push(cand);
        continue;
      }
      const safe = validatePresetSafety(cand.rd.bytes);
      if (!safe.ok) { dirty = true; continue; }
      usedIds.add(prevByFile.id);
      claimedPrevIds.add(prevByFile.id);
      if (prevByFile.entry.folder) folderSet.add(prevByFile.entry.folder);
      if (prevByFile.entry.mtimeMs !== cand.rd.mtimeMs) {
        nextEntries[prevByFile.id] = { ...prevByFile.entry, mtimeMs: cand.rd.mtimeMs };
        dirty = true;
      } else {
        nextEntries[prevByFile.id] = prevByFile.entry;
      }
    }

    // Pass 2a: multi-entry ordered fallback queue per sha256 (only unclaimed old entries whose exact file+hash didn't match).
    const unclaimedBySha = new Map();
    const sortedUnclaimed = oldList
      .filter((item) => !claimedPrevIds.has(item.id))
      .sort((a, b) => a.rel.localeCompare(b.rel) || a.id.localeCompare(b.id));
    for (const item of sortedUnclaimed) {
      const q = unclaimedBySha.get(item.entry.sha256) || [];
      q.push(item);
      unclaimedBySha.set(item.entry.sha256, q);
    }

    const stillUnmatched = [];
    for (const cand of unmatched) {
      const safe = validatePresetSafety(cand.rd.bytes);
      if (!safe.ok) { dirty = true; continue; }
      const q = unclaimedBySha.get(cand.sha256);
      if (q && q.length > 0) {
        const fallback = q.shift();
        if (!usedIds.has(fallback.id)) {
          usedIds.add(fallback.id);
          claimedPrevIds.add(fallback.id);
          nextEntries[fallback.id] = buildEntry(cand, safe.checked, fallback.entry);
          dirty = true;
          continue;
        }
      }
      stillUnmatched.push({ cand, checked: safe.checked });
    }

    // Pass 2b: in-place edited files (same file, new sha256, old file entry still unclaimed) or brand-new files.
    for (const { cand, checked } of stillUnmatched) {
      const prevByFile = byFile.get(cand.rel);
      const inherit = prevByFile && !claimedPrevIds.has(prevByFile.id) && !usedIds.has(prevByFile.id) ? prevByFile : null;
      const id = inherit ? inherit.id : idFromFilename(cand.fileName, usedIds);
      if (!id) return { ok: false, error: 'Could not allocate a unique preset library id.' };
      usedIds.add(id);
      if (inherit) claimedPrevIds.add(inherit.id);
      nextEntries[id] = buildEntry(cand, checked, inherit ? inherit.entry : {});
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
      if (corruptRawBytes !== null) {
        const preserved = await preserveCorruptIndex(rootDir, corruptRawBytes);
        if (!preserved.ok) return { ok: false, error: 'Refused to replace corrupt index.json because backup failed: ' + preserved.error };
        log('Preserved corrupt index.json as ' + preserved.backupName);
      }
      const wr = await writeIndexCapped(indexPath, index);
      if (!wr.ok) return wr;
    }

    return { ok: true, index, rootDir };
  }

  async function withLockedLibrary(fn) {
    return serialized(async () => {
      const rootDir = currentDir();
      const prep = await ensureStructure(rootDir);
      if (!prep.ok) return prep;
      return withIndexLock(rootDir, { lockTimeoutMs, lockDir }, async () => {
        const loaded = await loadAndSyncIndexLocked(rootDir);
        if (!loaded.ok) return loaded;
        return fn(loaded);
      });
    });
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
    return withLockedLibrary(async (loaded) => {
      const limit = Number.isInteger(arg.limit) ? Math.max(1, Math.min(200, arg.limit)) : 50;
      const offset = Number.isInteger(arg.offset) ? Math.max(0, arg.offset) : 0;
      const sort = arg.sort === 'name' || arg.sort === 'added' ? arg.sort : 'updated';
      const all = sortEntries(Object.entries(loaded.index.entries).map(([id, entry]) => ({ id, entry })), sort);
      const slice = all.slice(offset, offset + limit).map(({ id, entry }) => toListItem(id, entry));
      return { ok: true, total: all.length, offset, limit, library_ready: true, presets: slice };
    });
  }

  async function search(arg = {}) {
    return withLockedLibrary(async (loaded) => {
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
    // Strict untrimmed opaque ID validation (^p_[0-9a-f]{8}$, exact length 10, no whitespace/newline).
    const id = arg && arg.library_id;
    if (!isValidLibraryId(id)) return { ok: false, error: 'library_id is not a valid local library preset id.' };
    const includeRaw = arg.include_raw !== false;
    return withLockedLibrary(async (loaded) => {
      const entry = loaded.index.entries[id];
      if (!entry) return { ok: false, notFound: true, error: 'No preset with library_id “' + id + '” exists in the local library.' };
      const base = safePresetRelPath(entry.file);
      if (!base) return { ok: false, error: 'The library entry points to an invalid preset path.' };

      const fullPath = path.join(loaded.rootDir, 'presets', base);
      const rd = await readBoundedRegularFile(fullPath, MAX_PRESET_BYTES);
      if (!rd.ok) return rd;

      // Always re-verify sha256 integrity + schema + privacy/forbidden-field guards on get()!
      const actualSha256 = crypto.createHash('sha256').update(rd.bytes).digest('hex');
      if (actualSha256 !== entry.sha256) {
        return { ok: false, error: 'The stored preset file failed integrity verification (sha256 mismatch).' };
      }
      const safe = validatePresetSafety(rd.bytes);
      if (!safe.ok) return safe;

      const preset = includeRaw ? safe.checked.data : stripRawFromPreset(safe.checked.data);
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
        warnings: safe.checked.warnings.map((w) => ({ code: w.code, path: w.path, message: w.message })),
      };
    });
  }

  async function save(arg = {}) {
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

    const given = jsonBytes(doc);
    if (given.length > MAX_PRESET_BYTES) return { ok: false, error: 'The preset JSON exceeds the 256 KB limit.' };

    const safe = validatePresetSafety(given);
    if (!safe.ok) return safe;
    const buf = jsonBytes(asCurrentVersion(safe.checked.data));

    return withLockedLibrary(async (loaded) => {
      const id = newPresetId(loaded.index.entries);
      if (!id) return { ok: false, error: 'Could not allocate a unique preset library id.' };
      const short8 = id.slice(2, 10);
      const slug = slugifyName(safe.checked.data.preset.name);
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
        name: safe.checked.data.preset.name,
        tags,
        folder,
        favorite,
        notes,
        irMd5: null,
        addedAt: nowIso,
        updatedAt: nowIso,
        summary: summarizePreset(safe.checked.data),
      };
      if (folder && !loaded.index.folders.includes(folder)) {
        loaded.index.folders.push(folder);
        loaded.index.folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      }
      loaded.index.updatedAt = nowIso;

      const indexWr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!indexWr.ok) {
        await fs.promises.unlink(fullPath).catch(() => {});
        return indexWr;
      }

      const warnings = safe.checked.warnings.map((w) => (w.path ? w.path + ': ' : '') + w.message);
      if (strippedWav) warnings.push('Stripped cab.wav reference when saving into the local library.');
      log('Saved preset ' + id + ' “' + safe.checked.data.preset.name + '” (' + fileName + ', ' + buf.length + ' bytes)');
      return {
        ok: true,
        saved: true,
        id,
        name: safe.checked.data.preset.name,
        tags,
        folder,
        warnings,
      };
    });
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

  function sanitizeWavFilename(name) {
    let base = String(name || '')
      .trim()
      .replace(/\.wav$/i, '')
      .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[. ]+|[. ]+$/g, '');
    if (!base || RESERVED_WIN.test(base)) base = base ? base + '-ir' : 'impulse-response';
    if (base.length > 80) base = base.slice(0, 80).replace(/[. ]+$/g, '') || 'impulse-response';
    return base + '.wav';
  }

  function decodePayloadBytes(raw, maxBytes) {
    if (Buffer.isBuffer(raw)) {
      if (raw.length > maxBytes) return { ok: false, tooLarge: true, error: 'File exceeds the size limit.' };
      return { ok: true, bytes: raw };
    }
    if (raw instanceof Uint8Array) {
      if (raw.byteLength > maxBytes) return { ok: false, tooLarge: true, error: 'File exceeds the size limit.' };
      return { ok: true, bytes: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) };
    }
    if (raw instanceof ArrayBuffer) {
      if (raw.byteLength > maxBytes) return { ok: false, tooLarge: true, error: 'File exceeds the size limit.' };
      return { ok: true, bytes: Buffer.from(raw) };
    }
    if (typeof raw === 'string') {
      if (Buffer.byteLength(raw, 'utf8') > maxBytes) return { ok: false, tooLarge: true, error: 'File exceeds the size limit.' };
      return { ok: true, bytes: Buffer.from(raw, 'utf8') };
    }
    return { ok: false, error: 'Unsupported file payload.' };
  }

  async function listCachedIrMd5s(rootDir) {
    const set = new Set();
    let names = [];
    try { names = await fs.promises.readdir(path.join(rootDir, 'irs')); } catch { return set; }
    for (const f of names) {
      const m = /^([0-9a-f]{32})\.wav$/i.exec(f);
      if (!m) continue;
      try {
        const st = await fs.promises.lstat(path.join(rootDir, 'irs', f));
        if (!st.isSymbolicLink() && st.isFile() && st.size >= 12 && st.size <= MAX_WAV_BYTES) {
          set.add(m[1].toLowerCase());
        }
      } catch { /* ignore */ }
    }
    return set;
  }

  function toBrowseItem(id, entry, cachedIrs) {
    const s = entry.summary || {};
    const irMd5 = typeof entry.irMd5 === 'string' && MD5_RE.test(entry.irMd5.toLowerCase()) ? entry.irMd5.toLowerCase() : null;
    return {
      id,
      name: entry.name,
      tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
      folder: entry.folder || null,
      favorite: Boolean(entry.favorite),
      notes: typeof entry.notes === 'string' ? entry.notes : '',
      irMd5,
      hasLocalIr: Boolean(irMd5 && cachedIrs && cachedIrs.has(irMd5)),
      addedAt: entry.addedAt || null,
      updatedAt: entry.updatedAt || entry.addedAt || null,
      summary: {
        formatVersion: s.formatVersion || NanoPresetFormat.VERSION,
        tempoBpm: s.tempoBpm !== undefined ? s.tempoBpm : null,
        captureName: s.captureName || null,
        captureSource: s.captureSource || 'unknown',
        captureHash: s.captureHash || null,
        cabName: s.cabName || null,
        cabSource: s.cabSource || 'unknown',
        cabMic: s.cabMic || null,
        effects: Array.isArray(s.effects) ? [...s.effects] : [],
        effectSlots: s.effectSlots && typeof s.effectSlots === 'object' ? { ...s.effectSlots } : {},
      },
    };
  }

  async function browse() {
    return withLockedLibrary(async (loaded) => {
      const cachedIrs = await listCachedIrMd5s(loaded.rootDir);
      const presets = Object.entries(loaded.index.entries).map(([id, entry]) => toBrowseItem(id, entry, cachedIrs));
      return {
        ok: true,
        folders: [...loaded.index.folders],
        presets,
        total: presets.length,
        updatedAt: loaded.index.updatedAt,
      };
    });
  }

  // Updates ONLY local metadata in index.json (favorite, folder, tags, notes) — NEVER mutates presets/*.nano-preset.json!
  async function updateMeta(arg = {}) {
    const id = arg && arg.library_id;
    if (!isValidLibraryId(id)) return { ok: false, error: 'library_id is not a valid local library preset id.' };

    let nextTags = undefined;
    if (Object.prototype.hasOwnProperty.call(arg, 'tags')) {
      nextTags = sanitizeTags(arg.tags);
      if (nextTags === null) return { ok: false, error: 'tags must be a list of up to 20 strings (each at most 40 characters).' };
    }
    let nextFolder = undefined;
    if (Object.prototype.hasOwnProperty.call(arg, 'folder')) {
      nextFolder = sanitizeFolder(arg.folder);
      if (nextFolder === undefined) return { ok: false, error: 'folder must be text of at most 64 characters.' };
    }
    let nextNotes = undefined;
    if (Object.prototype.hasOwnProperty.call(arg, 'notes')) {
      nextNotes = sanitizeNotes(arg.notes);
      if (nextNotes === undefined) return { ok: false, error: 'notes must be text of at most 2000 characters.' };
    }
    let nextFavorite = undefined;
    if (Object.prototype.hasOwnProperty.call(arg, 'favorite')) {
      if (typeof arg.favorite !== 'boolean') return { ok: false, error: 'favorite must be a boolean.' };
      nextFavorite = arg.favorite;
    }

    return withLockedLibrary(async (loaded) => {
      const entry = loaded.index.entries[id];
      if (!entry) return { ok: false, notFound: true, error: 'No preset with library_id “' + id + '” exists in the local library.' };

      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      let resolvedFolder = entry.folder || null;
      if (nextFolder !== undefined) {
        if (nextFolder === null) {
          resolvedFolder = null;
        } else {
          const existing = loaded.index.folders.find((f) => f.toLowerCase() === nextFolder.toLowerCase());
          resolvedFolder = existing || nextFolder;
          if (!existing) {
            loaded.index.folders.push(resolvedFolder);
            loaded.index.folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
          }
        }
      }

      const updated = {
        ...entry,
        ...(nextFavorite !== undefined ? { favorite: nextFavorite } : {}),
        ...(nextFolder !== undefined ? { folder: resolvedFolder } : {}),
        ...(nextTags !== undefined ? { tags: nextTags } : {}),
        ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
        updatedAt: nowIso,
      };
      loaded.index.entries[id] = updated;
      loaded.index.updatedAt = nowIso;

      const wr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!wr.ok) return wr;
      const cachedIrs = await listCachedIrMd5s(loaded.rootDir);
      return { ok: true, id, entry: toBrowseItem(id, updated, cachedIrs), folders: [...loaded.index.folders] };
    });
  }

  async function folderCreate(arg = {}) {
    const clean = sanitizeFolder(arg && arg.name);
    if (!clean) return { ok: false, error: 'Folder name must be 1 to 64 characters.' };
    return withLockedLibrary(async (loaded) => {
      const existing = loaded.index.folders.find((f) => f.toLowerCase() === clean.toLowerCase());
      if (existing) return { ok: true, name: existing, existed: true, folders: [...loaded.index.folders] };
      loaded.index.folders.push(clean);
      loaded.index.folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      loaded.index.updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const wr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!wr.ok) return wr;
      return { ok: true, name: clean, existed: false, folders: [...loaded.index.folders] };
    });
  }

  async function folderRename(arg = {}) {
    const oldClean = sanitizeFolder(arg && arg.oldName);
    const newClean = sanitizeFolder(arg && arg.newName);
    if (!oldClean || !newClean) return { ok: false, error: 'Folder names must be 1 to 64 characters.' };
    return withLockedLibrary(async (loaded) => {
      const idx = loaded.index.folders.findIndex((f) => f.toLowerCase() === oldClean.toLowerCase());
      if (idx < 0) return { ok: false, error: 'Folder “' + oldClean + '” was not found.' };
      const prevName = loaded.index.folders[idx];
      const collision = loaded.index.folders.find((f, i) => i !== idx && f.toLowerCase() === newClean.toLowerCase());
      if (collision) return { ok: false, error: 'A folder named “' + collision + '” already exists.' };

      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      loaded.index.folders[idx] = newClean;
      loaded.index.folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      let updatedCount = 0;
      for (const entry of Object.values(loaded.index.entries)) {
        if (entry.folder && entry.folder.toLowerCase() === prevName.toLowerCase()) {
          entry.folder = newClean;
          entry.updatedAt = nowIso;
          updatedCount++;
        }
      }
      loaded.index.updatedAt = nowIso;
      const wr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!wr.ok) return wr;
      return { ok: true, oldName: prevName, newName: newClean, updatedCount, folders: [...loaded.index.folders] };
    });
  }

  async function folderDelete(arg = {}) {
    const clean = sanitizeFolder(arg && arg.name);
    if (!clean) return { ok: false, error: 'Folder name is required.' };
    return withLockedLibrary(async (loaded) => {
      const idx = loaded.index.folders.findIndex((f) => f.toLowerCase() === clean.toLowerCase());
      if (idx < 0) return { ok: false, error: 'Folder “' + clean + '” was not found.' };
      const removed = loaded.index.folders[idx];
      loaded.index.folders.splice(idx, 1);

      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      let clearedCount = 0;
      for (const entry of Object.values(loaded.index.entries)) {
        if (entry.folder && entry.folder.toLowerCase() === removed.toLowerCase()) {
          entry.folder = null;
          entry.updatedAt = nowIso;
          clearedCount++;
        }
      }
      loaded.index.updatedAt = nowIso;
      const wr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!wr.ok) return wr;
      return { ok: true, name: removed, clearedCount, folders: [...loaded.index.folders] };
    });
  }

  async function duplicate(arg = {}) {
    const id = arg && arg.library_id;
    if (!isValidLibraryId(id)) return { ok: false, error: 'library_id is not a valid local library preset id.' };

    return withLockedLibrary(async (loaded) => {
      const entry = loaded.index.entries[id];
      if (!entry) return { ok: false, notFound: true, error: 'No preset with library_id “' + id + '” exists in the local library.' };
      const base = safePresetRelPath(entry.file);
      if (!base) return { ok: false, error: 'The library entry points to an invalid preset path.' };

      const fullPath = path.join(loaded.rootDir, 'presets', base);
      const rd = await readBoundedRegularFile(fullPath, MAX_PRESET_BYTES);
      if (!rd.ok) return rd;
      const actualSha256 = crypto.createHash('sha256').update(rd.bytes).digest('hex');
      if (actualSha256 !== entry.sha256) {
        return { ok: false, error: 'The stored preset file failed integrity verification (sha256 mismatch).' };
      }
      const safe = validatePresetSafety(rd.bytes);
      if (!safe.ok) return safe;

      const copyDoc = asCurrentVersion(structuredClone(safe.checked.data));
      const baseName = String(copyDoc.preset.name || 'Preset').trim();
      const suffix = ' Copy';
      const trimmedBase = trimUtf8Bytes(baseName, 64 - Buffer.byteLength(suffix, 'utf8')).trim() || 'Preset';
      copyDoc.preset.name = trimmedBase + suffix;

      const buf = Buffer.from(JSON.stringify(copyDoc, null, 2) + '\n', 'utf8');
      if (buf.length > MAX_PRESET_BYTES) return { ok: false, error: 'The duplicated preset exceeds the 256 KB limit.' };
      const recheck = validatePresetSafety(buf);
      if (!recheck.ok) return recheck;

      const newId = newPresetId(loaded.index.entries);
      if (!newId) return { ok: false, error: 'Could not allocate a unique preset library id.' };
      const fileName = slugifyName(copyDoc.preset.name) + '-' + newId.slice(2, 10) + PRESET_EXT;
      const newFullPath = path.join(loaded.rootDir, 'presets', fileName);
      const wr = await writeAtomicFile(newFullPath, buf, { noOverwrite: true });
      if (!wr.ok) return wr;

      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const newSha = crypto.createHash('sha256').update(buf).digest('hex');
      const newEntry = {
        file: 'presets/' + fileName,
        sha256: newSha,
        mtimeMs: wr.mtimeMs,
        name: copyDoc.preset.name,
        tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
        folder: entry.folder || null,
        favorite: false,
        notes: typeof entry.notes === 'string' ? entry.notes : '',
        irMd5: entry.irMd5 || null,
        addedAt: nowIso,
        updatedAt: nowIso,
        summary: summarizePreset(recheck.checked.data),
      };
      loaded.index.entries[newId] = newEntry;
      loaded.index.updatedAt = nowIso;

      const idxWr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!idxWr.ok) {
        await fs.promises.unlink(newFullPath).catch(() => {});
        return idxWr;
      }
      const cachedIrs = await listCachedIrMd5s(loaded.rootDir);
      log('Duplicated preset ' + id + ' -> ' + newId + ' “' + copyDoc.preset.name + '”');
      return { ok: true, id: newId, name: copyDoc.preset.name, entry: toBrowseItem(newId, newEntry, cachedIrs), warnings: safe.checked.warnings.map(warningText) };
    });
  }

  // Soft-delete: moves preset JSON into .trash/ (never permanently deletes) and updates index.json under lock.
  async function remove(arg = {}) {
    const id = arg && arg.library_id;
    if (!isValidLibraryId(id)) return { ok: false, error: 'library_id is not a valid local library preset id.' };

    return withLockedLibrary(async (loaded) => {
      const entry = loaded.index.entries[id];
      if (!entry) return { ok: false, notFound: true, error: 'No preset with library_id “' + id + '” exists in the local library.' };
      const base = safePresetRelPath(entry.file);
      if (!base) return { ok: false, error: 'The library entry points to an invalid preset path.' };

      const srcPath = path.join(loaded.rootDir, 'presets', base);
      const srcErr = await checkSafePath(srcPath, { allowMissingTarget: false });
      if (srcErr) return { ok: false, error: srcErr };

      const trashDir = path.join(loaded.rootDir, '.trash');
      const trashErr = await checkSafeDir(trashDir, { allowMissing: false });
      if (trashErr) return { ok: false, error: trashErr };

      const stamp = new Date().toISOString().replace(/[:.]/g, '').replace(/Z$/, 'Z');
      let dstPath = null;
      let trashedName = null;
      for (let i = 0; i < 16; i++) {
        const suffix = i === 0 ? '' : '-' + crypto.randomBytes(2).toString('hex');
        const candidateName = stamp + suffix + '-' + base;
        const candidatePath = path.join(trashDir, candidateName);
        const dstErr = await checkSafePath(candidatePath, { allowMissingTarget: true });
        if (dstErr) return { ok: false, error: dstErr };
        try {
          await fs.promises.lstat(candidatePath);
          continue;
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            dstPath = candidatePath;
            trashedName = candidateName;
            break;
          }
          return { ok: false, error: 'Could not inspect .trash folder: ' + err.message };
        }
      }
      if (!dstPath) return { ok: false, error: 'Could not allocate a unique filename in .trash/.' };

      try {
        await fs.promises.rename(srcPath, dstPath);
      } catch (err) {
        return { ok: false, error: 'Could not move preset to .trash/: ' + err.message };
      }

      const prevEntry = loaded.index.entries[id];
      delete loaded.index.entries[id];
      loaded.index.updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

      const idxWr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
      if (!idxWr.ok) {
        loaded.index.entries[id] = prevEntry;
        await fs.promises.rename(dstPath, srcPath).catch(() => {});
        return idxWr;
      }

      log('Moved preset ' + id + ' “' + entry.name + '” to .trash/' + trashedName);
      return { ok: true, id, name: entry.name, trashedFile: '.trash/' + trashedName };
    });
  }

  async function cacheVerifiedIrWavLocked(rootDir, wavBytes, expectedMd5) {
    const wavCheck = validateIrWavBuffer(wavBytes);
    if (!wavCheck.ok) return wavCheck;
    const actualMd5 = crypto.createHash('md5').update(wavBytes).digest('hex');
    if (expectedMd5 && actualMd5 !== String(expectedMd5).toLowerCase()) {
      return { ok: false, error: 'IR WAV MD5 mismatch (expected ' + String(expectedMd5).toLowerCase() + ', got ' + actualMd5 + ').' };
    }
    const targetPath = path.join(rootDir, 'irs', actualMd5 + '.wav');
    const safeErr = await checkSafePath(targetPath, { allowMissingTarget: true });
    if (safeErr) return { ok: false, error: safeErr };
    try {
      const existing = await readBoundedRegularFile(targetPath, MAX_WAV_BYTES);
      if (existing.ok && crypto.createHash('md5').update(existing.bytes).digest('hex') === actualMd5 && validateIrWavBuffer(existing.bytes).ok) {
        return { ok: true, md5: actualMd5, existed: true };
      }
    } catch { /* write fresh */ }
    const wr = await writeAtomicFile(targetPath, wavBytes, { noOverwrite: false });
    if (!wr.ok) return wr;
    return { ok: true, md5: actualMd5, existed: false };
  }

  function payloadByteLength(raw) {
    if (Buffer.isBuffer(raw)) return raw.length;
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) return raw.byteLength;
    if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
    return 0;
  }

  // Pure in-memory payload import (for Drag-and-Drop and native Open dialog — renderer never passes filesystem paths!).
  async function importPayloads(arg = {}) {
    const files = Array.isArray(arg && arg.files) ? arg.files : [];
    if (!files.length) return { ok: false, error: 'No files provided to import.' };
    if (files.length > MAX_IMPORT_BATCH) {
      return { ok: false, error: 'Too many files dropped at once (maximum ' + MAX_IMPORT_BATCH + ' per import).' };
    }
    const defaultFolder = arg && arg.folder !== undefined ? sanitizeFolder(arg.folder) : null;
    if (defaultFolder === undefined) return { ok: false, error: 'folder must be text of at most 64 characters.' };

    // Enforce aggregate cumulative WAV byte cap across deduplicated irAssets + inline irFiles BEFORE decoding!
    const irAssetsRaw = arg && arg.irAssets && typeof arg.irAssets === 'object' && !Array.isArray(arg.irAssets) ? arg.irAssets : null;
    let totalWavBytes = 0;
    const irAssets = new Map();
    if (irAssetsRaw) {
      const assetEntries = Object.entries(irAssetsRaw);
      if (assetEntries.length > MAX_IMPORT_BATCH) {
        return { ok: false, error: 'Too many IR WAV assets in a single import batch.' };
      }
      for (const [k, rawVal] of assetEntries) {
        const len = payloadByteLength(rawVal);
        if (len > MAX_WAV_BYTES) {
          return { ok: false, error: 'An IR WAV asset exceeds the 16 MB single-file limit.' };
        }
        totalWavBytes += len;
        if (totalWavBytes > MAX_IMPORT_TOTAL_WAV_BYTES) {
          return { ok: false, error: 'Total IR WAV size in this import exceeds the 32 MB batch limit.' };
        }
        irAssets.set(String(k), rawVal);
      }
    }
    for (const item of files) {
      const inlineList = Array.isArray(item && item.irFiles) ? item.irFiles.slice(0, 32) : [];
      for (const f of inlineList) {
        if (!f || f.tooLarge || f.error) continue;
        totalWavBytes += payloadByteLength(f.bytes);
        if (totalWavBytes > MAX_IMPORT_TOTAL_WAV_BYTES) {
          return { ok: false, error: 'Total IR WAV size in this import exceeds the 32 MB batch limit.' };
        }
      }
    }

    return withLockedLibrary(async (loaded) => {
      const results = [];
      const writtenPresetPaths = [];
      let importedCount = 0;
      let backupCount = 0;
      let rejectedCount = 0;
      let indexDirty = false;
      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const canonicalFolder = defaultFolder
        ? (loaded.index.folders.find((f) => f.toLowerCase() === defaultFolder.toLowerCase()) || defaultFolder)
        : null;

      for (const item of files) {
        const rawName = String((item && item.name) || '').trim();
        const displayName = rawName ? path.basename(rawName.replace(/\\/g, '/')) : 'unnamed';
        if (item && item.preRejectedError) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: item.preRejectedCode || 'file.invalid', error: String(item.preRejectedError) });
          continue;
        }
        if (FORBIDDEN_CAPTURE_EXT.test(displayName)) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'capture.forbidden', error: CAPTURE_REJECT_MESSAGE });
          continue;
        }
        if (/\.wav$/i.test(displayName)) {
          rejectedCount++;
          results.push({
            name: displayName,
            status: 'rejected',
            code: 'wav.standalone',
            error: 'Standalone .wav files can’t be imported as presets. Drop a preset folder containing both the .nano-preset.json and irs/*.wav.',
          });
          continue;
        }
        if (!/\.json$/i.test(displayName)) {
          rejectedCount++;
          results.push({
            name: displayName,
            status: 'rejected',
            code: 'file.unsupported',
            error: 'Unsupported file type. Drop .nano-preset.json or .nano-backup.json files.',
          });
          continue;
        }
        if (item && item.tooLarge) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'file.tooLarge', error: 'File exceeds the size limit.' });
          continue;
        }

        const decoded = decodePayloadBytes(item && item.bytes, MAX_BACKUP_BYTES);
        if (!decoded.ok) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: decoded.tooLarge ? 'file.tooLarge' : 'file.invalid', error: decoded.error });
          continue;
        }

        const checked = getChecker().check(decoded.bytes);
        if (!checked.ok || !checked.data) {
          rejectedCount++;
          const msg = checked.errors.length
            ? checked.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' ')
            : 'This is not a valid Nano Cortex preset or backup JSON file.';
          results.push({ name: displayName, status: 'rejected', code: (checked.errors[0] && checked.errors[0].code) || 'format.invalid', error: msg, errors: checked.errors });
          continue;
        }

        if (checked.kind === 'backup') {
          const safeBackup = validateBackupSafety(decoded.bytes);
          if (!safeBackup.ok) {
            rejectedCount++;
            results.push({ name: displayName, status: 'rejected', code: 'backup.invalid', error: safeBackup.error });
            continue;
          }
          const usedPresets = (safeBackup.checked.data.presets || []).filter((p) => p && (p.status === 'ok' || p.status === 'partial') && p.preset);
          backupCount++;
          results.push({
            name: displayName,
            status: 'backup',
            kind: 'backup',
            backup: safeBackup.checked.data,
            presetCount: usedPresets.length,
            complete: Boolean(safeBackup.checked.data.complete),
            warnings: safeBackup.checked.warnings.map((w) => (w.path ? w.path + ': ' : '') + w.message),
          });
          continue;
        }

        if (checked.kind !== 'preset') {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'format.unknown', error: 'Unrecognized JSON format.' });
          continue;
        }

        if (decoded.bytes.length > MAX_PRESET_BYTES) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'file.tooLarge', error: 'The preset JSON exceeds the 256 KB limit.' });
          continue;
        }
        const safePreset = validatePresetSafety(decoded.bytes);
        if (!safePreset.ok) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'preset.invalid', error: safePreset.error });
          continue;
        }

        const doc = structuredClone(safePreset.checked.data);
        const itemWarnings = safePreset.checked.warnings.map((w) => (w.path ? w.path + ': ' : '') + w.message);
        let irMd5 = null;

        // Validate and optionally cache referenced IR WAV if present in cab.wav.
        if (doc.preset && doc.preset.cab && doc.preset.cab.wav) {
          const wavRef = doc.preset.cab.wav;
          const relTarget = String(wavRef.file || '').replace(/\\/g, '/').replace(/^\.\//, '');
          const irRefs = Array.isArray(item && item.irRefs) ? item.irRefs.slice(0, 32) : [];
          const irFiles = Array.isArray(item && item.irFiles) ? item.irFiles.slice(0, 32) : [];
          const matchRel = (f) => {
            const p = String((f && f.relPath) || '').replace(/\\/g, '/').replace(/^\.\//, '');
            return p === relTarget || p.toLowerCase() === relTarget.toLowerCase();
          };
          const matchedRef = irRefs.find(matchRel);
          let matchedIr = null;
          if (matchedRef) {
            if (matchedRef.tooLarge || matchedRef.error) {
              matchedIr = matchedRef;
            } else if (matchedRef.assetKey !== undefined && irAssets.has(String(matchedRef.assetKey))) {
              matchedIr = { relPath: matchedRef.relPath, bytes: irAssets.get(String(matchedRef.assetKey)) };
            }
          }
          if (!matchedIr) matchedIr = irFiles.find(matchRel) || null;
          if (matchedIr) {
            if (matchedIr.tooLarge) {
              rejectedCount++;
              results.push({ name: displayName, status: 'rejected', code: 'wav.tooLarge', error: String(matchedIr.error || 'IR WAV file exceeds the 16 MB limit.') });
              continue;
            }
            if (matchedIr.error) {
              rejectedCount++;
              results.push({ name: displayName, status: 'rejected', code: 'wav.invalid', error: String(matchedIr.error) });
              continue;
            }
            const wavDec = decodePayloadBytes(matchedIr.bytes, MAX_WAV_BYTES);
            if (!wavDec.ok) {
              rejectedCount++;
              results.push({ name: displayName, status: 'rejected', code: 'wav.invalid', error: wavDec.error });
              continue;
            }
            const cached = await cacheVerifiedIrWavLocked(loaded.rootDir, wavDec.bytes, wavRef.md5);
            if (!cached.ok) {
              rejectedCount++;
              results.push({ name: displayName, status: 'rejected', code: 'wav.invalid', error: cached.error });
              continue;
            }
            irMd5 = cached.md5;
          } else {
            itemWarnings.push('Referenced IR WAV (“' + relTarget + '”) was not included; imported preset without local IR WAV.');
          }
          delete doc.preset.cab.wav;
        }

        const cleanJson = JSON.stringify(asCurrentVersion(doc), null, 2) + '\n';
        const cleanBuf = Buffer.from(cleanJson, 'utf8');
        if (cleanBuf.length > MAX_PRESET_BYTES) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'file.tooLarge', error: 'The preset JSON exceeds the 256 KB limit.' });
          continue;
        }
        const finalSafe = validatePresetSafety(cleanBuf);
        if (!finalSafe.ok) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'preset.invalid', error: finalSafe.error });
          continue;
        }

        const id = newPresetId(loaded.index.entries);
        if (!id) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'id.exhausted', error: 'Could not allocate a unique preset library id.' });
          continue;
        }
        const fileName = slugifyName(finalSafe.checked.data.preset.name) + '-' + id.slice(2, 10) + PRESET_EXT;
        const fullPath = path.join(loaded.rootDir, 'presets', fileName);
        const wr = await writeAtomicFile(fullPath, cleanBuf, { noOverwrite: true });
        if (!wr.ok) {
          rejectedCount++;
          results.push({ name: displayName, status: 'rejected', code: 'io.write', error: wr.error });
          continue;
        }
        writtenPresetPaths.push(fullPath);

        const sha256 = crypto.createHash('sha256').update(cleanBuf).digest('hex');
        loaded.index.entries[id] = {
          file: 'presets/' + fileName,
          sha256,
          mtimeMs: wr.mtimeMs,
          name: finalSafe.checked.data.preset.name,
          tags: [],
          folder: canonicalFolder,
          favorite: false,
          notes: '',
          irMd5,
          addedAt: nowIso,
          updatedAt: nowIso,
          summary: summarizePreset(finalSafe.checked.data),
        };
        if (canonicalFolder && !loaded.index.folders.some((f) => f.toLowerCase() === canonicalFolder.toLowerCase())) {
          loaded.index.folders.push(canonicalFolder);
          loaded.index.folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        }
        indexDirty = true;
        importedCount++;
        results.push({
          name: displayName,
          status: 'imported',
          kind: 'preset',
          id,
          presetName: finalSafe.checked.data.preset.name,
          hasLocalIr: Boolean(irMd5),
          warnings: itemWarnings,
        });
      }

      if (indexDirty) {
        loaded.index.updatedAt = nowIso;
        const idxWr = await writeIndexCapped(path.join(loaded.rootDir, 'index.json'), loaded.index);
        if (!idxWr.ok) {
          for (const p of writtenPresetPaths) await fs.promises.unlink(p).catch(() => {});
          return idxWr;
        }
      }

      return { ok: true, results, importedCount, backupCount, rejectedCount };
    });
  }

  function wrapBackupSlotAsPresetDoc(backupDoc, slotEntry) {
    const origin = backupDoc && backupDoc.origin && typeof backupDoc.origin === 'object' ? backupDoc.origin : {};
    return {
      format: 'nano-preset',
      formatVersion: NanoPresetFormat.VERSION,
      origin: {
        app: origin.app || 'Nano Cortex Editor',
        appVersion: origin.appVersion !== undefined ? origin.appVersion : null,
        firmware: origin.firmware !== undefined ? origin.firmware : null,
        exportedAt: origin.exportedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      },
      preset: structuredClone(slotEntry.preset),
    };
  }

  async function importBackup(arg = {}) {
    const mode = arg && (arg.mode === 'extract-presets' ? 'extract-presets' : 'add-backup');
    let doc;
    if (typeof arg.backup === 'string') {
      if (Buffer.byteLength(arg.backup, 'utf8') > MAX_BACKUP_BYTES) {
        return { ok: false, error: 'The backup JSON exceeds the 4 MB limit.' };
      }
      try { doc = JSON.parse(arg.backup); } catch (err) {
        return { ok: false, error: 'backup is not valid JSON: ' + err.message };
      }
    } else if (arg.backup && typeof arg.backup === 'object' && !Array.isArray(arg.backup)) {
      try { doc = structuredClone(arg.backup); } catch {
        return { ok: false, error: 'backup could not be cloned as plain JSON.' };
      }
    } else {
      return { ok: false, error: 'backup must be a nano-backup JSON object.' };
    }

    const safe = validateBackupSafety(jsonBytes(doc));
    if (!safe.ok) return safe;
    const validDoc = asCurrentVersion(safe.checked.data);
    const buf = jsonBytes(validDoc);
    const warnings = safe.checked.warnings.map(warningText);

    if (mode === 'add-backup') {
      return withLockedRoot(async (rootDir) => {
        const startedAt = (validDoc.origin && validDoc.origin.exportedAt) || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        const alloc = await allocateBackupDir(rootDir, startedAt);
        if (!alloc.ok) return alloc;
        const counts = { ok: 0, empty: 0, partial: 0, failed: 0 };
        for (const p of validDoc.presets || []) {
          if (p && p.status in counts) counts[p.status]++;
        }
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        const manifest = sanitizeManifest({
          state: validDoc.complete ? 'complete' : 'partial',
          inProgress: false,
          interrupted: false,
          incomplete: !validDoc.complete,
          startedAt,
          finishedAt: startedAt,
          counts,
          backupSha256: sha256,
          appVersion: validDoc.origin && validDoc.origin.appVersion,
          firmware: validDoc.origin && validDoc.origin.firmware,
        }, alloc.backupId);
        const bWr = await writeAtomicFile(path.join(alloc.dirPath, BACKUP_FILENAME), buf, { noOverwrite: true });
        if (!bWr.ok) {
          await fs.promises.rm(alloc.dirPath, { recursive: true, force: true }).catch(() => {});
          return bWr;
        }
        const mWr = await writeAtomicFile(path.join(alloc.dirPath, MANIFEST_FILENAME), Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'), { noOverwrite: false });
        if (!mWr.ok) {
          await fs.promises.rm(alloc.dirPath, { recursive: true, force: true }).catch(() => {});
          return mWr;
        }
        log('Imported backup into backups/' + alloc.backupId);
        return { ok: true, mode: 'add-backup', backupId: alloc.backupId, counts, manifest, warnings };
      });
    }

    // mode === 'extract-presets'
    const folderClean = arg.folder !== undefined ? sanitizeFolder(arg.folder) : null;
    if (folderClean === undefined) return { ok: false, error: 'folder must be text of at most 64 characters.' };
    const usedSlots = (validDoc.presets || []).filter((p) => p && (p.status === 'ok' || p.status === 'partial') && p.preset);
    if (!usedSlots.length) return { ok: false, error: 'This backup contains no non-empty presets to extract.' };

    const files = usedSlots.map((slot) => {
      const presetDoc = wrapBackupSlotAsPresetDoc(validDoc, slot);
      const slug = slugifyName(presetDoc.preset.name || ('preset-' + slot.number));
      return {
        name: slug + PRESET_EXT,
        bytes: Buffer.from(JSON.stringify(presetDoc, null, 2) + '\n', 'utf8'),
      };
    });
    const res = await importPayloads({ files, folder: folderClean });
    if (!res.ok) return res;
    return {
      ok: true,
      mode: 'extract-presets',
      extractedCount: res.importedCount,
      rejectedCount: res.rejectedCount,
      extractedIds: res.results.filter((r) => r.status === 'imported').map((r) => r.id),
      results: res.results,
      warnings,
    };
  }

  function requireVerifiedBackupManifest(got) {
    if (!got || !got.ok) return got || { ok: false, error: 'Could not read backup.' };
    if (got.manifestInvalid || !got.manifest || !got.digestVerified) {
      return {
        ok: false,
        manifestInvalid: Boolean(got.manifestInvalid || !got.manifest),
        digestVerified: false,
        error: 'Refused: backup has no verified sha256 digest (' + (got.manifestError || 'in-progress, missing, or invalid manifest') + ').',
      };
    }
    return null;
  }

  async function extractBackupPreset(arg = {}) {
    const backupId = arg && arg.backupId;
    const presetNumber = Number(arg && arg.presetNumber);
    if (!isValidBackupId(backupId)) return { ok: false, error: 'backupId is not a valid backup folder id.' };
    if (!Number.isInteger(presetNumber) || presetNumber < 1 || presetNumber > 64) {
      return { ok: false, error: 'presetNumber must be an integer between 1 and 64.' };
    }
    const got = await backupGet({ backupId });
    const manifestErr = requireVerifiedBackupManifest(got);
    if (manifestErr) return manifestErr;
    const slot = (got.backup.presets || []).find((p) => p && p.number === presetNumber);
    if (!slot || !slot.preset) return { ok: false, error: 'Preset ' + presetNumber + ' in backup ' + backupId + ' is empty or unavailable.' };
    const presetDoc = wrapBackupSlotAsPresetDoc(got.backup, slot);
    const saved = await save({ preset: presetDoc, folder: arg.folder });
    // The version belongs to the backup, not to the preset taken out of it.
    const newer = got.warnings.filter((w) => w.code === 'format.newer').map(warningText);
    return saved.ok ? { ...saved, warnings: [...newer, ...saved.warnings] } : saved;
  }

  async function extractBackupAll(arg = {}) {
    const backupId = arg && arg.backupId;
    if (!isValidBackupId(backupId)) return { ok: false, error: 'backupId is not a valid backup folder id.' };
    const got = await backupGet({ backupId });
    const manifestErr = requireVerifiedBackupManifest(got);
    if (manifestErr) return manifestErr;
    return importBackup({ backup: got.backup, mode: 'extract-presets', folder: arg.folder });
  }

  // Called ONLY by main process after showing a native Save dialog (renderer never passes targetPath!).
  async function exportPresetToPath({ library_id, includeIrWav = false, targetPath }) {
    if (!isValidLibraryId(library_id)) return { ok: false, error: 'library_id is not a valid local library preset id.' };
    const pathErr = await checkSafePath(targetPath, { allowMissingTarget: true });
    if (pathErr) return { ok: false, error: pathErr };

    return withLockedLibrary(async (loaded) => {
      const entry = loaded.index.entries[library_id];
      if (!entry) return { ok: false, notFound: true, error: 'No preset with library_id “' + library_id + '” exists in the local library.' };
      const base = safePresetRelPath(entry.file);
      if (!base) return { ok: false, error: 'The library entry points to an invalid preset path.' };

      const srcPath = path.join(loaded.rootDir, 'presets', base);
      const rd = await readBoundedRegularFile(srcPath, MAX_PRESET_BYTES);
      if (!rd.ok) return rd;
      const actualSha256 = crypto.createHash('sha256').update(rd.bytes).digest('hex');
      if (actualSha256 !== entry.sha256) {
        return { ok: false, error: 'The stored preset file failed integrity verification (sha256 mismatch).' };
      }
      const safe = validatePresetSafety(rd.bytes);
      if (!safe.ok) return safe;

      const doc = structuredClone(safe.checked.data);
      let includedIrWav = false;
      let irWavFile = null;
      let irWavBytes = null;
      let irDstPath = null;
      let irAlreadyIdentical = false;

      if (includeIrWav === true) {
        if (!entry.irMd5 || !MD5_RE.test(String(entry.irMd5).toLowerCase())) {
          return { ok: false, error: 'No cached local IR WAV is associated with this preset.' };
        }
        const md5 = entry.irMd5.toLowerCase();
        const cachedWavPath = path.join(loaded.rootDir, 'irs', md5 + '.wav');
        const wavRd = await readBoundedRegularFile(cachedWavPath, MAX_WAV_BYTES);
        if (!wavRd.ok) return { ok: false, error: 'Could not read cached IR WAV: ' + wavRd.error };
        const wavValid = validateIrWavBuffer(wavRd.bytes);
        if (!wavValid.ok) return wavValid;
        const actualMd5 = crypto.createHash('md5').update(wavRd.bytes).digest('hex');
        if (actualMd5 !== md5) return { ok: false, error: 'Cached IR WAV failed MD5 verification.' };

        const exportDir = path.dirname(targetPath);
        const irsDir = path.join(exportDir, 'irs');
        const irsDirErr = await checkSafeDir(irsDir, { allowMissing: true });
        if (irsDirErr) return { ok: false, error: 'Refused to write IR WAV into unsafe folder: ' + irsDirErr };

        const baseWavName = sanitizeWavFilename((doc.preset.cab && doc.preset.cab.name) || entry.name);
        const stem = baseWavName.replace(/\.wav$/i, '');
        const candidates = [baseWavName, stem + '-' + md5.slice(0, 8) + '.wav'];
        let chosenName = null;
        let chosenPath = null;
        for (const candName of candidates) {
          const candPath = path.join(irsDir, candName);
          const candErr = await checkSafePath(candPath, { allowMissingTarget: true });
          if (candErr) return { ok: false, error: candErr };
          try {
            const st = await fs.promises.lstat(candPath);
            if (st.isSymbolicLink() || !st.isFile()) {
              return { ok: false, error: 'Refused to use a symbolic link or non-regular file at irs/' + candName + '.' };
            }
            const existingRd = await readBoundedRegularFile(candPath, MAX_WAV_BYTES);
            if (existingRd.ok && crypto.createHash('md5').update(existingRd.bytes).digest('hex') === md5) {
              chosenName = candName;
              chosenPath = candPath;
              irAlreadyIdentical = true;
              break;
            }
            // Different content exists at this filename: try collision-free suffix rather than overwriting!
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              chosenName = candName;
              chosenPath = candPath;
              irAlreadyIdentical = false;
              break;
            }
            return { ok: false, error: 'Could not inspect export IR path: ' + err.message };
          }
        }
        if (!chosenName || !chosenPath) {
          return { ok: false, error: 'Could not export IR WAV without overwriting an existing different file in irs/.' };
        }

        doc.preset.cab.wav = { file: 'irs/' + chosenName, md5 };
        irDstPath = chosenPath;
        irWavBytes = wavRd.bytes;
        includedIrWav = true;
        irWavFile = 'irs/' + chosenName;
      }

      const json = JSON.stringify(asCurrentVersion(doc), null, 2) + '\n';
      const outBuf = Buffer.from(json, 'utf8');
      if (outBuf.length > MAX_PRESET_BYTES) return { ok: false, error: 'The exported preset exceeds the 256 KB limit.' };
      const recheck = getChecker().check(outBuf);
      if (!recheck.ok) {
        return { ok: false, error: 'Export self-check failed: ' + recheck.errors.map((e) => e.message).join(' ') };
      }

      let wroteNewWav = false;
      try {
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
        if (includedIrWav && irDstPath && irWavBytes && !irAlreadyIdentical) {
          await fs.promises.mkdir(path.dirname(irDstPath), { recursive: true });
          const wavWr = await writeAtomicFile(irDstPath, irWavBytes, { noOverwrite: true });
          if (!wavWr.ok) return wavWr;
          wroteNewWav = true;
        }
      } catch (err) {
        return { ok: false, error: 'Could not prepare export folder: ' + err.message };
      }

      const wr = await writeAtomicFile(targetPath, outBuf, { noOverwrite: false });
      if (!wr.ok) {
        if (wroteNewWav && irDstPath) await fs.promises.unlink(irDstPath).catch(() => {});
        return wr;
      }
      log('Exported library preset ' + library_id + ' to ' + path.basename(targetPath) + (includedIrWav ? ' (with ' + irWavFile + ')' : ''));
      return { ok: true, name: path.basename(targetPath), includedIrWav, irWavFile };
    });
  }

  // Exports backup.nano-backup.json ONLY (never manifest.json!). Called ONLY by main process after native Save dialog.
  async function exportBackupToPath({ backupId, targetPath }) {
    const got = await backupGet({ backupId });
    const manifestErr = requireVerifiedBackupManifest(got);
    if (manifestErr) return manifestErr;
    const pathErr = await checkSafePath(targetPath, { allowMissingTarget: true });
    if (pathErr) return { ok: false, error: pathErr };
    const buf = Buffer.from(JSON.stringify(asCurrentVersion(structuredClone(got.backup)), null, 2) + '\n', 'utf8');
    if (buf.length > MAX_BACKUP_BYTES) return { ok: false, error: 'The backup JSON exceeds the 4 MB limit.' };
    try { await fs.promises.mkdir(path.dirname(targetPath), { recursive: true }); }
    catch (err) { return { ok: false, error: 'Could not create target folder: ' + err.message }; }
    const wr = await writeAtomicFile(targetPath, buf, { noOverwrite: false });
    if (!wr.ok) return wr;
    return { ok: true, name: path.basename(targetPath), bytes: buf.length };
  }

  // Safely reads native-dialog-selected files (plus sibling irs/*.wav strictly inside the JSON file's own folder)
  // deduplicating shared WAV files into irAssets and enforcing cumulative WAV caps before reading. Called ONLY by main!
  async function importFromDiskPaths(filePaths = []) {
    const payloads = [];
    const irAssets = {};
    const diskWavCache = new Map(); // canonicalPath -> { assetKey } | { tooLarge, error }
    let nextAssetId = 0;
    let totalWavBytes = 0;

    for (const filePath of filePaths.slice(0, MAX_IMPORT_BATCH)) {
      const displayName = path.basename(String(filePath || '')) || 'file';
      if (FORBIDDEN_CAPTURE_EXT.test(displayName)) {
        payloads.push({ name: displayName, bytes: Buffer.alloc(0) });
        continue;
      }
      const pathErr = await checkSafePath(filePath, { allowMissingTarget: false });
      if (pathErr) {
        payloads.push({ name: displayName, preRejectedCode: 'file.unsafe', preRejectedError: pathErr });
        continue;
      }
      const rd = await readBoundedRegularFile(filePath, MAX_BACKUP_BYTES);
      if (!rd.ok) {
        payloads.push({ name: displayName, preRejectedCode: rd.tooLarge ? 'file.tooLarge' : 'file.read', preRejectedError: rd.error || 'Could not read file.' });
        continue;
      }
      const irRefs = [];
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rd.bytes));
        const wavRel = parsed && parsed.preset && parsed.preset.cab && parsed.preset.cab.wav && parsed.preset.cab.wav.file;
        if (typeof wavRel === 'string' && wavRel && !hasDotSegment(wavRel) && !path.isAbsolute(wavRel) && !wavRel.includes('\\')) {
          const baseDir = path.dirname(filePath);
          const candidate = path.resolve(baseDir, wavRel);
          const relCheck = path.relative(baseDir, candidate);
          if (relCheck && !relCheck.startsWith('..') && !path.isAbsolute(relCheck)) {
            if (diskWavCache.has(candidate)) {
              const cached = diskWavCache.get(candidate);
              if (cached) irRefs.push({ relPath: wavRel, ...cached });
            } else {
              const remainingWavBudget = MAX_IMPORT_TOTAL_WAV_BYTES - totalWavBytes;
              if (remainingWavBudget <= 0) {
                const capEntry = { tooLarge: true, error: 'Total IR WAV size in this import exceeds the 32 MB batch limit.' };
                diskWavCache.set(candidate, capEntry);
                irRefs.push({ relPath: wavRel, ...capEntry });
              } else {
                const wavRd = await readBoundedRegularFile(candidate, Math.min(MAX_WAV_BYTES, remainingWavBudget));
                if (wavRd.ok) {
                  totalWavBytes += wavRd.bytes.length;
                  const assetKey = 'd' + (nextAssetId++);
                  irAssets[assetKey] = wavRd.bytes;
                  diskWavCache.set(candidate, { assetKey });
                  irRefs.push({ relPath: wavRel, assetKey });
                } else if (!wavRd.notFound) {
                  const errEntry = { tooLarge: Boolean(wavRd.tooLarge), error: wavRd.error };
                  diskWavCache.set(candidate, errEntry);
                  irRefs.push({ relPath: wavRel, ...errEntry });
                } else {
                  diskWavCache.set(candidate, null);
                }
              }
            }
          }
        }
      } catch { /* let importPayloads report parse errors */ }
      payloads.push({ name: displayName, bytes: rd.bytes, irRefs });
    }
    if (!payloads.length) return { ok: false, error: 'Could not read any of the selected files.' };
    return importPayloads({ files: payloads, irAssets });
  }

  function info() {
    const dirNow = currentDir();
    const defDir = currentDefaultDir();
    return { ok: true, dir: dirNow, defaultDir: defDir, isCustom: path.resolve(dirNow) !== path.resolve(defDir) };
  }

  async function handle(op, arg = {}) {
    if (op === 'format') {
      try { return { ok: true, ...getFormat() }; }
      catch (err) { return { ok: false, error: 'Could not load the preset format definition: ' + err.message }; }
    }
    if (op === 'list') return list(arg);
    if (op === 'browse') return browse();
    if (op === 'get') return get(arg);
    if (op === 'search') return search(arg);
    if (op === 'save') return save(arg);
    if (op === 'update-meta') return updateMeta(arg);
    if (op === 'folder-create') return folderCreate(arg);
    if (op === 'folder-rename') return folderRename(arg);
    if (op === 'folder-delete') return folderDelete(arg);
    if (op === 'duplicate') return duplicate(arg);
    if (op === 'delete') return remove(arg);
    if (op === 'import-payloads') return importPayloads(arg);
    if (op === 'import-backup') return importBackup(arg);
    if (op === 'extract-backup-preset') return extractBackupPreset(arg);
    if (op === 'extract-backup-all') return extractBackupAll(arg);
    if (op === 'info') return info();
    if (op === 'backup-create') return backupCreate(arg);
    if (op === 'backup-save') return backupSave(arg);
    if (op === 'backup-list') return backupList();
    if (op === 'backup-get') return backupGet(arg);
    if (op === 'backup-interrupted') return backupInterrupted();
    if (op === 'backup-clear-interrupted') return backupClearInterrupted(arg);
    if (op === 'restore-journal-get') return restoreJournalGet(arg);
    if (op === 'restore-journal-write') return restoreJournalWrite(arg);
    if (op === 'restore-journal-clear') return restoreJournalClear(arg);
    if (op === 'restore-journal-verify') return restoreJournalVerify(arg);
    if (op === 'ir-find-local') return irFindLocal(arg);
    if (op === 'ir-read-verified') return irReadVerified(arg);
    return { ok: false, error: 'Unknown preset library operation.' };
  }

  return {
    handle,
    list,
    browse,
    get,
    search,
    save,
    updateMeta,
    folderCreate,
    folderRename,
    folderDelete,
    duplicate,
    remove,
    importPayloads,
    importBackup,
    extractBackupPreset,
    extractBackupAll,
    exportPresetToPath,
    exportBackupToPath,
    exportRestoreReportToPath,
    importFromDiskPaths,
    info,
    backupCreate,
    backupSave,
    backupList,
    backupGet,
    backupInterrupted,
    backupClearInterrupted,
    restoreJournalGet,
    restoreJournalWrite,
    restoreJournalClear,
    restoreJournalVerify,
    irFindLocal,
    irReadVerified,
    getFormat,
    currentDir,
  };
}

module.exports = {
  createPresetLibrary,
  defaultLibraryDir,
  checkSafeDir,
  slugifyName,
  isValidLibraryId,
  isValidBackupId,
  isValidRunToken,
  isValidRestoreJournalShape,
  formatBackupId,
  isAllowedLibraryFilename,
  isValidRiffWave,
  validateIrWavBuffer,
  checkNoCaptureOrPrivacyViolation,
  stripRawFromPreset,
  summarizePreset,
  writeAtomicFile,
  buildLockCommandSpec,
  isLockReadyOutput,
  spawnFlockHolder,
  withIndexLock,
  resolveIndexLockPath,
  canonicalizeWinLibraryKey,
  classifyWindowsReparseTag,
  isAllowedWindowsReparseTag,
  WIN_LOCK_SCRIPT,
  WIN_REPARSE_TAGS,
  LIBRARY_FOLDER_NAME,
  INDEX_SCHEMA_VERSION,
  MANIFEST_SCHEMA_VERSION,
  RESTORE_JOURNAL_SCHEMA_VERSION,
  ID_RE,
  BACKUP_ID_RE,
  RUN_TOKEN_RE,
  BACKUP_FILENAME,
  MANIFEST_FILENAME,
  INTERRUPTED_FILENAME,
  RESTORE_JOURNAL_FILENAME,
  FORBIDDEN_CAPTURE_EXT,
  CAPTURE_REJECT_MESSAGE,
  MAX_PRESET_BYTES,
  MAX_BACKUP_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_INDEX_BYTES,
  MAX_WAV_BYTES,
  MAX_IMPORT_TOTAL_WAV_BYTES,
};
