# Phase Align

Free. Lines up recorded tracks to a reference, to the sample, and fixes flipped polarity: drum mics (kick in and out, snare top and bottom, overheads to the snare) or a bass or guitar amp to its DI. It suggests the tracks and the reference; press Analyse and Apply (one undo step), or line a track up by hand with the POSITION knob while both waveforms overlap.

![Phase Align in LUNA: the tracks with their correlation and state, the overlaid waveforms of the selected track and its reference, and the manual POSITION knob](.github/screenshots/phase-align.png)

### What it does

- **Analyses the recorded audio** of every track (the loudest section of the song) against a reference track and measures the time offset, to the sample, and the polarity.
- **Checks every measurement in other parts of the song** and marks how far to trust it: reliable, acceptable (**≈**, check it by ear) or doubtful (**?**). Doubtful tracks aren't ticked for correction, and room and distant mics (room, amb, far, hall…) aren't either, because their delay is usually part of the sound. You can always tick them yourself.
- **Shows every track at once**, in one list or grouped by bus: correlation, offset and state (**In phase**, **Partial**, **Out of phase**, **Inverted** or **Unrelated**). The state tells you how close each track is to *its own* best point: two different mics (kick in and out, snare top and bottom) never reach +1, so Phase Align also shows the "max. possible" for each pair.
- **Corrects it** in three modes: **Warn** (only shows, changes nothing), **Gradual** (0.1 ms steps you can hear) or **Automatic** (in one go), always after showing you the list of changes.
- **Manual correction, like a phase alignment box**: a **POSITION** knob moves the track up to 30 ms earlier or later than the reference, fine buttons move it by 0.1 ms or by one sample, a polarity (Ø) button, "To optimum" and "No shift". The correlation updates live as you turn it.
- **Overlaid waveforms**: the reference (amber) and the track (green) around the strongest hit, moving as you turn the knob. When they're aligned, one sits on top of the other. A second tab shows the phase per frequency and per band.
- **Two ways to correct**:
  - **Track delay** (default): nothing moves on the timeline. LUNA's track delay can't be negative, so to move a track earlier Phase Align delays the reference and the rest of the group instead.
  - **Move clips** (optional, asks for confirmation): corrects every clip of the track, to the sample, earlier or later. When the file has audio to spare, the audio slides inside the clip and the clip's edges stay put; otherwise the clip moves. A clip at the very start of the session that has to go earlier stays where it is: its audio is moved earlier inside the clip and its end is trimmed. Either way it is one undo step.
- **Kick + bass in mono, low end only** (new in 1.2): pick two tracks (kick and bass, or two kick mics or layers) and Phase Align sums them in mono below 150 Hz. It shows, hit by hit, whether they add up or cancel, and how the low end changes if you invert or move the second track. If there is one stable fix, one click applies it. If every note clashes differently (a played bass against a kick usually does), it says so: moving the track won't fix that, and the next steps are deciding which part leads and, if needed, a gentle sidechain. The order is: polarity and timing first, then roles, then sidechain.
- **Remembers your work**: your preferences are kept in LUNA's own preferences, and each session keeps its references, ticked tracks, Phase Align's Undo history and clip moves inside the session. Updating Phase Align, closing its window or opening the session on another computer doesn't lose them.
- **Built-in tutorial** (the **?** button): ten steps in the order you use it, highlighting each part of the window.

### How to use it

1. Open your session in LUNA and open **Phase Align** from **Add Ons > Windows**.
2. Choose **Gradual** or **Automatic** (Warn only shows).
3. Press **Analyse**.
4. Pick the **reference**. On a drum kit, work in pairs: BD IN with BD OUT, snare top with snare bottom, overheads with the snare, rooms with the overheads.
5. Tick the tracks you want to correct and press **Apply to selected**, or click a track and use the **POSITION** knob while you listen.

Every change can be undone with Phase Align's **Undo** button or with Cmd+Z in LUNA (one step). Right after applying, **BEFORE | AFTER** lets you compare.

### What's new

**1.3.0**
- **Suggests the tracks and the reference for you.** With drums in the session, it proposes the drum tracks against the snare top (or the snare, or a mono overhead); with no drums, the amp and cab mics against their DI. Room mics are still measured but not ticked.
- **One undo step for everything.** A correction is a single «Phase Align» step in LUNA's undo history, also with **Move clips**: Cmd+Z puts the whole set back at once.
- **Before / After.** Right after applying, BEFORE | AFTER lets you hear the session without and with the correction, using LUNA's own undo and redo, while it is still the last thing you did.
- **Clip by clip, edits kept in place.** With **Move clips**, every clip of the track's active playlist is corrected: when the file has audio to spare, the audio slides inside the clip and its edges, cuts and fades stay where they were; otherwise the clip moves.
- **Faster analysis on long sessions.** It reads from each file only the seconds it compares, instead of the whole file (when LUNA serves partial reads; otherwise it reads the file as before).

**1.2.5**
- Listed under Editing as well as Mixing & Mastering, and a shorter description. No change in how it works.

**1.2.4**
- Version number fix so UA Universe picks up the latest release. No change in how it works.

**1.2.1**
- Built with the LUNA Builder SDK 3.1.3, for LUNA 3.1.3. No change in how it works.

**1.2.0**
- Every measurement is checked in other parts of the song and marked reliable, acceptable or doubtful.
- Room and distant mics aren't ticked for correction automatically.
- Kick + bass in mono, low end only.
- Your work is saved in the session.

### Installing

Download **`phase-align.lunaaddon`** from the [latest release](https://github.com/humphrey6120-bit/phase-align/releases/latest) and double-click it; LUNA asks to add it. Open it from **Add Ons > Windows > Phase Align**. Requires LUNA 3.1.2 or later.

### Languages

Español, English, Català, Français, Deutsch, Italiano and Português (selector at the top right). The Catalan, French, German, Italian and Portuguese translations have not yet been reviewed by native speakers.

### Limitations

- **Recorded audio only**: LUNA add-ons can't hear live input, so Phase Align works on what's already recorded. It's a mixing tool.
- **Delay and polarity only**: it can't rotate phase per frequency (that needs audio processing). The per-band phase is informational.
- **Track delay can't move a track earlier** in LUNA (negative values have no effect; measured in LUNA 3.1.2). Phase Align works around it by delaying the reference and the group, or use **Move clips**.
- **Move clips**: a clip at the start of the session can only be moved earlier by less than its own length.
- Offsets found right at the edge of the search range are treated as unreliable and are not corrected.
- Mics that pick up different things (kick vs. overheads) correlate weakly; choose a reference that hears the same source.
- **Kick + bass** looks at the loudest 30 s where both tracks play, and measures the audio files (before plugins). Plugins that shift phase (EQs, amp simulators) can change the result: listen in mono to confirm.

---

## Licence

Phase Align is released under the **Apache License 2.0** (see `LICENSE` and `NOTICE`).
It includes Universal Audio's `@uaudio/luna-builder-sdk`, also Apache 2.0 (see `vendor/LICENSE` and `vendor/NOTICE`), and the Barlow fonts under the SIL Open Font License 1.1 (see `fonts/OFL.txt`).

For development, see [DEVELOPING.md](DEVELOPING.md).

© 2026 Juan Bru
