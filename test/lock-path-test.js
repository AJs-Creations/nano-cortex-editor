// Unit + Windows integration tests for issue #75:
//   - resolveIndexLockPath keeps <libraryDir>/.index.lock on macOS/Linux and moves Windows locks to %LOCALAPPDATA%
//   - canonicalizeWinLibraryKey normalizes case, slash direction, trailing slashes, and existing ancestors
//   - classifyWindowsReparseTag / isAllowedWindowsReparseTag allow OneDrive cloud tags and fail closed otherwise
//   - spawnFlockHolder handles ERR:symlink, ERR:reparse, ERR:io, ERR:nonregular, and ERR:timeout cleanly
//   - createPresetLibrary info() respects getDocumentsDir / documentsDir for OneDrive KFM Documents redirection
//   - Real win32 integration test (runs on windows-latest): lock isolation, contention timeout, junction/symlink rejection,
//     fast-fail on non-sharing errors, and Add-Type P/Invoke compilation + reparse-tag query verification.
'use strict';

require('./temp-home');   // first: isolate HOME, USERPROFILE, and LOCALAPPDATA
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createPresetLibrary,
  resolveIndexLockPath,
  canonicalizeWinLibraryKey,
  classifyWindowsReparseTag,
  isAllowedWindowsReparseTag,
  spawnFlockHolder,
  withIndexLock,
  WIN_LOCK_SCRIPT,
  WIN_REPARSE_TAGS,
} = require('../src/preset-library');

const FORMAT_DIR = path.join(__dirname, '..', 'format');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error('FAIL:', name, detail !== undefined ? '— ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '');
  }
}

function makeFakeChild({ stderr = '', stdout = '', code = 0, delayMs = 5 } = {}) {
  return (_cmd, _args, _opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() { child.emit('close', 0); } };
    child.kill = () => { child.emit('close', code); };
    setTimeout(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
      if (!stdout) child.emit('close', code);
    }, delayMs);
    return child;
  };
}

function throwsWith(fn, re) {
  try { fn(); return false; } catch (err) { return re.test(String(err && err.message || err)); }
}

