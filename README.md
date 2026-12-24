# Nano Cortex Editor

**Two editions, same editor.** Pick the one for your computer:

| Your computer | Edition | What it is | Get it |
|---|---|---|---|
| **Mac** (macOS 14 or later) | [Nano Cortex Editor for Mac](https://github.com/AJs-Creations/nano-cortex-editor-mac) | Native SwiftUI app: smaller and faster, remembers and reconnects to the pedal, menu bar extra | [Download](https://github.com/AJs-Creations/nano-cortex-editor-mac/releases/latest) |
| **Windows**, **Linux**, or macOS 12–13 | **You are here:** [Nano Cortex Editor](https://github.com/AJs-Creations/nano-cortex-editor) | Cross-platform (Electron) app, the same features and look on macOS, Windows and Linux | [Download](https://github.com/AJs-Creations/nano-cortex-editor/releases/latest) |

An unofficial desktop editor for the Neural DSP Nano Cortex, for macOS, Windows and Linux. It connects to the pedal over
Bluetooth and gives you a full-size editor: browse and manage your 64 presets, edit every block in the signal chain,
load captures and IRs from the pedal's library, set up footswitches and the expression pedal, and tune or practise
with the built-in tuner and metronome. Back up the whole pedal, and keep any number of presets in a library on your
computer. Another tab opens the Cortex Cloud website, where you sign in with your own
account and send captures straight to the pedal. Free and open source (MIT). No pedal handy? Demo mode runs the
whole editor on sample data.

![The editor in demo mode: the Editor and Cortex Cloud tabs at the top, the preset list on the left, the signal chain across the top and the capture's amp knobs and slots below](docs/images/hero.png)

**[⬇ Download](https://github.com/AJs-Creations/nano-cortex-editor/releases/latest)** ·
**[📖 Manual](docs/MANUAL.md)**

> **Unofficial.** Neural DSP and Nano Cortex are trademarks of Neural DSP Technologies Oy; this project is not
> affiliated with or endorsed by Neural DSP.

## Features

- **Preset browser**: all 64 presets with a filter, keyboard navigation and right-click menus. Switching with
  unsaved edits asks first.
- **Signal chain editing of every block**: gate, Pre FX 1–2, capture (amp knobs and capture volume), Cab / IR
  (level, high and low pass, microphone and position) and Post FX 1–3. Pick effects from a searchable list, bypass
  with one key, and every change is live on the pedal.
- **Knobs that behave**: drag or scroll, hold Shift for fine control, double-click to reset, click the value to type
  an exact one.
- **Captures and IRs from the pedal's library** (factory and your own) into any slot, with icons for the capture kind
  (amp head, combo, pedal, preamp, rack, cab…) and instrument; **Info…** shows author, tags and description, and a
  usage scan shows which presets use each slot.
- **Save, Save as…, Rename, Delete and Discard**: edits are live; **Save** (⌘S, or Ctrl+S on Windows and Linux) commits them.
- **Backup and restore** (new in 1.4.0): save all 64 presets to your computer with Outputs 1L/2R muted, and restore all
  or selected ones after a preview, with every preset read back to check it. See
  [the manual](docs/MANUAL.md#18-preset-files-library-backup-and-restore).
- **Local Library** (new in 1.4.0): any number of presets on your computer, browsable without a pedal, with folders,
  tags, notes and search. The folder is shared with the Mac edition.
- **Preset export and import** (new in 1.4.0): one preset as a JSON file in an [open format](format/FORMAT.md); an import
  arrives as unsaved live edits. Files refer to captures and cabs; capture audio is never saved.
- **Footswitch assignment** for the four 4-Preset-mode slots IA, IB, IIA and IIB.
- **Expression pedal assignments** per preset: sweeps with heel and toe values and invert; block switches with
  heel-toe, switch or stop modes, delay, latch and invert.
- **Preset tempo** with − / +, scrubbing, typing and **Tap**.
- **Tuner** with reference pitch and output mute.
- **Metronome** with **Simple** and **Advanced** modes: time signatures, accents, subdivisions and swing, count-in,
  tempo trainer, gap trainer and **Levels**; it can follow the preset's tempo.
- **Settings** (⌘, or Ctrl+,): accent colour, metronome defaults and click sounds, reconnect at launch, a
  **Device** page with the pedal's details, LED brightness and USB playback volume, and **About**.
- **Cortex Cloud tab**: the Cortex Cloud website with your own login; on a capture's page, **Send to Nano Cortex**
  puts it in the pedal's library over Bluetooth.
- **AI assistants** (off by default, 37 tools over MCP): Claude, Codex, the ChatGPT desktop app, Cursor and other
  assistants on this computer can read the pedal and build tones as live edits ("a Tim Henson style clean from
  what's on my pedal") and work with your preset library. Saving and anything stored on the pedal still needs your
  click in the editor. Setup in Settings → General → AI assistants; see [the manual](docs/MANUAL.md#17-ai-assistants).
  **Updating from 1.3.x with the `.mcpb` bundle? Install the 1.4.0 one**; the old one no longer connects.
- **A log file for bug reports** (Help → Show Log File), and for developers an Activity log and session recording of
  the Bluetooth traffic (Settings → Developer tools).
- **Keyboard shortcuts** for everything common (press `?` in the app).
- **Demo mode**: try every feature without a pedal.

## Download

Get the latest build from [GitHub Releases](https://github.com/AJs-Creations/nano-cortex-editor/releases/latest):

| System | File |
|---|---|
| macOS, Apple Silicon (M1 and later) | `nano-cortex-editor-<version>-mac-arm64.dmg` (or `.zip`) |
| macOS, Intel | `nano-cortex-editor-<version>-mac-x64.dmg` (or `.zip`) |
| Windows 10/11, 64-bit | `nano-cortex-editor-<version>-win-x64.exe` (installer) or `…-win-x64-portable.exe` (runs without installing) |
| Linux, x86-64 | `nano-cortex-editor-<version>-linux-x86_64.AppImage` (any distro) or `nano-cortex-editor_<version>_amd64.deb` (Debian, Ubuntu, Mint…) |
| Linux, ARM 64-bit (Raspberry Pi 4/5 with a 64-bit OS) | `nano-cortex-editor-<version>-linux-arm64.AppImage` or `nano-cortex-editor_<version>_arm64.deb` |

- **macOS**: open the `.dmg` (or unzip the `.zip`), drag **Nano Cortex Editor** to Applications and open it. macOS
  asks once to confirm that you want to open an app downloaded from the internet; click **Open**. The app is signed
  with a Developer ID and notarised by Apple, so no other steps are needed.
- **Windows**: the Windows build is not code-signed, so SmartScreen warns you the first time. Run the installer or the
  portable `.exe`; when SmartScreen says "Windows protected your PC", click **More info → Run anyway**.
- **Linux, AppImage**: make it executable and run it: `chmod +x nano-cortex-editor-*.AppImage`, then
  `./nano-cortex-editor-*.AppImage` (or double-click it). Some distros need FUSE 2 first (`sudo apt install libfuse2t64` on
  Ubuntu 24.04 and later, `libfuse2` on older Debian and Ubuntu).
- **Linux, deb**: `sudo apt install ./nano-cortex-editor_<version>_amd64.deb` (or `_arm64.deb`); the app then
  appears in your applications menu as **Nano Cortex Editor**.

## Requirements

- A Nano Cortex. Tested with firmware **2.3.0**.
- Bluetooth Low Energy (Bluetooth 4.0 or later) on your computer.
- macOS 12 Monterey or later, Windows 10/11 (64-bit), or a 64-bit Linux desktop (x86-64 or ARM64) with BlueZ, the
  standard Linux Bluetooth stack, and the `bluetooth` service running. The Windows and Linux builds have not been
  tested with a pedal yet; please [report](https://github.com/AJs-Creations/nano-cortex-editor/issues) how it goes.
- **The pedal accepts one Bluetooth connection at a time.** Quit the Cortex Cloud app on your phone (or turn off the
  phone's Bluetooth) before you connect.
- **Back up your presets** in the official app before you save anything from here. Saves are permanent.

## Also available: native macOS edition

[Nano Cortex Editor for Mac](https://github.com/AJs-Creations/nano-cortex-editor-mac) is a native SwiftUI version
with the same features and look, plus a menu bar extra. Pick the native edition if you are on macOS 14 or later and
want a smaller, Mac-only app; pick this one for Windows, Linux, macOS 12–13, or to use the same app on both systems.

## Manual

The [user manual](docs/MANUAL.md) walks through installation, connecting, every part of the window, each feature,
the keyboard shortcuts and troubleshooting.

## Build from source

You need [Node.js](https://nodejs.org/) 22 or later.

```bash
npm install
npm start            # run the app from source
npm run test:ux      # automated UX test on demo data (screenshots in test-output/)
npm run dist         # macOS .dmg/.zip for Apple Silicon and Intel, ad-hoc signed (run on a Mac)
npm run dist:linux   # Linux AppImage and .deb for x64 and arm64 (run on Linux)
```

Developer and protocol documentation lives in [docs/](docs/README.md); see [CONTRIBUTING.md](CONTRIBUTING.md) to
help out and [CHANGELOG.md](CHANGELOG.md) for what changed.

## Credits

The Bluetooth protocol layer comes from the community
[Nano Cortex Editor by DrD85](https://github.com/DrD85/nano-cortex-editor) (MIT), which builds on
[nano-cortex-web-editor by choldy](https://github.com/choldy/nano-cortex-web-editor) (MIT). DrD85's original
interface is still in the app under **View → Classic Editor** (with Developer tools on). Thanks to both projects. Full notices:
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Trademarks

Neural DSP and Nano Cortex are trademarks of Neural DSP Technologies Oy; this project is not affiliated with or
endorsed by Neural DSP. Quad Cortex, Neural Capture and Cortex Cloud are Neural DSP trademarks too, named here only to
describe compatibility. This is an independent tool; use it at your own risk.

## License

[MIT](LICENSE) © 2026 AJs Creations.

If this editor saves you time, you can [buy me a coffee](https://buymeacoffee.com/ajscreations).
