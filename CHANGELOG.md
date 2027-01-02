# Changelog

All notable changes to Nano Cortex Editor (Electron edition). Versions follow [Semantic Versioning](https://semver.org/).

## 1.4.1 — January 2027

Reliability fixes for Windows OneDrive libraries, a better tuner reference pitch control, a louder metronome with two
new voices, and clearer labelling for the device-wide amp Level knob.

### Added

- **Tuner reference pitch stepper and guards** (`#77`, matching Mac `#66`/`#67`): the label is now **Reference A4** with
  accessible **−** / **+** buttons (`400–480 Hz`, disabled at the bounds). Empty or non-numeric input reverts instead of
  clamping to `400`, out-of-range values visibly snap back to `400`/`480`, `Escape` inside the field reverts without
  closing the tuner, and `ArrowUp`/`ArrowDown` step from the typed value while preserving mute.
- **Metronome voices and subdivision pitch** (`#74`): added **Low Woodblock** and **Warm Click** voices in
  Settings → Metronome → Sounds, and lowered the subdivision pitch ratio from `1.5×` to `1.25×`.
- **Device-wide master Level label** (`#74`): added a **Device-wide** pill and tooltips marking the amp **Level** knob as
  the pedal's global master volume (as opposed to per-preset Capture volume).

### Fixed

- **Windows OneDrive library lock failure** (`#76`, closes `#75`): Windows now stores the library lock file outside
  OneDrive in `%LOCALAPPDATA%\Nano Cortex Editor\locks\<sha256>.lock` instead of `<libraryDir>/.index.lock`. Windows
  locks are now **per-user and per-machine**; macOS and Linux keep `<libraryDir>/.index.lock` for cross-app parity with
  the Mac edition. The lock script also inspects NTFS reparse tags (allowing OneDrive cloud placeholders while rejecting
  symlinks, junctions, and unknown tags), retries only sharing/lock violations (`0x80070020` / `0x80070021`), fixes
  `info()` `documentsDir` reporting under OneDrive Known Folder Move, and runs live Windows lock tests in CI.
- **Tuner state-dump, demo mode, and disconnect reset** (`#77`): guards state-dump fields `46`/`63` while the tuner is
  open, validates/clamps field `46` (finite positive values to `400–480 Hz`, otherwise `440 Hz`), supports fields
  `46`/`63` in demo mode, and resets `baseFrequency`, `muted`, and `live` on disconnect (and when leaving demo mode).
- **Louder, non-clipping metronome** (`#74`): added a per-voice soft-clipping bus (`oversample: 'none'`, `0.944` /
  ~−0.5 dBFS ceiling, ~+8.0 dB click RMS lift) placed before role/volume gain so accent/normal dynamics stay intact.
  Custom samples bypass the soft-clipping drive bit-exact and cap peak normalization at `+30 dB`.
- **Library safety and reliability** (`#72`): `createPresetLibrary` now validates option keys and requires an explicit
  folder or `useDefaultDir: true` opt-in (preventing accidental fallback to `~/Documents/Nano Cortex Library/`). Fixed
  two macOS `ux-test` timing flakes and documentation nits (`⌘3` Cloud shortcut, 3 tabs, and the portable/AppImage MCP
  path note).
- **CI hygiene** (`#73`): added explicit artifact `retention-days` (`7` days in CI, `3` days in release builds).

### Good to know

- The MCP contract is unchanged at v2 (`1.4.0` `.mcpb` bundles continue to work; `1.4.1` also publishes
  `nano-cortex-1.4.1.mcpb`). The preset and backup file format (`1.0`) is unchanged.

## 1.4.0 — December 2026

Keep your presets on your computer: export and import single presets, back up the whole pedal, browse everything offline
in a local library, and restore all or some of it.

> **Using the Claude Desktop bundle (`.mcpb`) from 1.3.x? Install the new `nano-cortex-1.4.0.mcpb`** from this release
> and restart Claude Desktop. The connection between assistants and the editor changed from contract v1 to v2, and the
> editor refuses the old bundle. If you set up your assistant with **Add to Claude Desktop…**, **Add to ChatGPT…** or a
> command from the manual, that entry updates with the app (on a Windows portable exe or Linux AppImage with a new
> filename, update the entry's path too): just restart the assistant. If you use both editions of the editor, update
> both to 1.4.0.

### Added

- **Export and import a preset as a file** (File → Export Preset… / Import Preset…, ⇧⌘E / ⇧⌘O): a `.nano-preset.json`
  file holds the whole chain, with captures and cabs by reference. An import is checked first, then applied to the
  current preset as **unsaved live edits**; it never saves by itself. It stops if the pedal switches presets or
  disconnects, warns about a missing capture or cab instead of picking another one, and reads the result back.
- **Back up all 64 presets** (File → Back Up Pedal…, ⇧⌘B): the editor steps through your presets, saves them with the
  footswitch assignments and slot references, and returns to the preset you were on. It mutes **Outputs 1L/2R** first and
  starts only after the pedal has confirmed that. **The headphone output (HP OUT) is not muted**: take your headphones
  off or turn down whatever is connected there. If a backup is interrupted, a banner offers to put the mute back.
- **Local Library** (new tab, ⌘2; Cortex Cloud is now ⌘3): keep as many presets as you like on your computer and browse
  them without a pedal. Folders, tags, notes, favorites, search and filters, a view of every block's settings, drag and
  drop, your pedal backups, and **Send to Pedal** (as unsaved live edits). It lives in
  `Documents/Nano Cortex Library`, shared with the Mac edition; change the folder in Settings → General. A backup that
  finishes while the Library is open is listed at once.
- **Restore all or selected presets** from a backup (File → Restore from Backup…, ⇧⌘R): you first see what would change
  and choose what to do about missing captures and cabs. The restore runs with Outputs 1L/2R muted, reads every preset
  back to check it, and can be resumed after an interruption. Slot and expression pedal assignments are restored only if
  you turn that on. Restoring overwrites presets on the pedal: make a fresh backup first.
- **Captures and WAV files are not saved by default:** presets and backups only refer to captures and cabs on your pedal
  or on Cortex Cloud. Keep the originals there. Capture audio is never saved.
- **Assistants can work with preset files and the library:** 7 new tools, 37 in total (MCP contract v2), to export, check
  and import presets and to list, search, read and add to the library. An import still needs your click and is never
  saved for you.
- **Preset and backup file format `1.0`** (`nano-preset`, `nano-backup`), the same in both editions. Files from
  pre-release builds (`1.0-draft.1`) still open, and files from a later `1.x` open with a warning (`format.newer`). A few
  details are not yet verified on a pedal; none blocks 1.0. They are listed in
  [FORMAT.md](https://github.com/AJs-Creations/nano-cortex-editor/blob/main/format/FORMAT.md#known-hardware-verification-notes-non-blocking-for-10).

### Fixed

- **Presets on footswitch IIA or IIB load again:** firmware 2.3.0 refused the change the editor sent for them. If the pedal
  refuses a preset change, the editor now says so at once. Backup, restore and the slot usage scan stop switching when
  that leaves unsaved edits on the pedal, and backup and restore keep the outputs muted, so nothing is lost.
- **Deleted presets count as empty:** firmware 2.3.0 keeps the old capture and cab names of a deleted preset, so the editor
  treated it as in use and didn't offer it as free.
- **A preset is read when the pedal sends its state in one piece:** the editor could throw such an answer away and report
  that the preset had not been read.
- **The shortcuts list** (press `?`) names the Library tab.

### Good to know

- Tested on a Nano Cortex with firmware 2.3.0: a backup of all 64 presets was restored and read back equal, 64 of 64.
- **Effect values are kept exactly:** files hold the pedal's own numbers for everything you haven't changed (an Analog Delay
  Sync Note of `0.5` stays `0.5`), and import and restore write those numbers.
- **Cabs played straight from the pedal's library:** the pedal doesn't report their level and filters. Files mark them as
  unread, as the Mac edition does, and import and restore leave the pedal's own values alone. Backups made with a
  pre-release build don't have that mark: make a new one before you restore.

## 1.3.1 — December 2026

This release is about trust: the editor says that something is done only once the pedal has confirmed it, and a change
stays with the preset you made it for. There are no new features, and updating changes nothing on your pedal.

### Fixed

- **A possible crash of the pedal:** the editor no longer asks for the values of an effect that is switched off. Such a
  question has crashed a pedal. It could happen right after a preset change or after switching an effect off.
- **Changes stay with their preset:** when you press a footswitch on the pedal while a knob, switch, effect, capture, cab
  or tempo change is still on its way, the change is dropped instead of landing on the new preset. Until the new preset
  has been read, the controls wait. Opening a value field and leaving it without typing sends nothing.
- **Save** first waits until everything on screen has reached the pedal. **Save and switch**, **Save and assign** and
  **Save and reorder** go on only after the pedal has confirmed the save. Otherwise your sound stays, and the editor
  says why.
- **Save as, Rename, Delete, moving presets and footswitch assignments** are reported as done only when the pedal confirms
  them. When it refuses, doesn't answer or the connection is lost, the editor says so and doesn't send it again by itself.
  Before, a refused rename could be shown as done.
- **After moving a preset**, a quick Save or Save as could overwrite the wrong preset. The editor now reads the list from
  the pedal again after every move, rename, delete and Save as, and waits for it before it uses a preset's number.
- **Empty presets:** only presets that the pedal itself lists as empty are offered as free. A preset of yours that is
  called "Empty", or whose name can't be read, could be overwritten by **Save as** without a warning.
- **Preset names** no longer disappear when an answer from the pedal gets mixed up or breaks off.
- **Connecting again:** nothing is changed on the pedal until its presets and its current sound have been read, so changes
  you made on the pedal meanwhile are safe. When an answer from the pedal is missing, the editor tells you and offers
  **Connect again**.
- **Tempo:** a tempo is no longer lost or set back around a preset change, a save, a delete or a footswitch assignment,
  and the metronome's slider no longer changes the tempo of the next preset.
- **Turned on the pedal right after the editor:** a knob or switch you move on the pedal just after the same change in the
  editor is no longer overlooked when you save.
- **Gate:** an amount outside the range the editor knows is shown as the pedal's own value, for example "raw 82". Before,
  the knob kept the last preset's percentage.
- **Cab level and filters** show "?" when the pedal doesn't report them, instead of the last cab's values. Click the "?"
  to type a value.
- **Slot usage:** a slot is called free only after a complete scan.
- **AI assistants** wait until a preset has been read, are told when a change did not arrive or could not be confirmed,
  and get no made-up numbers for values the pedal doesn't report.

## 1.3.0 — 2026-11-24

### Added

- **AI assistants** (Settings → General → AI assistants, off by default). Claude Code, Claude Desktop, Codex, the ChatGPT
  desktop app, Cursor, VS Code and other MCP assistants on this computer can read the pedal and build tones as live
  edits: the current preset, captures and cabs in your slots and library, every effect with its ranges. Save, Save as,
  Rename, slot loads, the cab mic, footswitches and sending a Cortex Cloud capture still need your click in the
  editor's own dialog. Volume can only be raised in small steps, and preset switches with unsaved edits are refused.
  The assistant can also search Cortex Cloud with your signed-in Cloud tab and start a Live Preview. Setup lines with
  Copy buttons for each assistant, **Add to Claude Desktop…**, install links for Cursor and VS Code, and a
  `nano-cortex-1.3.0.mcpb` bundle for Claude Desktop on the release page. The editor must be open; the assistant
  never starts it. Manual: "AI assistants".
- Effects start quiet when an assistant builds a tone: when it picks an effect model or switches an effect on, that
  effect's level controls in dB (Output, Level, Volume and similar) start at 0 dB at most, and a value it sets itself
  is raised in steps from there. A model had come back with a stored +12 dB output.
- The assistants' guidance now says to build a new tone in an empty preset, never on your own preset, to start quiet
  (capture volume about −10 dB, a moderate amp level) and to ask before making it louder.
- Tested on a Nano Cortex (firmware 2.3.0) with an assistant building three tones (a clean, an 80s crunch and an
  ambient lead). Preset switches with unsaved edits and loudness jumps above +2 on the amp level were refused as
  intended. Works in the ChatGPT desktop app in a Work chat and in Codex; the plain Chat tab of the ChatGPT app can't
  use local tools yet (an OpenAI bug).

### Fixed

- Discard (from an assistant) now answers only once the editor no longer counts the edits, so a preset switch right
  after it is not refused.
- Effect values measured against the official app on NanOS 2.3.0 (five knob positions each): Envelope Filter Freq
  (20 Hz–10 kHz) and Level (−60 to +12 dB), Graphic 9 HPF (20–500 Hz), Circular Delay Low Pass and Mod Rate, Dual
  Reverse Delay Low Pass (up to 20 kHz), Room Pre Delay, Mind Hall Pre Delay (up to 200 ms) and Decay (a percentage, not seconds) and Shimmer Decay
  (two decimals). Only the numbers change: a knob position sounds as before.

## 1.2.4 — 2026-11-18

### Added

- NanOS 2.3.0: the five new effects. Poly Octaver, Wham and Chief OC2 in Pre FX 1; Blossom (ST) and Shimmer in
  Post FX 3.
- The pedal's own metronome (NanOS 2.3.0). The Metronome window has two tabs: **Pedal** switches the Nano's click on
  and off and sets its volume, sound, time signature and subdivision, with tap tempo; **Computer** is the metronome as
  before. Starting one stops the other. The pedal doesn't report these settings, so the tab shows what the editor
  last sent.
- A **Global | Preset** switch next to the tempo: the pedal's tempo mode (NanOS 2.3.0).

### Fixed

- Hall, Room, Cave, Modulated and Ambience: every knob was labelled one position off (Mix changed the decay, Decay the
  pre-delay, and so on). Each knob now controls what it says. Saved presets are untouched and sound as before.
- On NanOS 2.3.0 the pedal did not take a typed tempo, and dropped the first step of a change.
- More effect values read as in the official app: High Pass and Low Pass of the delays and reverbs, Low-High Cut
  (both filters run 20 Hz to 20 kHz), Graphic 9 HPF and LPF, Envelope Filter (Attack, Decay, Level, Freq Depth),
  Dyn Depth of the delays (in dB), Trig Threshold of Dual Reverse Delay, Feedback and the filters of Circular Delay,
  and the times and rates that were shown on a straight scale (delay times, attack and release, Tremolo and Chorus
  rate, reverb decay and pre-delay, compressor ratios). Only the numbers change: a knob position sounds as before.
- Pre FX 2 no longer offers Pitch effects: the pedal doesn't take them there.

### Changed

- Tempo on NanOS 2.3.0: 40–240 BPM as on the pedal, a typed decimal is kept, and the tempo is read-only while the
  pedal follows a MIDI clock.
- Tested with firmware 2.3.0. The protocol layer comes from the community editor by DrD85 at V1.18.0 (was V1.12.1).

## 1.2.3 — 2026-11-05

### Added

- Graphic 9 has a nine-band fader bank, with HPF, LPF and Output below it. Bands move in 0.1 dB steps; double-click
  resets one to 0 dB and clicking its value lets you type one.
- An effect that is off shows the values last read from the pedal for this preset, marked as saved values: the pedal
  doesn't report an effect while it is off. They are replaced as soon as the effect is on, and they are only shown,
  never sent back as a whole.

### Fixed

- Effect values now read as in the official app for Graphic 9 (including which band is which), Parametric 3 (the band
  frequencies showed as 2.2, 4.1 and 6.2), Low-High Cut, the Cab/IR level and cutoffs, Transpose and Envelope Filter
  ([#31](https://github.com/AJs-Creations/nano-cortex-editor/pull/31), thanks @itsbreaded).
- After a preset change, a late reply from the previous preset can no longer land on the new one.

### Changed

- The protocol layer comes from the community editor by DrD85 at V1.12.1 (was v1.5.2), with the fixes above kept as a
  patch on top of it (`editor/patches/`).

## 1.2.2 — 2026-10-29

### Fixed

- Sending a capture or an IR from Cortex Cloud to the pedal, and Live Preview, failed with "Cortex Cloud answered
  400": Cortex Cloud now requires the headers its own web client sends with a download, and the editor sends them too
  ([#28](https://github.com/AJs-Creations/nano-cortex-editor/pull/28), thanks @itsbreaded).

## 1.2.1 — 2026-10-24

### Changed

- Capture **Info…**: a capture whose description is only its Cortex Cloud ID shows **Open in Cortex Cloud** instead
  of the ID; it opens the capture's page in the Cortex Cloud tab. The ID no longer shows up in library lists or
  searches either.

### Fixed

- Quitting during a Live Preview or an IR audition now stops it on the pedal first (waiting at most a second and a
  half for the pedal) instead of leaving the pedal to time out.
- After a Live Preview stops, the editor reads the preset again, so the chain shows the preset's own capture instead
  of the previewed one.
- The editor no longer leaves a Bluetooth link to the pedal open after a disconnect, a failed connect, sleep or a long
  idle spell, which could keep the pedal from showing up for **Connect** until the app quit. It disconnects before
  the computer sleeps and reconnects when it wakes if it was connected before.

## 1.2.0 — 2026-10-23

This edition and the native Mac edition now share version numbers, so there is no 1.1.0 here.

### Added

- Update notifications: install a new version from the app, skip it or be reminded later (Help → Check for Updates…).
- **Live sync with the pedal**: knobs, effect parameters, footswitch bypasses and the expression pedal update the
  editor as they change on the pedal; the unsaved-changes mark follows the pedal's own report.
- **Cortex Cloud IRs to the pedal**: **Send to Nano** on each IR in your Cloud profile's Impulse Responses list (and
  **IRs** in the toolbar). WAV files up to 1 MB, PCM or float, mono or stereo.
- **Auditions**: **Live Preview** plays a Cloud capture on the pedal without storing it (with **IR: On / Off**), and
  ▶ on a library IR in the Cab / IR inspector plays it without loading it into a slot. Saving or changing the preset
  stops an audition first; if the pedal doesn't confirm the stop, the action doesn't happen.
- **From the library** in the Cab / IR inspector: factory cabs and your IRs with search, audition and **Delete…** for
  your own IRs.
- **Reorder presets** by dragging a row onto another (works with the filter on); the order is read back from the pedal.
  The row under the mouse shows a ⋮⋮ grip at its right end; the hand cursor shows over the grip and while you drag
  (a row itself keeps the arrow). Escape cancels a drag; near the top or bottom of the list it scrolls.
- **Monitoring** in Settings → Device: Mute Input and Mute Outputs 1L/2R; a header **Mute** button for the input,
  read from the pedal at connect.
- Knob drags, the mouse wheel and arrow keys send while you turn, not only when you let go.
- **Your own metronome sounds**: the accent, the main beat and the subdivisions each play a built-in sound or a sample
  you choose (WAV, AIFF, MP3, M4A/AAC, FLAC or Ogg, up to 5 MB) in Settings → Metronome → Sounds.

### Changed

- Reverbs have their own colour in the signal chain (soft pink), so a delay next to a reverb no longer looks the same.

### Fixed

- Capture **Info…** showed the word "null" when a capture has no description; now it shows nothing there. A
  description of "null" is never sent to the pedal either.
- Combo captures from the pedal (reported as "amp_combo") had no kind icon; they show the combo icon now.
- Connecting on a computer with many Bluetooth devices ([#15](https://github.com/AJs-Creations/nano-cortex-editor/issues/15)).
  Connect now looks only for devices that offer the Nano Cortex's Bluetooth service and takes the pedal as soon as it
  appears, with or without a name. While it looks, a window repeats how to put the pedal in pairing mode. **Show all
  Bluetooth devices** lists every device nearby (no longer only the first eight), live while it scans, with names that
  look like the pedal first and unnamed devices next; **Scan again** restarts the scan.
- The app remembers a device only after it has found the Nano Cortex's editor service on it. Before, any device picked
  in the list was remembered and then tried on every Connect, so one wrong pick (a headset, say) blocked connecting.
  A remembered device that turns out not to be a Nano Cortex is now forgotten, and the list opens again.
- Closing the tuner keeps the guitar input muted if it was (the pedal needs the mute re-applied).
- A click or right-click on the signal chain is no longer lost when the pedal's report redraws it at that moment.
- Context menus stay inside small windows.
- The window's footer is laid out when the content area settles after the window opens (Windows).
- `npm start` and the other scripts run on Windows too (a Node launcher clears `ELECTRON_RUN_AS_NODE`).

The live sync, Cloud IR, audition, reorder and monitoring entries were contributed by @itsbreaded in #14 and integrated with maintainer changes. They are verified on a Nano Cortex (firmware 2.2.1), except Live Preview of a Cloud capture, which is not yet.

## 1.0.0 — 2026-10-10

First public release.

### Added after release (same version)

- Linux builds: AppImage and deb, for x64 and arm64 (Raspberry Pi 4/5 with a 64-bit OS). Not yet tested with a pedal.
- Keyboard shortcut labels show Ctrl (and Shift, Alt) on Windows and Linux instead of ⌘ (⇧, ⌥): tooltips, the Save
  button and the shortcuts sheet.
- macOS: signed with a Developer ID and notarised by Apple, so the download opens without security workarounds.
- The keyboard shortcuts sheet no longer lists Settings twice.

### Help, About and support links

- Settings → About (version, links to the repository, the manual and the native macOS edition), a Help menu (Manual,
  GitHub Repository, Report an Issue, Support the Project…), links to the manual on the connect screen, in the
  shortcuts sheet and in connection errors, and a quiet "♥ Support" link in the status bar. Every link opens in
  your browser.
- Settings → General → Advanced → **Developer tools** (off by default). It shows the Activity log, session recording
  and protocol details: Record and Activity in the status bar, ⌘L, the "Sent: …" status text, Activity at launch,
  Raw settings and the device and capture hashes, and View → Classic Editor, Reload Current and Developer Tools.
  Everything appears and disappears at once when you flip it; turning it off stops a recording in progress (saving
  it to the recordings folder) and closes the Activity drawer.
- **Help → Show Log File**, for everyone: the Activity log is also written to `nano-cortex-editor.log` in the app's logs folder
  (the last ~2 MB plus one older file). The bug report template asks for it.

### Features

- Bluetooth connection to the Nano Cortex with automatic pedal selection, reconnect at launch and a demo mode that
  runs everything on sample data.
- Preset browser for all 64 presets: filter, keyboard navigation, right-click menus, and a prompt before switching
  away from unsaved edits.
- Save, Save as… (into any slot), Rename, Delete and Discard.
- Editing of every block: gate, Pre FX 1–2, capture (amp knobs and capture volume), Cab / IR (level, filters,
  microphone and position) and Post FX 1–3, with a searchable effect picker and keyboard shortcuts.
- Captures and IRs from the pedal's library into any slot, with capture-kind and instrument icons, capture Info…
  and a slot usage scan; presets that play a capture or cab straight from the library are shown as such.
- Footswitch assignment (IA, IB, IIA, IIB) from the Footswitches strip or the preset menu.
- Expression pedal assignments per preset: sweeps and block switches with all their options.
- Preset tempo with − / +, typing, scrubbing and Tap.
- Tuner with reference pitch and mute.
- Metronome with Simple and Advanced modes: patterns, accents, subdivisions and swing, count-in, tempo trainer, gap
  trainer, Levels, five click sounds, output selection, and an option to follow the preset tempo.
- Settings: accent colour (the app icon follows), metronome defaults, connection options, and a Device page with the
  pedal's details, LED brightness and USB playback volume.
- Cortex Cloud tab with your own login and Send to Nano Cortex for captures.
- Activity log and session recording of all Bluetooth traffic.
- The original community editor by DrD85 as View → Classic Editor.
- Unsigned builds for macOS (Apple Silicon and Intel, .dmg and .zip) and Windows (installer and portable).

### Known limitations

- The Windows and Linux builds have not been tested with a pedal yet.
- Some features have been verified only against recorded phone-app traffic and in demo mode, not yet end to end on a
  pedal from this app: footswitch assignment, expression assignments (including whether Save keeps them), preset
  tempo, the Device settings page, reconnect at launch and the slot usage scan.
- IRs and presets from Cortex Cloud still need the official app; only captures can be sent.
- Preset reordering and copying (other than Save as…) are not supported yet.
- Cab tone knobs for a cab played straight from the library are not read back.
- Tested with firmware 2.2.1 only.
