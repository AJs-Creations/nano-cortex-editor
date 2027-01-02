# Nano Cortex Editor: user manual

Nano Cortex Editor is an unofficial desktop editor for the Neural DSP Nano Cortex. This manual covers version 1.4 of
the Electron edition for macOS, Windows and Linux. Every screenshot was taken in demo mode, so what you see is sample data.

> Neural DSP and Nano Cortex are trademarks of Neural DSP Technologies Oy; this project is not affiliated with or
> endorsed by Neural DSP.

On Windows and Linux, read ⌘ as **Ctrl** and ⇧ as **Shift** throughout; the app itself shows Ctrl and Shift there.

## Contents

1. [Install and first launch](#1-install-and-first-launch)
2. [Connecting](#2-connecting)
3. [Tour of the window](#3-tour-of-the-window)
4. [Presets](#4-presets)
5. [Editing blocks](#5-editing-blocks)
6. [Footswitches](#6-footswitches)
7. [Expression pedal](#7-expression-pedal)
8. [Tempo](#8-tempo)
9. [Tuner](#9-tuner)
10. [Metronome](#10-metronome)
11. [Cortex Cloud tab](#11-cortex-cloud-tab)
12. [Settings](#12-settings)
13. [Session recording and the Activity log](#13-session-recording-and-the-activity-log)
14. [Keyboard shortcuts](#14-keyboard-shortcuts)
15. [Troubleshooting](#15-troubleshooting)
16. [FAQ](#16-faq)
17. [AI assistants](#17-ai-assistants)
18. [Preset files, Library, backup and restore](#18-preset-files-library-backup-and-restore)
19. [Trademark note](#19-trademark-note)

## 1. Install and first launch

Download the build for your system from the
[Releases page](https://github.com/AJs-Creations/nano-cortex-editor/releases/latest):

| System | File |
|---|---|
| macOS, Apple Silicon | `nano-cortex-editor-<version>-mac-arm64.dmg` or `.zip` |
| macOS, Intel | `nano-cortex-editor-<version>-mac-x64.dmg` or `.zip` |
| Windows 10/11, 64-bit | `nano-cortex-editor-<version>-win-x64.exe` (installer) or `…-portable.exe` (no install) |
| Linux, x86-64 | `nano-cortex-editor-<version>-linux-x86_64.AppImage` or `nano-cortex-editor_<version>_amd64.deb` |
| Linux, ARM 64-bit (e.g. Raspberry Pi 4/5, 64-bit OS) | `nano-cortex-editor-<version>-linux-arm64.AppImage` or `nano-cortex-editor_<version>_arm64.deb` |

Not sure which Mac you have? Apple menu → **About This Mac**: "Chip: Apple M…" means Apple Silicon, "Processor:
Intel…" means Intel.

**macOS**

The macOS app is signed by "Anup Sebastian" (Developer ID) and notarised by Apple.

1. Open the `.dmg` and drag **Nano Cortex Editor** into **Applications** (or unzip the `.zip` and move the app there).
2. Open it from Applications. macOS asks once whether you want to open an app downloaded from the internet; click
   **Open**.
3. The first time you connect, macOS asks whether Nano Cortex Editor may use Bluetooth. Click **Allow**.

**Windows** (not code-signed, so the first launch needs one extra step)

1. Run the installer (you can choose the install folder) or the portable `.exe`.
2. When SmartScreen says "Windows protected your PC", click **More info**, then **Run anyway**.

**Linux** (not yet tested with a pedal; please report how it goes)

- **AppImage** (any distro, nothing to install): make it executable, then run it:
  `chmod +x nano-cortex-editor-*.AppImage` and `./nano-cortex-editor-*.AppImage` (or double-click it in your file
  manager). If it complains about FUSE, install FUSE 2: `sudo apt install libfuse2t64` on Ubuntu 24.04 and later,
  `libfuse2` on older Debian/Ubuntu.
- **deb** (Debian, Ubuntu, Mint, Raspberry Pi OS…): `sudo apt install ./nano-cortex-editor_<version>_amd64.deb`
  (or `_arm64.deb`). **Nano Cortex Editor** then appears in your applications menu.
- Bluetooth goes through BlueZ, the standard Linux Bluetooth stack: your adapter has to be on and the `bluetooth`
  service running (see [Troubleshooting](#15-troubleshooting)).

**Updates.** The app checks GitHub for new versions and lets you install one, skip it or be reminded later; turn
this off in [Settings](#12-settings) → General → Advanced. The portable `.exe` and the deb only link to the download.
Version 1.0.0 doesn't check, so get the next version from the Releases page once.

**Before you save anything**, back up your presets with the official Cortex Cloud app. Edits from this editor are live
on the pedal, and saves are permanent.

## 2. Connecting

The editor opens on the connect screen.

![The connect screen: three steps (power on the pedal, make it visible, connect), the Connect and Explore with demo data buttons, and a Read the manual link](images/connect.png)

1. **Power on the pedal** and quit Cortex Cloud on your phone (or turn off the phone's Bluetooth). **The pedal accepts
   only one Bluetooth connection at a time**; while the phone holds it, the editor cannot see the pedal.
2. **Make it visible.** After a power-up, hold **EXIT** + **CAPTURE** for about a second, until the Gain ring lights
   up. After a plain disconnect from the editor it stays reachable without this.
3. **Click Connect.** The app looks only for devices that offer the Nano Cortex's Bluetooth service and connects to
   the pedal as soon as it shows up, with or without a name. If that takes more than a moment, a "Looking for your
   Nano Cortex" window repeats step 2 and keeps scanning. No USB cable is needed.

If the pedal still doesn't appear, click **Show all Bluetooth devices** in that window. It lists every device nearby,
updated while it scans: names that look like the pedal first, then devices without a name (on Windows the Nano Cortex
often has none), then everything else. Pick the pedal there. **Scan again** restarts the scan (each one runs about a
minute). The app remembers a device only after it has found the Nano Cortex's editor service on it, so picking the
wrong one does no harm: it says "That device isn't a Nano Cortex", marks it, and lets you choose again. A pedal found
through the full list is remembered with it, and the next Connect starts there.

If the pedal doesn't show up or Bluetooth is off, the message on the connect screen has a **Troubleshooting** link to
[section 15](#15-troubleshooting). **Read the manual** at the bottom opens this manual in your browser.

Once connected, the editor reads the current preset, the preset list, the slots and the library. The status bar shows
a green light and the pedal's name.

**Demo mode.** Click **Explore with demo data** to try everything without a pedal. The editor runs on sample presets
and a simulated pedal; nothing is sent anywhere. The status bar says "Demo data, nothing is sent". **Exit demo** in the
header returns to the connect screen.

**Reconnect at launch.** In [Settings](#12-settings) → Connection, turn on **Reconnect to the last pedal at launch**.
The app then connects to the pedal it used last as soon as it starts, without the list. **Forget pedal** clears the
remembered pedal.

**Sleep.** Before the computer sleeps the editor disconnects from the pedal, so the pedal is free (and visible to
Connect) afterwards. When the computer wakes, the editor reconnects to the pedal if it was connected before the sleep
(whether or not **Reconnect to the last pedal at launch** is on).

## 3. Tour of the window

![The whole window in demo mode](images/hero.png)

**Tabs.** The strip at the very top switches between the **Editor**, your **Library**
(⌘2, [section 18](#18-preset-files-library-backup-and-restore)) and the **Cortex Cloud** website (⌘1 / ⌘2 / ⌘3).
**Reload** reloads the editor page (you then reconnect).

**Header.**

![The header: logo, preset number and name, then Tuner, Mute, Metronome, Rename, Save as…, Refresh, Exit demo and Save](images/header.png)

From left to right: the current preset's number and name; **Tuner**; **Mute** (the pedal's guitar input, see
[Monitoring](#monitoring); red while muted); **Metronome**; **Rename**; **Save as…**; **Refresh** (re-reads everything
from the pedal); **Connect** / **Exit demo**; and **Save**. When you have unsaved
edits, an orange **Unsaved changes** label appears, **Save** lights up and an outlined **Discard** button appears:

![The header with unsaved edits: an orange Unsaved changes label, a Discard button and a highlighted Save button](images/header-dirty.png)

**Preset sidebar** (left): the filter box, the 64 presets (the current one highlighted) and, at the bottom, the
**Footswitches** strip.

![The preset sidebar with the filter box, the preset list and the Footswitches strip](images/sidebar.png)

**Signal chain** (top): **EXP** (expression pedal assignments, with a count badge), then **In**, Gate, Pre FX 1,
Pre FX 2, Capture, Cab / IR, Post FX 1, Post FX 2, Post FX 3 and **Out**. Each node shows its stage, the effect or
capture name and a detail line; the dot in the corner is its on/off light. Click a node to select it.

![The signal chain from EXP and In through the gate, effects, capture and cab to Post FX 3](images/chain.png)

**Inspector** (middle): the controls for the selected stage. Its title row also holds the preset **Tempo** and the
stage's **On** switch.

![The capture inspector: amp knobs, capture volume and the 25 capture slots on the pedal](images/inspector-capture.png)

**Status bar** (bottom): connection state, progress of longer actions (saving, scans, capture transfers), and the
**Settings**, **Shortcuts** and **♥ Support** buttons. **♥ Support** opens the project's Buy Me a Coffee page in your
browser; it's entirely optional. With [Developer tools](#developer-tools) on, the status bar also shows the last
message sent and the **Record** and **Activity** buttons.

![The status bar: demo-mode indicator and the Settings, Shortcuts and Support buttons](images/status-bar.png)

**Help menu**: **Manual** (this page), **GitHub Repository**, **Report an Issue**, **Show Log File** (see
[Troubleshooting](#15-troubleshooting)), **Check for Updates…** and **Support the Project…**. The links open in your default browser.

## 4. Presets

**Switching.** Click a preset in the sidebar, use ⌘↑ / ⌘↓, or arrow through the list when it has focus. Type in
**Filter presets** (⌘F) to narrow the list. Presets switch over Bluetooth; no MIDI or USB is involved.

**Unsaved changes.** Edits are live on the pedal as you make them, but they are only kept if you save. If you switch
presets with unsaved edits, the editor asks first:

![Save changes to JP2C Lead? with Cancel, Don't save and Save and switch](images/unsaved-prompt.png)

**Save and switch** saves, then switches; **Don't save** drops the edits; **Cancel** stays.

**Save** (⌘S) writes the current sound into the current preset. It only ever happens when you ask for it.

**Save as…** (⇧⌘S) writes the current sound, including unsaved edits, into another slot with a new name. The original
preset keeps what it had. Pick an empty slot (or one to overwrite), edit the name and click **Save to the chosen
slot**. The editor then switches to the new preset, unless something was changed meanwhile. When the
pedal doesn't confirm the save, the editor says so, stays on the current preset and reads the list again. If you then save
into the same preset under the same name, it can't always tell which of the two the pedal confirmed, and says so: use
another name or another preset.

![The Save as dialog: a name field and a grid of the 64 preset slots](images/save-as.png)

**Rename** (header button, or right-click a preset → **Rename…**) renames the preset on the pedal.

![The Rename dialog](images/rename.png)

**Right-click a preset** for its menu: **Load**, **Rename…**, **Save current sound over this preset…**,
**Assign to footswitch IA / IB / IIA / IIB** and **Delete…**. On the current preset it also offers **Discard edits**.

![The preset context menu: Load, Rename…, Save current sound over this preset…, four Assign to footswitch items and Delete…](images/preset-menu.png)

**Delete…** empties the slot on the pedal after you confirm. There is no undo; use **Save as…** first if you might
want it back.

![The delete confirmation for preset 3, Jubilee Crunch](images/delete.png)

**Discard** (header button, shown only with unsaved edits) throws the edits away and reloads the preset as saved on
the pedal, after you confirm.

![The Discard confirmation](images/discard.png)

**Reordering.** Drag a preset onto another row to move it there; the presets in between shift by one place (an
insert, not a swap). The row under the mouse shows a ⋮⋮ grip at its right end as a hint; you can drag by it or by
any other part of the row. Escape cancels a drag, and holding it near the top or bottom of the list scrolls the list.
It works with the filter on, too. With unsaved edits the editor asks first, as for a switch. After
the move it reads the preset list and the current preset back from the pedal, so what you see is the pedal's order. If
that read fails, the header shows **Preset ?** and Save, Save as, Rename and Discard stay off until a read succeeds
(**Refresh**, or pick a preset). Check your footswitch assignments after moving presets. Reordering is off while a
slot usage scan (**Usage…** in the Capture inspector) runs.

**Changes on the pedal itself** show up as you make them: turning a knob, switching an effect with a footswitch, or
moving the expression pedal updates the knobs and lights in the editor. Effect amounts the expression pedal controls
are read back from the pedal while it moves.

## 5. Editing blocks

Select a stage by clicking its node, pressing **1**–**8**, or **←** / **→**. Press **B** to bypass or turn on the
selected stage (or use the **On** switch in the inspector, or right-click the node). Every change goes to the pedal
straight away; **Save** keeps it.

**Knobs.**

![A knob: the label above, the arc and pointer, and the value below](images/knob.png)

- Drag up or down, or scroll over it. Hold **Shift** for fine control.
- With the knob focused, use the arrow keys.
- **Double-click** to reset it to its default.
- **Click the value** below it to type an exact number, then press Enter.

**Gate.** The adaptive noise gate at the input. One knob, **Reduction**, plus the On switch. A preset set up in the
official app can hold a gate amount outside the range this editor knows. The knob then shows the pedal's own value, such
as "raw 82", with a note, and the preset keeps its amount until you set a new one here.

![The gate inspector with the Reduction knob](images/inspector-gate.png)

**Pre FX and Post FX.** Two effect slots before the capture and three after it. Each slot holds one effect; the
inspector shows its parameters with controls suited to that effect (knobs, switches, menus and, for Graphic 9, a
nine-band slider bank). Graphic 9's vertical sliders adjust the 65 Hz through 16 kHz bands; its HPF, LPF and Output
controls sit in the same panel. The band sliders use 0.1 dB steps; double-click one to reset it to 0 dB, or click its
value above the slider to type an exact gain. For example, a delay's **Sync** locks **Delay Time** to the **Sync
Note**. An empty slot says so and offers to add an effect.

The editor marks cached effect values as potentially stale while bypassed. After loading a preset, active effects
show their live pedal values after a fresh readback; the editor ignores old cached values while that read is pending.
If no readback is cached for a bypassed effect, enable it once to load its values.

![The Post FX 2 inspector with a stereo digital delay: mix, feedback, filters, ping pong, sync, time and modulation](images/inspector-fx.png)

To change the effect, click the effect name in the inspector, press **M**, or right-click the node → **Change
effect…**. Type to search, then click an effect or press Enter. **None** empties the slot.

![The effect picker: a search box and the effects grouped by type, with the current one marked](images/effect-picker.png)

Right-clicking a node offers **Bypass** / **Enable**, **Change effect…** and **Clear slot**.

![The chain node menu: Bypass, Change effect… and Clear slot](images/node-menu.png)

**Capture.** The amp knobs (**Gain**, **Bass**, **Mid**, **Treble**, **Level**) and **Capture volume**, then the
**Captures on the pedal**: 25 slots. Click a slot to load it into the preset. **Level** is the Nano Cortex's
device-wide master output (its physical **LEVEL** knob): it applies across all presets and is not stored per preset.
Use **Capture volume** (−24.0 to +12.0 dB) for per-preset loudness; it is saved with the preset.

**Load from library…** lists every capture stored in the pedal's library, factory captures first, then yours. Each
row shows icons for the kind of capture (amp head, combo, pedal, preamp, rack, power amp, full rig, cab) and the
instrument (guitar or bass), and the author. Pick one, then choose which slot to put it in. Loading into a slot
replaces that slot's capture for every preset that uses it.

![The capture library picker: rows with capture name, kind and instrument icons, and author](images/library-picker.png)

**Usage…** scans all presets (it switches through them and back, so it is only offered without unsaved edits) and
then shows, on each slot, how many presets use it, or "free". The slot chooser shows the same counts.

Right-click a slot for **Load**, **Put a library capture in slot N…** and **Info…**:

![The capture slot menu: Put a library capture in slot 3… and Info…](images/slot-menu.png)

**Info…** asks the pedal for the capture's details: author, kind and instrument, tags and description. With
[Developer tools](#developer-tools) on it also shows the capture's hash (**Copy** puts the full hash on the clipboard).
Some captures carry only their Cortex Cloud ID as the description; for those, Info shows **Open in Cortex Cloud**
instead, which opens the capture's page in the Cortex Cloud tab.

![Capture info: Capture 1C, JP2C Ch3 by Neural DSP, combo and guitar icons, tags and description](images/capture-info.png)

When a preset plays a capture straight from the library rather than from a slot, the node and inspector say
"From the library: *name*".

**Cab / IR.** **Level**, **High pass** and **Low pass**, then the **Microphone** (mic and position, for factory cabs),
then the **Cabs and IRs on the pedal**: five slots. The microphone and position are stored in the cab slot, so
changing them affects every preset that uses that slot.

A tone knob shows **?** when the pedal hasn't reported its value: the cab is off, or the preset plays it straight from the
library. There is nothing to turn from then; click the **?** and type a value.

**From the library** lists the pedal's factory cabs and your IRs, with a search box. Click an item to choose a slot
for it. Its **▶** button auditions it: the pedal plays that IR without loading it into a slot (the row lights up and
the button turns into **■**, which stops it). While an IR is auditioned the microphone and position are locked.
Quitting the app stops the audition first.
Right-click an item for **Preview** and **Load into slot…**; your own IRs also have **Delete…**, which removes the IR
from the pedal after you confirm (there is no undo; the dialog says if one of the five slots holds that IR).


![The Cab / IR inspector: tone knobs, mic choices and positions 1–6, the five cab slots, and From the library with a search box, factory cabs and your IRs, each with a ▶ button](images/inspector-cab.png)

## 6. Footswitches

The **Footswitches** strip under the preset list shows which presets sit on the pedal's four footswitch slots in
4-Preset mode: **IA**, **IB**, **IIA** and **IIB**, each with the preset's number and name. The ones holding the
current preset are highlighted.

![The Footswitches strip: IA Princeton Clean, IB Jubilee Crunch, IIA Tremolo Surf, IIB VH4 Ambient Lead](images/footswitches.png)

- **Click** a cell to load that preset.
- **Right-click** a cell → **Assign current preset**, or **Assign…** to pick any preset from a list.
- Or right-click a preset in the list → **Assign to footswitch …**.

![The footswitch menu: Assign current preset and Assign…](images/footswitch-menu.png)

The pedal drops unsaved edits when an assignment changes, so with unsaved edits the editor asks first: **Save and
assign**, **Don't save** or **Cancel**. Assignments are stored right away; no Save is needed.

## 7. Expression pedal

Click **EXP** at the start of the chain (or press **E**) to open the preset's expression assignments in the inspector.
The badge on EXP shows how many there are. Assignments are per preset.

![The expression panel with a Gain sweep (heel 0 %, toe 100 %) and a Pre FX 1 on/off switch in heel-toe mode](images/expression.png)

**Add assignment** offers the targets: sweeps (Gain, Bass, Mid, Treble, Capture volume, Gate reduction and each
effect slot's amount) and switches (Gate, Capture, Cab / IR or an effect slot on/off).

- **Sweeps** follow the pedal from heel to toe. Set the **Heel** and **Toe** values with their knobs; **Invert**
  swaps the direction.
- **Switches** turn a block on or off. Choose the mode, **Heel-toe**, **Switch** or **Stop** (the same modes as the
  pedal's own expression settings), the **Delay** before it switches, **Latch** and **Invert**. The panel shows only
  the options that apply to the chosen mode.
- Use the arrow on a row's name to move it to another target, **Remove** to delete it, and **Clear all** to remove
  every assignment.

Each change is live on the pedal and marks the preset as edited: **Save** keeps it.

## 8. Tempo

Every inspector's title row shows the preset's **Tempo** in BPM.

![The tempo control: the TEMPO label, − 93 +, BPM, Tap and the Global | Preset switch](images/tempo.png)

- **−** / **+** change it by 1 (Shift: 10). You can also type a value and press Enter, use the arrow keys, or drag
  the **TEMPO** label sideways.
- **Tap** sets it from your taps.
- Changes play on the pedal straight away and are written to the preset shortly after you stop adjusting; the preset
  then counts as edited and **Save** keeps the tempo.
- When the tempo changes on the pedal itself, the editor shows it.

The range is 30–300 BPM. The metronome can follow this tempo ([section 10](#10-metronome)).

**On NanOS 2.3.0** the range is the pedal's, 40–240 BPM, and a typed decimal (120.5) is kept. Next to **Tap** is the
pedal's tempo mode: **Preset** (each preset keeps its own tempo) or **Global** (one tempo for all presets). While the
pedal follows an external MIDI clock the tempo is read-only and the row says "Following MIDI clock".

## 9. Tuner

Press **T** or click **Tuner** in the header.

![The tuner showing E, a needle at +13.7 cents, the 440 Hz reference, Mute and Close](images/tuner.png)

The tuner shows the note and how many cents sharp or flat you are; the needle centres when you are in tune. The pedal
only reports pitch while a string is sounding. Set **Reference A4** (400–480 Hz, default 440) with **−** / **+**, the
arrow keys, or by typing a number and pressing **Enter**; leaving the field empty reverts to the previous value, and
pressing **Esc** while editing the field reverts your edit without closing the tuner. Click **Mute** to silence the
pedal's output while you tune. **Esc** (outside the field) or **Close** ends the tuner. If the guitar input was muted
(header **Mute**) when you opened the tuner, it is muted again when the tuner closes.

## 10. Metronome

Press **N** or click **Metronome**. The click plays from your computer, not from the pedal. **Space** starts and stops
it, **Esc** closes the panel; the switch at the top right chooses **Simple** or **Advanced**.

**The pedal's metronome (NanOS 2.3.0).** Connected to a Nano on NanOS 2.3.0, the panel has two tabs and opens on
**Pedal**: the Nano's own click, heard through the pedal's outputs. Set the tempo (− / +, typing, **Tap tempo** or
**T**) and the **Global | Preset** tempo mode, switch the **Metronome** on and off (**Space**), and choose its
**Volume** (−60 to +9 dB), **Sound** (Blip or Digital), **Subdivision** (1/4, 1/8, 1/8T, 1/16) and **Time
signature**. The pedal keeps clicking when you close the panel or change preset. It doesn't report these settings back, so the tab shows what the editor last sent, and
every tempo change sends them along (the pedal would otherwise fall back to its defaults). Nothing is sent until you
change something. **Computer** is the
metronome described below. Only one of the two clicks at a time: starting one stops the other.

![The metronome's Pedal tab: the Pedal | Computer tabs, 93 BPM with − and +, Global | Preset, Metronome on, Volume −12 dB, Sound Blip, Subdivision 1/8, Time signature 4/4, Tap tempo and the note that the pedal doesn't report these settings](images/metronome-pedal.png)

**Simple.**

![The metronome in Simple mode: beat lights, 100 BPM with − and +, the tempo slider, Beats, Volume, Output, Tap tempo and Start](images/metronome-simple.png)

Set the tempo with **−** / **+** (Shift: ±10), by typing, with the slider or with **Tap tempo**. Choose the number of
**Beats** per bar, the **Volume** and the audio **Output**. The first time you open the output list, the system asks
for microphone permission; that is only how browsers reveal output names. Nothing is recorded.

**Advanced** adds everything for practice:

![The metronome in Advanced mode with the tempo trainer and gap trainer on](images/metronome-trainers.png)

- **Beats** (1–16) and **Note value** (4, 8 or 16), or a **Pattern** preset (4/4, 3/4, 6/8, 5/4, 7/8, 12/8).
- **Accents**: click a beat to cycle it through accent, normal, soft and mute.
- **Subdivision**: none, 2, 3 or 4 clicks per beat, with **Swing** for the off-beats.
- **Count-in**: off, one or two bars of plain clicks before the pattern starts.
- **Tempo trainer**: from the current tempo **to** a target, adding a number of BPM **every** so many bars. The
  status beside BPM shows the ramp.
- **Gap trainer**: **play** a number of bars, then **mute** some, and repeat; the lights keep running in the gaps so
  you can check your time.
- A bar counter and the time signature sit above the beat lights.

**Levels…** sets the loudness of accents, main ticks and subdivisions, each relative to the overall volume:

![The Levels popover with Accent, Main ticks and Subdivisions sliders](images/metronome-levels.png)

**Your own sounds** ([Settings](#12-settings) → Metronome → Sounds): the accent, the main beat and the subdivisions
can each play a built-in sound (**Click**, **Woodblock**, **Low Woodblock**, **Warm Click**, **Tick**, **Beep**,
**Cowbell**) or **Custom sample…**, a WAV, AIFF, MP3, M4A/AAC, FLAC or Ogg file up to 5 MB, played in mono,
peak-normalised to about 95 %, and cut to its first 2 seconds. All metronome audio runs through a soft-clipping
limiter so 100 % volume is loud without digital clipping, and subdivisions sit a gentle major third above the main
pitch. The app keeps its own copy of the file; **Reset** goes back to the built-in sound.

**Follow the preset tempo** ([Settings](#12-settings) → Metronome): when on and connected, the metronome plays the
current preset's tempo and follows preset changes, and changing the metronome's tempo writes it to the preset (Save
keeps it). The panel then says "♩ follows preset".

## 11. Cortex Cloud tab

The **Cortex Cloud** tab (⌘3) shows Neural DSP's own Cortex Cloud website inside the app.

- You **sign in on the site's own login page** with your own account. The editor never sees or stores your password;
  the site's session is kept in the app's own browser storage. **Sign out** in the toolbar clears it.
- **←**, **→**, **↻** and **Home** navigate the site. Links to other websites open in your default browser.
- Downloads from the site ask where to save.

**Sending a capture to the pedal.** Open a capture's page on the site (for example from Discover → Neural Captures).
**Send to Nano Cortex** in the toolbar lights up:

![Our toolbar on the Cortex Cloud tab: Editor and Cortex Cloud tabs, back, forward, reload, Home, IRs, the highlighted Send to Nano Cortex and Live Preview buttons, the IR: Off indicator and Sign out](images/cloud-toolbar.png)

Click it. The app fetches the capture with your Cortex Cloud login and switches to the Editor, which asks you to
confirm:

![Send Example Capture to the pedal? with the author, size, Cancel and Send](images/send-confirm.png)

**Send** streams the capture to the pedal over Bluetooth. It lands in the pedal's **library** under your captures; no
preset changes. The editor then offers to load it into a slot right away (**Choose a slot**) or **Later** (it is in
**Load from library…** whenever you want it). The pedal must be connected; the phone app must not be.

**Live Preview.** On a capture's page, **Live Preview** plays the capture on the pedal without storing it anywhere:
no slot or library item changes. **Stop Preview** ends it. **IR: On / Off** next to it switches the cab / IR of the
current preset, to hear the capture with or without it. A preview keeps running while you browse; anything that saves
or changes the preset (Save, switching presets, Discard, Rename, …) stops it first, and if the pedal doesn't confirm
the stop, that action doesn't happen. Quitting the app stops it too (it waits at most a second and a half for the
pedal). After a stop the editor reads the preset again, so the chain shows the preset's own capture.

**Sending an IR to the pedal.** Open your profile's **Impulse Responses** list (**IRs** in the toolbar). The app adds
**Send to Nano** beside each IR. Click it, confirm in the Editor, and the app sends the WAV to the pedal's IR library
over Bluetooth. It does not change a preset slot. After the pedal accepts the IR, the editor reads the library again,
so it appears under **From the library**. An IR that is already on the pedal (same name) isn't sent again. Only WAV
files up to 1 MB in PCM or float format, mono or stereo, are sent. The pedal must be connected; preset downloads from
Cortex Cloud still go through the official app.

Only one transfer to the pedal runs at a time (a capture, an IR or a preview); the others wait their turn.

## 12. Settings

Open Settings with ⌘, (Ctrl+, on Windows), from the app menu, or with **Settings** in the status bar.

**General**

![Settings, General tab: accent colours, the Dock icon switch, metronome defaults and connection options](images/settings-general.png)

- **Appearance**: seven accent colours for highlights, buttons and the app icon. **Dock icon follows the accent**
  recolours the app icon too.
- **Metronome**: output, volume, default tempo, **Follow the preset tempo**, beats per bar, which mode the panel
  **Opens in**, the Advanced defaults (pattern, subdivision, count-in and the three levels), and **Sounds**: for the
  accent, the main beat and the subdivisions, a built-in sound (Click, Woodblock, Low Woodblock, Warm Click, Tick, Beep,
  Cowbell) or your own
  sample ([section 10](#10-metronome)), with ▶ to hear it.
- **Connection**: **Reconnect to the last pedal at launch** and **Forget pedal**.
- **Advanced**: **Check for updates automatically** (on by default; see Updates in
  [section 1](#1-install-and-first-launch)) and **Developer tools** (below). With it on, also **Show the Activity drawer at launch** and **Show
  recordings folder**.

<a id="developer-tools"></a>
**Developer tools** (Settings → General → Advanced, off by default): "Shows the Activity log, session recording and
protocol details. For troubleshooting and development." Turning it on adds, straight away:

- **Record** and **Activity** in the status bar, the Activity drawer and its shortcut ⌘L
  ([section 13](#13-session-recording-and-the-activity-log)), and the last message sent ("Sent: …") in the status bar;
- **Show the Activity drawer at launch** and **Show recordings folder** in Settings;
- the device **Hash** and **Raw settings** on the Device tab, and the capture hash in **Info…**;
- **View → Classic Editor**, **View → Reload Current** (⌘R) and **View → Developer Tools** in the menu.

Turning it off hides them again, stops a recording in progress (it is saved to the recordings folder without asking) and
closes the Activity drawer. The log file (**Help → Show Log File**) is written either way.

![Settings, General tab scrolled to Advanced: the Developer tools switch, off, with its description](images/settings-advanced.png)

**Device** reads the pedal's own settings each time you open it.

![Settings, Device tab: name, firmware and serial, LED brightness and USB playback volume, and Monitoring with the Mute Input and Mute Outputs 1L/2R switches](images/settings-device.png)

- **About**: the pedal's name, firmware and serial number (and, with Developer tools on, the device hash).
- **LED brightness** (the manual's default is 60 %) and **USB playback volume** (audio from the computer over USB,
  default −6.0 dB). These are global settings: they apply on the pedal right away, not per preset.
- <a id="monitoring"></a>**Monitoring**: **Mute Input** mutes the guitar input (USB audio still plays) and **Mute
  Outputs 1L/2R** mutes the processed sound at the outputs. Also global, and nothing to save. The header's **Mute**
  button is the same switch as **Mute Input**.
- **Raw settings** (Developer tools only) lists the other values the pedal reports, read-only.
- **Read again** refreshes everything.

**About** shows the app's version and who makes it, with links to the GitHub repository, this manual, the native
macOS edition and **Buy me a coffee** (all open in your browser), plus the trademark note and the licence.

![Settings, About tab: Nano Cortex Editor and its version, Made by AJs Creations, links, the trademark note and the licence](images/settings-about.png)

## 13. Session recording and the Activity log

Both need [Developer tools](#developer-tools) (Settings → General → Advanced). The same log is always written to a
file, with or without them: **Help → Show Log File**.

**Activity** in the status bar (⌘L) opens the Activity log: every Bluetooth message sent (TX) and received (RX), with
a plain-language line for each one the editor understands.

![The Activity drawer with timestamped TX and RX lines above the status bar (taken with Developer tools on)](images/activity.png)

**Record** in the status bar captures every packet in both directions, with timestamps and the log. Click it again to
stop; the app asks where to save the JSON file (your Downloads folder by default). Recordings help with bug reports,
but they contain your preset names and the pedal's serial number: check before you share one, and attach only what is
needed.

## 14. Keyboard shortcuts

Press **?** (or **Shortcuts** in the status bar) for this list in the app; **Full manual…** at the bottom opens this
manual. On Windows and Linux the keys are Ctrl for ⌘ and Shift for ⇧ (the in-app list shows them that way).

![The keyboard shortcuts sheet](images/shortcuts.png)

| Keys | Action |
|---|---|
| ⌘S | Save to the current preset |
| ⇧⌘S | Save as a new preset, in another slot |
| ⌘, | Settings |
| ⇧⌘E / ⇧⌘O | Export the current preset / import a preset file |
| ⇧⌘B / ⇧⌘R | Back up the pedal / restore from a backup |
| ⌘1 / ⌘2 / ⌘3 | Editor / Library / Cortex Cloud tab |
| Right-click | A preset: load, rename, save here, assign to a footswitch, delete. A chain node: bypass, change effect, clear. A slot: load, put a library item here, capture info |
| ⌘↑ / ⌘↓ | Previous / next preset |
| 1–8 | Select a stage in the chain |
| ← / → | Previous / next stage |
| B | Bypass or turn on the selected stage |
| E | Expression pedal assignments |
| M | Change the effect in the selected slot |
| ⌘F | Filter presets |
| ⌘L | Show Bluetooth activity (Developer tools only) |
| Record | In the status bar: record every packet, then save it as JSON (Developer tools only) |
| T | Tuner (Esc closes it) |
| N | Metronome (Space starts and stops it) |
| Drag, scroll, arrows | Adjust a knob; hold Shift for fine control |
| Double-click a knob | Reset it |
| Click a value | Type an exact value |
| ⌘R | Reload the current tab (Developer tools only) |

## 15. Troubleshooting

**The pedal doesn't show up ("Looking for your Nano Cortex" finds nothing).**
- Make sure the pedal is on and the Cortex Cloud phone app is **not** connected to it (quit the app or turn off the
  phone's Bluetooth). The pedal takes one connection at a time.
- After a power-up, hold **EXIT** + **CAPTURE** for a second until the Gain ring lights up. The window keeps scanning;
  once the scan has finished, click **Scan again**. The first scan after the pedal boots can come up empty.
- Still nothing: click **Show all Bluetooth devices** and look near the top of the list, including **Unnamed device**
  rows ([section 2](#2-connecting)).
- Move closer; Bluetooth LE range drops behind walls and racks.

**The list shows other devices (speakers, headsets) but not the pedal, or "That device isn't a Nano Cortex".**
- Put the pedal in pairing mode as above and wait a few seconds: the list updates while it scans. On Windows the Nano
  Cortex often appears as **Unnamed device**; those are listed right after pedal-like names.
- A device you picked that turned out not to be the pedal is marked **Not a Nano Cortex** and moved to the bottom. The
  app never remembers it. Version 1.0.0 could remember such a device and then try it on every Connect; the first
  failed attempt now forgets it and shows the list again. **Settings → Connection → Forget pedal** does the same by hand.

**"The pedal dropped the connection."** Usually the phone app grabbed it. Close it and connect again.

**"Bluetooth is off or unavailable."** Turn Bluetooth on (macOS: Control Centre; Windows: Settings → Bluetooth &
devices). Windows needs a Bluetooth 4.0 (LE) adapter.

**macOS: Connect does nothing / Bluetooth permission.** Open **System Settings → Privacy & Security → Bluetooth** and
make sure **Nano Cortex Editor** is allowed, then quit and reopen the app.

**macOS: "Nano Cortex Editor can't be opened" / "Apple could not verify…".** Current releases are signed and
notarised and open without this message. If you see it, you have an older, unsigned build: download the latest
release from [GitHub Releases](https://github.com/AJs-Creations/nano-cortex-editor/releases/latest) and replace it.
(Since macOS 15, right-click → Open no longer gets past Gatekeeper for unsigned apps.)

**Windows: SmartScreen blocks the app.** Click **More info → Run anyway**.

**Linux: Bluetooth unavailable or no pedal found.** Check that the adapter is on (`bluetoothctl show` says
`Powered: yes`; `bluetoothctl power on` if not, or `rfkill unblock bluetooth` if it is blocked) and that the service
is running (`systemctl status bluetooth`; `sudo systemctl enable --now bluetooth`). Your user needs access to BlueZ,
which desktop sessions normally have; on some distros that means being in the `bluetooth` group
(`sudo usermod -aG bluetooth $USER`, then log out and back in).

**Linux: the AppImage doesn't start.** Install FUSE 2 (see [section 1](#1-install-and-first-launch)). On distros that
restrict unprivileged user namespaces (Ubuntu 24.04 and later), start it from a terminal with `--no-sandbox`, or
use the deb instead.

**"An answer from the pedal is missing."** The pedal didn't answer one request. Everything else works, but effect values
can't be read until you click **Connect again**. The connection is kept when an edit did not reach the pedal: the editor
names it, so you can set it again. If the editor can't tell which preset the pedal is on either, it doesn't
save until then.

**Something on screen doesn't match the pedal.** Click **Refresh** in the header to re-read everything. If the problem
stays, choose **Help → Show Log File** and attach `nano-cortex-editor.log` to a bug report.

**Reconnect at launch doesn't find the pedal.** The pedal needs to be on and visible before the app starts; otherwise
click **Connect** once it is.

**The metronome is silent.** Check the Volume and Output in the panel (and Levels in Advanced mode), and that the gap
trainer isn't in a muted bar.

**Reporting a bug.** Open an [issue](https://github.com/AJs-Creations/nano-cortex-editor/issues) with your system,
the app version (About), the pedal's firmware (Settings → Device), and the log file: reproduce the problem, choose
**Help → Show Log File** and attach `nano-cortex-editor.log` (macOS: `~/Library/Logs/Nano Cortex Editor/`; Windows: the app's
`logs` folder under `%APPDATA%`; Linux: `~/.config/Nano Cortex Editor/logs/`). It holds the last ~2 MB of activity (plus one older file, `nano-cortex-editor.1.log`) and
includes the pedal's serial number; remove anything you don't want to share. For developers: turn on
[Developer tools](#developer-tools) for the live Activity drawer and session recording.

## 16. FAQ

**Is this official?** No. It is an independent, open-source project, not affiliated with or endorsed by Neural DSP.

**Does it need a USB cable or MIDI?** No. Everything, including preset switching, goes over Bluetooth.

**Can I use it and the phone app at the same time?** No; the pedal accepts a single Bluetooth connection. Disconnect
one before using the other.

**Are my edits saved automatically?** Edits play on the pedal immediately but are only stored when you press **Save**
(or choose **Save and switch** / **Save and assign**). Footswitch assignments and Device settings apply right away.

**Will it break my pedal?** It uses the same Bluetooth messages as the official app. Still, back up your presets
first, and report anything odd.

**Which firmware is supported?** It is tested with Nano Cortex firmware 2.3.0. Other versions may work but are
untested.

**Does the app see my Cortex Cloud password?** No. You sign in on the website's own page; the app only uses the
resulting session to fetch a capture or IR after you click a **Send to Nano** button.

**Can I send presets from Cortex Cloud?** Not yet. Use the official app for presets.

**Is there a Mac-native version?** Yes:
[Nano Cortex Editor for Mac](https://github.com/AJs-Creations/nano-cortex-editor-mac), with the same features.

**What is View → Classic Editor?** The original community editor by DrD85 that this app's protocol layer comes from,
kept as a fallback. It is in the View menu while [Developer tools](#developer-tools) are on.

**Can I support the project?** It's free and always will be. If this editor saves you time, you can
[buy me a coffee](https://buymeacoffee.com/ajscreations).

## 17. AI assistants

With **AI assistants** turned on, an assistant app on this computer can read your pedal and build tones for you as
live edits, the same as turning the knobs yourself. You talk to it in plain words:

- "Make me a Tim Henson style clean from what's on my pedal."
- "Something like John Mayer's Gravity tone, but darker."
- "Less gain, and a bit more delay mix." · "Try the other cab."

The assistant looks at the current preset, the captures and cabs in your slots and library, and the effects each slot
can take. It proposes a tone and explains its choices. Then it switches to an empty preset and builds the tone there,
starting quiet, and you listen and keep adjusting by talking (it asks before making it louder). When you like it, it
asks to **Save** that preset and **Rename** it, and you confirm each in the editor.
Examples name artists only to describe a style: no artist and no one at Neural DSP is involved.

**What it can and can't do**

- **Read**: presets, the current preset's whole chain, capture and cab/IR slots, the pedal's library, every effect and
  its ranges, footswitches, tempo.
- **Live edits, freely**: amp knobs and capture volume, which capture and cab slot the preset plays, effects and their
  parameters, gate, cab level and filters, tempo, auditioning a cab, and Discard. These are the same as your own
  edits: nothing is stored until you save.
- **Only after your click in the editor**: Save, Save as, Rename, loading a capture or cab into a slot (that changes
  the slot for every preset using it), the cab's mic and position, footswitch assignments, and sending a Cortex Cloud
  capture to the pedal. The editor comes to the front and shows its own dialog, starting with "Asked by Claude Code."
  (or whichever assistant asked). Cancel means nothing is stored.
- **Volume limits**: the assistant can raise the level, the capture volume and the cab level only in small steps per
  change (and not above +6 dB), so a mistake can't jump the volume. You can still go higher yourself.
- **Effects start quiet.** When an assistant picks an effect model or switches an effect on, the effect's level
  controls in dB (Output, Level, Volume and similar) start at 0 dB at most. A value the assistant sets itself is raised
  in steps from there. A model can come back with a high stored level, and this keeps it from jumping the volume.
- Assistants are told to build a new tone in an empty preset, never on one of your own presets, to start quiet
  (capture volume about −10 dB, a moderate amp level) and to ask before making it louder.
- **Presets**: it can't switch presets while the current one has unsaved edits; it asks you to save or discard first.
- **Cortex Cloud**: it can search Neural Captures with your signed-in **Cortex Cloud** tab, open a capture's page,
  start a **Live Preview** (nothing is stored) and offer to send a capture (with the usual confirmation). If you aren't
  signed in, it tells you to sign in in the Cloud tab.
- **Preset files and the Library**: it can export the current preset, check a preset, and list, search, read and add
  presets in your [Library](#18-preset-files-library-backup-and-restore), also without a pedal. Importing a preset needs
  your click and arrives as unsaved live edits.
- It can't run programs, read or write any other files, or send anything to the pedal outside these actions.

**Which assistants work**

The editor sets up the **Claude desktop app** and the **ChatGPT desktop app** with one click each. Any other assistant
that runs on this computer and supports MCP (the Model Context Protocol) works too, with a line you add yourself
(see *Other assistants* below): Claude Code, Codex, Cursor, VS Code with Copilot, Zed, LM Studio and others.
**ChatGPT on the web, claude.ai in a browser and phone apps don't work**: they can only reach servers on the internet,
and putting the pedal on the internet isn't offered.

**Turn it on**

1. Open **Settings → General** and turn on **AI assistants** (off by default). While it is off the editor shows no AI
   options at all and no assistant can connect.
2. Set up your assistant once (below).
3. Keep the editor open while you use the assistant. It may be minimised or hidden, but it has to run: the assistant
   never opens it. When the editor is closed or the switch is off, the assistant is told that the editor is not
   running or AI assistants are off.

While the switch is on, Settings → General shows under it who is connected and the two set-up buttons. While an
assistant is connected, the status bar shows **Assistant connected** (hover for its name). Every action shows up in the
Activity log as "Assistant: …".

If the editor asks you to confirm something for an assistant and you don't answer within 9 minutes, the question
closes by itself and nothing is done (the assistant has given up waiting by then); ask the assistant again.

**Set up your assistant**

- **Claude Desktop**: click **Add to Claude Desktop…**. The editor shows the entry it will add to Claude Desktop's
  settings file and asks first; your other entries stay as they are, and the old file is kept as a backup. Restart
  Claude Desktop afterwards. Each release on GitHub also has a `nano-cortex-<version>.mcpb` file: open it to install
  the same thing through Claude Desktop's own installer (it works with either edition of the editor). The bundle doesn't
  update with the app: **if you installed one from 1.3.x, install the 1.4.0 one**, or the editor refuses the connection. Claude Desktop
  isn't available on Linux, so the button isn't shown there.
- **ChatGPT desktop app**: click **Add to ChatGPT…**. The ChatGPT app shares its MCP servers with Codex, in
  `~/.codex/config.toml` (Windows: `%USERPROFILE%\.codex\config.toml`). The editor shows the
  `[mcp_servers.nano-cortex]` table it will add at the end of that file and asks first; the rest of the file stays as it is,
  and the old file is kept as `config.toml.bak`. If the file has a nano-cortex entry already, nothing is changed.
  Restart the ChatGPT app afterwards.

Then start a new chat and ask, for example, "What's on my Nano Cortex?". In the ChatGPT app, use a chat in the **Work**
tab (or Codex); the plain **Chat** tab can't use local tools yet (an OpenAI bug, openai/codex#38162).

If you move the app to another folder, click the button again (Claude Desktop) or fix the paths in the entry
(ChatGPT, which keeps an existing entry): the entry contains the app's path.

**Other assistants (for technical users)**

Every assistant needs the same thing: run this app's own executable as Node (environment
`ELECTRON_RUN_AS_NODE=1`) with the helper script that ships inside the app. The server name is `nano-cortex`; it takes no
arguments of its own and no key.

| | Command | Helper script (the one argument) |
|---|---|---|
| macOS | `/Applications/Nano Cortex Editor.app/Contents/MacOS/Nano Cortex Editor` | `/Applications/Nano Cortex Editor.app/Contents/Resources/app.asar.unpacked/mcp/helper.js` |
| Windows (installer) | `%LOCALAPPDATA%\Programs\nano-cortex-editor\Nano Cortex Editor.exe` (installed for all users: `C:\Program Files\Nano Cortex Editor\Nano Cortex Editor.exe`) | `resources\app.asar.unpacked\mcp\helper.js` in the same folder as the exe |
| Linux (.deb) | `/opt/Nano Cortex Editor/nano-cortex-editor` | `/opt/Nano Cortex Editor/resources/app.asar.unpacked/mcp/helper.js` |
| Linux AppImage | the `.AppImage` file itself | `~/.config/Nano Cortex Editor/mcp-helper/mcp/helper.js` |
| Windows portable | the portable `.exe` itself | `%APPDATA%\Nano Cortex Editor\mcp-helper\mcp\helper.js` |

The AppImage and the portable exe unpack themselves to a new temporary folder at every launch, so the editor keeps a
copy of the helper in its settings folder (`mcp-helper`, refreshed at every launch) for a path that lasts. If you
installed the app somewhere else, use your paths.

Examples (macOS paths; use your own on other systems):

- **Claude Code**:

  ```
  claude mcp add -s user -e ELECTRON_RUN_AS_NODE=1 nano-cortex -- "/Applications/Nano Cortex Editor.app/Contents/MacOS/Nano Cortex Editor" "/Applications/Nano Cortex Editor.app/Contents/Resources/app.asar.unpacked/mcp/helper.js"
  ```
- **Codex** (the command line and the IDE extension; the ChatGPT app reads the same settings):

  ```
  codex mcp add nano-cortex --env ELECTRON_RUN_AS_NODE=1 -- "/Applications/Nano Cortex Editor.app/Contents/MacOS/Nano Cortex Editor" "/Applications/Nano Cortex Editor.app/Contents/Resources/app.asar.unpacked/mcp/helper.js"
  ```
- **Cursor, VS Code and others** take a JSON entry in their MCP settings:

  ```json
  {
    "mcpServers": {
      "nano-cortex": {
        "command": "/Applications/Nano Cortex Editor.app/Contents/MacOS/Nano Cortex Editor",
        "args": ["/Applications/Nano Cortex Editor.app/Contents/Resources/app.asar.unpacked/mcp/helper.js"],
        "env": { "ELECTRON_RUN_AS_NODE": "1" }
      }
    }
  }
  ```

  (VS Code names the top-level key `servers` instead of `mcpServers`.) In JSON on Windows, write each backslash in a
  path twice.

Official guides: [Claude Code](https://code.claude.com/docs/en/mcp) ·
[Codex](https://developers.openai.com/codex/mcp) ·
[Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers) ·
[Cursor](https://cursor.com/docs/context/mcp) ·
[VS Code](https://code.visualstudio.com/docs/copilot/customization/mcp-servers)

**Privacy**

The assistant and the editor talk only on this computer, through a private connection that only your user account can
open. What the assistant learns (preset, capture and cab names, settings) goes into your chat, so it reaches the
assistant's provider like anything else you type there. No password or key is written into the assistant's settings.

**If something doesn't work**

- *"Nano Cortex Editor is not running, or AI assistants are off."*: open the editor and turn on Settings → General →
  AI assistants.
- *"The editor is not connected to a Nano Cortex."*: connect the pedal in the editor first.
- *"Another Nano Cortex Editor is already serving AI assistants."* (in Settings): the other edition of the editor is
  open with AI assistants on. Quit it, or turn its switch off; this one takes over within a few seconds.
- *"This assistant's setup is from another version of Nano Cortex Editor."*: the entry points at an older or newer
  copy of the app, or the assistant still runs the helper from before an update. Restart the assistant first. If you
  installed the `.mcpb` bundle, install the one from the current release. Otherwise click the Add button again (Claude
  Desktop), or fix the paths in the entry by hand.
- The assistant doesn't list the Nano Cortex tools: restart the assistant app after adding the entry.

## 18. Preset files, Library, backup and restore

**What is saved.** Preset files and backups hold settings and refer to captures and cabs by name and ID. Capture audio is
never saved, and WAV files aren't by default, so keep your captures and IRs on the pedal or on Cortex Cloud. The file
format is open: [FORMAT.md](../format/FORMAT.md).

**One preset.** **File → Export Preset…** (⇧⌘E) writes the current preset to a `.nano-preset.json` file.
**File → Import Preset…** (⇧⌘O) checks a file, shows what it will do and applies it to the current preset as unsaved live
edits; press **Save** to keep them. A missing capture or cab is reported, never replaced by another one.

**Library** (⌘2) keeps any number of presets on your computer and works without a pedal. Sort them with folders, tags,
notes and favorites, search and filter them, and select one to see its whole chain. Drop preset files, a backup or a
folder of presets on it to import them. **Send to Pedal** applies a preset to the current one as unsaved live edits.
The files are in `Documents/Nano Cortex Library`, which the Mac edition uses too; Settings → General changes the folder.

**Back up the pedal.** **File → Back Up Pedal…** (⇧⌘B) reads all 64 presets, the footswitch assignments and the slot
references. The pedal has to load each preset for that, so the editor mutes **Outputs 1L/2R** first and sets the mute
back at the end. **HP OUT is not muted**: take your headphones off or turn down whatever is connected there. Backups
are listed in the Library under **Pedal Backups**, where you can also take single presets out of one.

**Restore.** **File → Restore from Backup…** (⇧⌘R) restores the full backup or only the presets you select. **It overwrites
presets on the pedal**, so make a fresh backup first (the dialog has a button for it). You first see the differences and
decide what happens where a capture or cab is missing. Capture and cab slots and expression pedal assignments are only
restored if you turn those options on; changing a slot affects every preset that uses it. Every preset is read back and
compared, and a report lists the result.

**If a backup or restore is interrupted**, the outputs may still be muted. A banner says so. Connect
again, then choose **Restore Mute Output** after a backup; after a restore choose **Resume Remaining** or **Restore Mute & Stop**. The switch itself is in Settings → Device →
[Monitoring](#monitoring).

## 19. Trademark note

Neural DSP and Nano Cortex are trademarks of Neural DSP Technologies Oy; this project is not affiliated with or
endorsed by Neural DSP. Quad Cortex, Neural Capture and Cortex Cloud are also Neural DSP trademarks, named only to
describe compatibility. The Cortex Cloud tab displays Neural DSP's own website; this manual describes it but does not
reproduce it.
