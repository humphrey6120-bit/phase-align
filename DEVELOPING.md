# Phase Align · development

| File | |
|---|---|
| `manifest.json` | id `com.juanbru.phasealign`, version |
| `index.html` | the page and its styles |
| `logic.js` | DOM-free logic: GCC-PHAT alignment, correlation, phase per band, alignment and position plans |
| `main.js` | UI: track list, analysis, manual correction, clip moving, waveform view, tutorial |
| `strings.js`, `i18n.js` | UI texts in 7 languages |
| `fonts/` | Barlow and Barlow Condensed (SIL OFL 1.1) |
| `icon.png` | 1024 px icon, made from `icon.svg` |
| `vendor/luna.global.js` | `@uaudio/luna-builder-sdk` 3.1.3 |

```sh
npm install
npm test                 # tests, no LUNA needed
npx ua-builder serve     # http://localhost:8790/ (with LUNA running; reading audio only works inside LUNA)
npx ua-builder pack      # builds phase-align.lunaaddon
```

When bumping the version, also update `?v=` on the `<script>` tags in `index.html` (stops LUNA using a cached copy).

## Releasing a version

1. Bump `manifest.json`, `package.json` and `?v=` in `index.html`.
2. `npm test` and `npx ua-builder pack`.
3. `git commit`, `git tag -a vX.Y.Z`, `git push origin main vX.Y.Z`.
4. `gh release create vX.Y.Z phase-align.lunaaddon --title "Phase Align X.Y.Z" --notes "…"`. UA Universe serves the latest release, and its listing text comes from the README at that release's tag.

## Notes measured in LUNA 3.1.2

- `latency_offset` (track delay) is in ms; positive values delay the track exactly; **negative values are stored but do nothing**.
- A per-track `session.bounce` ignores the track delay; use a main-mix export to measure it.
- `Clip.move` has sub-sample precision (96e9 ticks per beat). LUNA silently clamps a clip moved before 0, so Phase Align checks first. Moves are not wrapped in `session.transaction` (a batch holds the pushes `clip.move` waits for).
- `clip.slip` fails when the clip already spans its whole source file (normal for recorded takes). To move a clip at 0 earlier, Phase Align first trims its end by the same amount and then slips (`AddOnLogic.slipEarlier`); `slipBack` undoes it. Not yet checked in a real LUNA: try it before a release.

## What is saved where

- **Preferences** (`mode`, `range`, `view`, `window`, `tol`, `speed`, `method`, `tab`, `tourSeen`, `lang`): `luna.storage.context('com.juanbru.phasealign')` (the SDK's new name for `luna.preferences.context`, same values), which LUNA keeps on disk whatever the add-on version, plus `localStorage` as a cache. On connect LUNA's values win; values found only in `localStorage` (versions up to 1.0.0) are copied to LUNA.
- **Work in a session**: `session.storage.context('com.juanbru.phasealign.session')`, record `work`, fields `refs`, `selected`, `undo` (last 50), `clipShift`, `slipped`. Saved with the session, not undoable. Nothing is written before it has been read (`workReady`).
- Keep these names and field formats across versions; if a format has to change, read the old one too.
