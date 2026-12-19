# Changelog

All notable changes to Nano Cortex Editor (Electron edition). Versions follow [Semantic Versioning](https://semver.org/).

## 1.3.1 — unreleased

### Fixed

- **Effect values:** the editor no longer asks the pedal for the values of an effect that is switched off. Such a request
  has crashed a pedal. It could happen when the request was still waiting while you changed presets with a footswitch, or
  switched the effect off, and after assigning a footswitch with unsaved changes. A late answer is no longer taken for another effect's values.
- **Gate:** when a preset's gate amount is outside the range the editor knows, the Reduction knob no longer keeps
  showing the previous preset's percentage. It shows the pedal's own value (for example "raw 82") with a note, and
  nothing changes on the pedal until you set a new amount. AI assistants get `null` for such an amount.
- **Knobs:** opening a value field and leaving it without typing never sends anything, whatever the pedal reports
  meanwhile. A knob that settles no longer puts its value back over a newer one from the pedal, and an edit still under
  way when another preset loads is dropped instead of landing on that preset. Until the new preset has been read, a
  knob doesn't move: it would start from the last preset's value. **Refresh** reads the same preset again and
  drops nothing.
- **Preset changes:** effect, capture, cab and bypass changes and Save stay with the preset they were made for. When the
  pedal goes to another preset first, they are dropped, and Save says that nothing was saved, or that it could not
  confirm the save when that had already gone out. **Save and switch**, **Save and assign** and **Save and reorder** stop
  as a whole when the pedal changes presets while the question is open. Until the new preset has been read, switches and
  pickers do nothing and say why; when its state never arrives, the editor says to press **Refresh**.
- **Save:** **Save and switch**, **Save and assign** and **Save and reorder** go on only when the pedal has confirmed
  the save. When it fails, is not confirmed or another save is running, the live sound stays and the editor says why.
  Save and Save as first wait until every edit on screen is on the pedal, switches included, also one made while they
  wait. When one did not arrive, nothing is saved until the pedal has been read again. Anything changed after the save
  went out, in the editor or on the pedal, keeps the editor on the preset instead of being lost, also an effect you had
  just switched in the editor and switch again on the pedal. Save as waits for
  the pedal's confirmation too. When none comes, the editor says so, sends nothing again and reads the list.
- **Tempo:** a tempo edit stays with the preset it was made for. Steps, taps, a drag or a typed value begun before the
  pedal goes to another preset are dropped instead of changing the new preset's tempo, also on the metronome's slider
  when it follows the preset. Return in a tempo field you didn't type into no longer sends what it showed. A step or a
  tap is no longer undone when the editor happens to read the same preset before it is written, and a tempo the pedal
  did not take is sent again when it is asked for again. Before NanOS 2.3, a step of the tempo trainer no longer takes
  the place of the preset's tempo. A tempo step or tap still waiting when you delete the current preset, or assign a
  footswitch with "Don't save", is written before that and never after it, so the pedal plays the tempo the editor shows.
  When it doesn't reach the pedal, nothing is deleted or assigned, and the editor says so. On NanOS 2.3, the first tempo
  after a preset change is no longer lost when the pedal's answer still told of a tempo screen closed meanwhile.
  AI assistants' `set_tempo` and `set_cab_mic` wait until the preset has been read, like the other edits.
- **Cab level and filters:** when the pedal doesn't report them (the cab is off, or plays straight from the library), the
  knobs show "?" instead of the last cab's values and don't turn from them. Click the "?" to type a value. A cab that is
  switched on, or another slot, is read before its knobs can be turned. With the same cab in two slots, the editor no longer
  takes the first of them for the one in use. AI assistants get `null` for unknown values and
  can't change an unknown level.
- **AI assistants:** `get_current_preset` and edits wait until a preset that is loading has been read, instead of using
  the last preset's amounts. An edit only goes to the preset the pedal was on when it was asked for, and when the pedal
  changes presets halfway, the assistant is told what was and was not sent.
- **Empty presets:** only a preset the pedal itself lists as empty counts as free. One that is called "Empty", or whose name
  can't be read, was offered by **Save as** without the overwrite warning and could not be deleted. The slot usage scan,
  the footswitch picker and AI assistants follow the same rule.
- **Preset list:** another answer from the pedal that came while the editor was reading the lists could replace all preset,
  capture and cab names with nothing. The lists are replaced only by a whole list now. Otherwise the old ones stay, and a
  message says that they could not be read. Save as checks the chosen preset again before it writes.
- **Moving, renaming, deleting and Save as:** the editor reads the preset list again after each of them, in the background.
  Until it has come, nothing that depends on it starts, and AI assistants are told that the list is not known. Before,
  Save as during a move could offer the place of the moved preset as free and save over it without a warning. A deleted
  preset is free only once the pedal lists it as empty. When the loaded preset itself is moved, Save waits until the pedal
  has said which number it has now; before, it could go to the old number, over another preset. While the rows can show an
  old order, a click, an arrow key, the filter and the footswitch strip load no preset: they wait for the list, and a
  preset that is another one by then has to be chosen again. Choosing something else meanwhile ends the wait.
- **Save as, once more into the same preset:** when the pedal did not answer the first time, its late answer is no longer taken
  for the next save. That one is confirmed by an answer of its own or by the name in the list; otherwise the editor says that
  it can't tell. A connection that is lost while the editor waits confirms nothing, and a save the pedal refused to take
  doesn't count as unanswered.
- **Answers that are not whole:** a state from the pedal that breaks off, or doesn't say which preset is loaded, no longer
  counts as preset 1 with all four footswitches on it, and lists that are never whole are not asked for without end.
- **Missing answers:** when an answer from the pedal never comes, **Refresh** still finds out which preset it is on, so Save
  works again. Effect values are not read on that connection any more; the editor says so now and offers **Connect again**.
  It offers the same when too much is missing to tell which preset is loaded. It keeps the connection when an edit did not
  reach the pedal and names it, and it waits for a save, a move, a delete or an assignment. An answer that breaks off is no
  longer mixed with the next one, which could make the wrong preset count as the loaded one.
- **Reconnecting:** nothing of the last connection is used on the next one, which may be another pedal or hold edits made on
  it meanwhile. Until the current preset has been read, the editor changes nothing on the pedal, also no preset. Save, Save
  as, Delete, Rename, reordering and footswitches wait for the lists as well, and AI assistants are told nothing before that.
  Save makes up no name for a preset whose name can't be read; before, it could write the last pedal's.
- **Footswitches:** when the pedal doesn't answer an assignment, the editor says that it could not be confirmed, reads the
  pedal again and tells which preset the footswitch loads. Until that is known, no old assignment is shown. When the
  connection is lost right after an assignment, a rename or a save went out, the editor no longer says that it wasn't sent,
  or that it worked: it says that it could not be confirmed.
- **Rename:** a preset counts as renamed only once the pedal has confirmed it. When the pedal refuses the name, or doesn't
  answer and the list read after it has another one, the editor and AI assistants say so. Before, they reported it as done.
- **Answers that don't name a preset:** after a rename, Save as, a delete or a move the pedal's preset list decides then. An
  answer for another preset no longer confirms a delete.
- **Slot usage:** only a complete scan says which slots are in use. After one that stopped early no slot is called free any
  more, also not in the question before a slot is overwritten. A scan interrupted by a lost connection leaves no result.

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
