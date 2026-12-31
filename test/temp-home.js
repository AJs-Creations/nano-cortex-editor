'use strict';

// Gives this process an empty temporary home folder, removed when it ends. The library code falls back to
// ~/Documents/Nano Cortex Library when it gets no folder, so a test with a mistake would write to the user's real one.
// Require it before anything else in every test that uses src/preset-library.js.

const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-test-home-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
for (const key of Object.keys(process.env)) if (key.startsWith('XDG_')) delete process.env[key];
process.env.HOME = home;
process.env.USERPROFILE = home;   // Windows
process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');   // Windows lock files stay isolated too
if (os.homedir() !== home) throw new Error('The tests could not get a temporary home folder: ' + os.homedir());

module.exports = home;