async function main() {
  // 1. POSIX (darwin / linux) lock path is strictly <libraryDir>/.index.lock even when lockDir/LOCALAPPDATA are set
  {
    const posixDir = '/Users/alice/Documents/Nano Cortex Library';
    const env = { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' };
    const darwinLock = resolveIndexLockPath(posixDir, { platform: 'darwin', env, lockDir: '/tmp/ignored' });
    const linuxLock = resolveIndexLockPath(posixDir, { platform: 'linux', env, lockDir: '/tmp/ignored' });
    const expected = path.join(posixDir, '.index.lock');
    check('resolveIndexLockPath keeps <libraryDir>/.index.lock on darwin and linux',
      darwinLock === expected && linuxLock === expected,
      { darwinLock, linuxLock, expected });
  }

  // 2. Windows lock path placement, precedence, and normalization
  {
    const libA = 'C:\\Users\\Alice\\OneDrive\\Documents\\Nano Cortex Library';
    const libB = 'c:/users/alice/onedrive/documents/nano cortex library/';
    const libC = 'C:\\USERS\\ALICE\\OneDrive\\Documents\\\\Nano Cortex Library\\';
    const libOther = 'C:\\Users\\Alice\\Documents\\Other Library';
    const localAppData = 'C:\\Users\\Alice\\AppData\\Local';
    const noRealpath = () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };

    const keyA = canonicalizeWinLibraryKey(libA, { realpathFn: noRealpath });
    const keyB = canonicalizeWinLibraryKey(libB, { realpathFn: noRealpath });
    const keyC = canonicalizeWinLibraryKey(libC, { realpathFn: noRealpath });
    const expectedHash = crypto.createHash('sha256').update(keyA, 'utf8').digest('hex');

    const lockFromEnv = resolveIndexLockPath(libA, {
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      realpathFn: noRealpath,
    });
    const lockFromB = resolveIndexLockPath(libB, {
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      realpathFn: noRealpath,
    });
    const lockFromC = resolveIndexLockPath(libC, {
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      realpathFn: noRealpath,
    });
    const lockOther = resolveIndexLockPath(libOther, {
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      realpathFn: noRealpath,
    });
    const lockFromOverride = resolveIndexLockPath(libA, {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Ignored\\Local' },
      lockDir: 'D:\\TestLockBase',
      realpathFn: noRealpath,
    });
    const lockFromFallback = resolveIndexLockPath(libA, {
      platform: 'win32',
      env: {},
      home: 'C:\\Users\\Bob',
      realpathFn: noRealpath,
    });
    const lockFromCustomFallback = resolveIndexLockPath(libA, {
      platform: 'win32',
      env: { LOCALAPPDATA: '   ' },
      fallbackLockBase: 'E:\\FallbackLocal',
      realpathFn: noRealpath,
    });

    const expectedWinLock = path.win32.join(localAppData, 'Nano Cortex Editor', 'locks', expectedHash + '.lock');
    check('win32 canonicalKey normalizes case, slash direction, repeated slashes, and trailing slash',
      keyA === 'c:/users/alice/onedrive/documents/nano cortex library'
      && keyA === keyB
      && keyA === keyC,
      { keyA, keyB, keyC });

    check('win32 resolveIndexLockPath places lock under LOCALAPPDATA outside libraryDir with deterministic sha256',
      lockFromEnv === expectedWinLock
      && lockFromB === expectedWinLock
      && lockFromC === expectedWinLock
      && lockOther !== expectedWinLock
      && !lockFromEnv.toLowerCase().startsWith(libA.toLowerCase()),
      { lockFromEnv, lockFromB, lockFromC, lockOther, expectedWinLock });

    check('win32 resolveIndexLockPath respects lockDir override, fallbackLockBase, and home\\AppData\\Local fallback',
      lockFromOverride === path.win32.join('D:\\TestLockBase', 'Nano Cortex Editor', 'locks', expectedHash + '.lock')
      && lockFromCustomFallback === path.win32.join('E:\\FallbackLocal', 'Nano Cortex Editor', 'locks', expectedHash + '.lock')
      && lockFromFallback === path.win32.join('C:\\Users\\Bob\\AppData\\Local', 'Nano Cortex Editor', 'locks', expectedHash + '.lock'),
      { lockFromOverride, lockFromCustomFallback, lockFromFallback });

    // Existing ancestor realpath resolution (e.g. 8.3 short name or mapped drive root)
    const mappedRealpath = (p) => {
      if (p.toLowerCase() === 'c:\\users\\alice~1\\onedrive') return 'C:\\Users\\Alice\\OneDrive';
      const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    };
    const keyShort = canonicalizeWinLibraryKey('C:\\Users\\ALICE~1\\OneDrive\\Documents\\Nano Cortex Library', { realpathFn: mappedRealpath });
    check('win32 canonicalizeWinLibraryKey resolves existing ancestor via realpathFn when leaf does not exist',
      keyShort === keyA,
      { keyShort, keyA });
  }

  // 3. Windows reparse-tag classification (allow OneDrive cloud tags, reject symlink/junction/unknown)
  {
    const cloudTags = [0x9000001A, 0x9000101A, 0x9000201A, 0x9000601A, 0x9000F01A, 0x80000021];
    const cloudOk = cloudTags.every((t) => classifyWindowsReparseTag(t) === 'cloud' && isAllowedWindowsReparseTag(t));
    const symlinkReject = classifyWindowsReparseTag(0xA000000C) === 'symlink' && !isAllowedWindowsReparseTag(0xA000000C);
    const junctionReject = classifyWindowsReparseTag(0xA0000003) === 'junction' && !isAllowedWindowsReparseTag(0xA0000003);
    const unknownValues = [0x8000000A, 0xA000001D, 0x9000001B, 0x00000000, 0xDEADBEEF, -1, 0x100000000, NaN, '0x9000001A', null];
    const unknownReject = unknownValues.every((t) => classifyWindowsReparseTag(t) === 'unknown' && !isAllowedWindowsReparseTag(t));

    check('classifyWindowsReparseTag allows IO_REPARSE_TAG_CLOUD* and legacy ONEDRIVE tags', cloudOk, cloudTags);
    check('classifyWindowsReparseTag rejects symlink (0xA000000C) and mount point/junction (0xA0000003)',
      symlinkReject && junctionReject);
    check('classifyWindowsReparseTag fails closed on unknown or malformed reparse tags', unknownReject);
  }

  // 4. WIN_LOCK_SCRIPT embeds shared reparse constants and retries only on sharing/lock violations
  {
    const hexU32 = (n) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0') + 'u';
    check('WIN_LOCK_SCRIPT uses shared reparse tag constants, P/Invoke on rare path, and HResult-scoped retries',
      WIN_LOCK_SCRIPT.includes(hexU32(WIN_REPARSE_TAGS.SYMLINK))
      && WIN_LOCK_SCRIPT.includes(hexU32(WIN_REPARSE_TAGS.MOUNT_POINT))
      && WIN_LOCK_SCRIPT.includes(hexU32(WIN_REPARSE_TAGS.CLOUD))
      && WIN_LOCK_SCRIPT.includes(hexU32(WIN_REPARSE_TAGS.CLOUD_INV_MASK))
      && WIN_LOCK_SCRIPT.includes(hexU32(WIN_REPARSE_TAGS.ONEDRIVE))
      && WIN_LOCK_SCRIPT.includes('GetFileInformationByHandleEx')
      && WIN_LOCK_SCRIPT.includes('0x02200000u')
      && WIN_LOCK_SCRIPT.includes('0x400u')
      && WIN_LOCK_SCRIPT.includes('0x80070020')
      && WIN_LOCK_SCRIPT.includes('0x80070021')
      && WIN_LOCK_SCRIPT.includes('ERR:reparse:')
      && WIN_LOCK_SCRIPT.includes('ERR:io:')
      && WIN_LOCK_SCRIPT.includes('LinkType'));
  }

  // 5. spawnFlockHolder error mapping for POSIX .index.lock and Windows hash lock names
  {
    const winLock = 'C:\\Users\\Alice\\AppData\\Local\\Nano Cortex Editor\\locks\\abcd.lock';
    const rSym = await spawnFlockHolder(winLock, 200, {
      platform: 'win32',
      spawnFn: makeFakeChild({ stderr: 'ERR:symlink\r\n', code: 2 }),
    });
    const rReparse = await spawnFlockHolder(winLock, 200, {
      platform: 'win32',
      spawnFn: makeFakeChild({ stderr: 'ERR:reparse:0x8000000A\r\n', code: 2 }),
    });
    const rIo = await spawnFlockHolder(winLock, 200, {
      platform: 'win32',
      spawnFn: makeFakeChild({ stderr: 'ERR:io:Access to the path is denied.\r\n', code: 5 }),
    });
    const rTimeout = await spawnFlockHolder(winLock, 200, {
      platform: 'win32',
      spawnFn: makeFakeChild({ stderr: 'ERR:timeout\r\n', code: 4 }),
    });
    const rPosixSym = await spawnFlockHolder('/tmp/lib/.index.lock', 200, {
      platform: 'darwin',
      spawnFn: makeFakeChild({ stderr: 'ERR:symlink\n', code: 2 }),
    });
    check('spawnFlockHolder maps ERR:symlink, ERR:reparse, ERR:io, and ERR:timeout clearly',
      !rSym.ok && /abcd\.lock.*cannot be a symbolic link/i.test(rSym.error)
      && !rReparse.ok && /unsupported reparse point \(0x8000000A\)/i.test(rReparse.error)
      && !rIo.ok && /Access to the path is denied/i.test(rIo.error)
      && !rTimeout.ok && /Timed out waiting for shared library lock \(abcd\.lock\)/i.test(rTimeout.error)
      && !rPosixSym.ok && rPosixSym.error === 'Library lock file .index.lock cannot be a symbolic link.',
      { rSym, rReparse, rIo, rTimeout, rPosixSym });
  }

  // 6. createPresetLibrary option validation + info() respects getDocumentsDir / documentsDir (OneDrive KFM)
  {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-lock-info-'));
    try {
      const kfmDocs = path.join(tmp, 'OneDrive', 'Documents');
      const kfmDefault = path.join(kfmDocs, 'Nano Cortex Library');
      const customDir = path.join(tmp, 'Custom Library');
      let current = kfmDefault;

      const libKfm = createPresetLibrary({
        getDir: () => current,
        getDocumentsDir: () => kfmDocs,
        useDefaultDir: true,
        formatDir: FORMAT_DIR,
      });
      const infoDefault = libKfm.info();
      current = customDir;
      const infoCustom = libKfm.info();

      const libStaticDocs = createPresetLibrary({
        dir: kfmDefault,
        documentsDir: kfmDocs,
        lockDir: path.join(tmp, 'locks'),
        formatDir: FORMAT_DIR,
      });
      const infoStatic = libStaticDocs.info();

      check('createPresetLibrary info() uses getDocumentsDir / documentsDir for defaultDir and isCustom',
        infoDefault.ok && infoDefault.defaultDir === kfmDefault && infoDefault.isCustom === false
        && infoCustom.ok && infoCustom.defaultDir === kfmDefault && infoCustom.isCustom === true
        && infoStatic.ok && infoStatic.defaultDir === kfmDefault && infoStatic.isCustom === false,
        { infoDefault, infoCustom, infoStatic });

      check('createPresetLibrary validates new lockDir / documentsDir / getDocumentsDir options',
        throwsWith(() => createPresetLibrary({ dir: customDir, documentsDir: '' }), /documentsDir must be/i)
        && throwsWith(() => createPresetLibrary({ dir: customDir, getDocumentsDir: 'nope' }), /getDocumentsDir must be/i)
        && throwsWith(() => createPresetLibrary({ dir: customDir, documentsDir: kfmDocs, getDocumentsDir: () => kfmDocs }), /either documentsDir or getDocumentsDir/i)
        && throwsWith(() => createPresetLibrary({ dir: customDir, lockDir: '   ' }), /lockDir must be/i));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 7. Real win32 integration test (runs on windows-latest; skipped on macOS/Linux)
  if (process.platform === 'win32') {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-win-lock-'));
    try {
      const rootDir = path.join(tmp, 'OneDrive', 'Documents', 'Nano Cortex Library');
      const lockBase = path.join(tmp, 'LocalAppData');
      fs.mkdirSync(rootDir, { recursive: true });
      const expectedLockPath = resolveIndexLockPath(rootDir, { lockDir: lockBase });

      // 7a. Acquire/release lock under lockBase, leaving NO .index.lock inside rootDir
      let ranInside = false;
      const acq = await withIndexLock(rootDir, { lockDir: lockBase, lockTimeoutMs: 5000 }, async () => {
        ranInside = true;
        return { ok: true };
      });
      check('win32 live: withIndexLock acquires/releases lock in lockDir without creating rootDir/.index.lock',
        acq.ok && ranInside
        && fs.existsSync(expectedLockPath)
        && !fs.existsSync(path.join(rootDir, '.index.lock')),
        { acq, ranInside, expectedLockPath });

      // 7b. Concurrent lock contention times out cleanly with ERR:timeout message
      const holdFirst = await spawnFlockHolder(expectedLockPath, 5000);
      let contended = null;
      try {
        contended = await withIndexLock(rootDir, { lockDir: lockBase, lockTimeoutMs: 400 }, async () => ({ ok: true }));
      } finally {
        if (holdFirst && holdFirst.child) {
          const closed = new Promise((r) => holdFirst.child.once('close', r));
          try { holdFirst.child.stdin.end(); } catch { /* ignore */ }
          await closed;
        }
      }
      check('win32 live: concurrent second lock contends and times out cleanly',
        holdFirst.ok && contended && !contended.ok && /Timed out waiting for shared library lock/i.test(contended.error || ''),
        { holdFirstOk: holdFirst.ok, contended });

      // 7c. Real NTFS junction at lock path is rejected with ERR:symlink (no admin required)
      const junctionRoot = path.join(tmp, 'JunctionLib');
      const junctionBase = path.join(tmp, 'JunctionLockBase');
      const junctionTarget = path.join(tmp, 'JunctionTarget');
      fs.mkdirSync(junctionRoot, { recursive: true });
      fs.mkdirSync(junctionTarget, { recursive: true });
      const junctionLockPath = resolveIndexLockPath(junctionRoot, { lockDir: junctionBase });
      fs.mkdirSync(path.dirname(junctionLockPath), { recursive: true });
      fs.symlinkSync(junctionTarget, junctionLockPath, 'junction');
      const junctionRes = await spawnFlockHolder(junctionLockPath, 2000);
      check('win32 live: real NTFS junction at lock path is rejected as symlink',
        !junctionRes.ok && /cannot be a symbolic link/i.test(junctionRes.error || ''),
        junctionRes);

      // 7d. Verify embedded C# Add-Type reparse-tag query compiles and classifies a real junction as 0xA0000003 ("symlink")
      const classMatch = /Add-Type -TypeDefinition @"\n([\s\S]*?)\n"@/.exec(WIN_LOCK_SCRIPT);
      const directProbeScript = [
        'Add-Type -TypeDefinition @"',
        classMatch ? classMatch[1] : '',
        '"@',
        '$t = [NanoLockReparse]::GetTag($env:NANO_PROBE_PATH)',
        '$k = [NanoLockReparse]::Classify([uint32]$t)',
        '$c = [NanoLockReparse]::Classify([Convert]::ToUInt32("9000101A", 16))',
        '$o = [NanoLockReparse]::Classify([Convert]::ToUInt32("80000021", 16))',
        '$u = [NanoLockReparse]::Classify([Convert]::ToUInt32("DEADBEEF", 16))',
        'Write-Output ("TAG=0x{0:X8};KIND={1};CLOUD={2};OD={3};UNK={4}" -f [uint32]$t, $k, $c, $o, $u)',
      ].join('\n');
      const directProbe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', directProbeScript], {
        env: { ...process.env, NANO_PROBE_PATH: junctionLockPath },
        encoding: 'utf8',
        timeout: 15000,
      });
      check('win32 live: NanoLockReparse C# P/Invoke compiles and classifies junction/cloud/unknown accurately',
        Boolean(classMatch)
        && directProbe.status === 0
        && /TAG=0xA0000003;KIND=symlink;CLOUD=cloud;OD=cloud;UNK=reparse/.test(directProbe.stdout || ''),
        { status: directProbe.status, stdout: directProbe.stdout, stderr: directProbe.stderr });

      // 7e. Non-sharing error (plain directory at lock path) fails fast with ERR:nonregular (no timeout spin)
      const dirLockRoot = path.join(tmp, 'DirLockLib');
      const dirLockBase = path.join(tmp, 'DirLockBase');
      fs.mkdirSync(dirLockRoot, { recursive: true });
      const dirLockPath = resolveIndexLockPath(dirLockRoot, { lockDir: dirLockBase });
      fs.mkdirSync(dirLockPath, { recursive: true });
      const t0 = Date.now();
      const dirRes = await spawnFlockHolder(dirLockPath, 5000);
      const elapsed = Date.now() - t0;
      check('win32 live: directory at lock path fails immediately as nonregular without spinning',
        !dirRes.ok && /must be a regular file/i.test(dirRes.error || '') && elapsed < 4000,
        { dirRes, elapsed });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } else {
    console.log('SKIP: real win32 integration checks (platform=' + process.platform + ')');
  }

  console.log(`lock-path-test: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
