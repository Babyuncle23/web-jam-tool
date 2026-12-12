# 01 — Drums & audio assets

Snapshot of `origin/main` @ `9c6cb17` (branch `main`). Read-only digest of the
drum machine, its sample/synth voices, the sequencer UI, and how drum state
moves between host, guests, codec and export.

## 1. Where the drums live

| File | Lines | Role |
|---|---:|---|
| `src/audio/drums.js` | 783 | Voice engine: tracks, presets, sample loader, synth fallbacks, choke/pitch |
| `src/ui/drum-grid.js` | 410 | Canvas/DOM sequencer grid renderer (zoom, pan, triplet cells) |
| `src/audio/effects.js` | 1123 | `DRUM_FX`, `createDrumBus` (per-kit bus chain), lite baking |
| `src/audio/auto-bass.js` | 1029 | Reads the live grid to profile groove for Auto Bass (see digest 02) |
| `src/views/host.js` | 5615 | Drum sheet wiring, `drumsPayload`/`publishDrums`, preset picking |
| `src/views/controller.js` | 2747 | Guest drum sheet mirror + optimistic `drumSet` writes |
| `src/state/session-codec.js` | 627 | `drumSteps/drumPreset/drumRepeat/drumPitch` + sparse cell encoding |
| `src/audio/export-loop.js` | 494 | MIDI/WAV/MP3 export incl. `DRUM_NOTES` map |

## 2. Voice model (`drums.js`)

- `TRACKS` — 8 voices in two banks:
  - **main**: `kick` (bd), `snare` (sr), `hat` (hh), `clap` (cp)
  - **extra**: `openhat` (oh), `tom` (tm), `cowbell` (cb), `rimshot` (rs)
- Grid: `STEPS = 32` default; UI offers 16 / 32 / 64 (`DRUM_STEPS_MAX = 64`,
  `PRESET_STEPS = 16`). Preset patterns of 16 steps are tiled across the loop
  by `tileCells()` (span-aware for 32-step presets).
- Each track keeps `SLOTS_PER_TRACK` pooled raw `AudioBufferSourceNode`s —
  retriggering allocates a slot, no node churn per hit.
- **Choke**: 8 ms (`CHOKE_SECONDS`) via `cancelAndHoldAtTime` — retriggering a
  voice cross-fades out the previous hit instead of clicking.
- **Pitch**: `setPitch` clamps ±12 semitones. Samples use `playbackRate`;
  synth fallbacks transpose their oscillator.

### Sample loading

- No drum samples ship in the repo. `SAMPLE_URLS` points at the **Fischer
  TR-808 kit** on jsDelivr (`open-drums` GitHub repo path — the `@version`
  npm URL form 400s). `SAMPLE_GAIN` trims per-voice level.
- `LOAD_TIMEOUT_MS = 4000`; on timeout/miss the track falls back to a synth
  voice. `#drum-source` pill in the host topbar reports the outcome
  (observed live: `drums: TR-808 samples`).
- Per-track synth fallbacks exist with fixed trigger notes (kick C1,
  hat G5, tom B2, …) so the machine still makes sound fully offline/CDN-down.

### Local `samples/` (sampler, not the kit)

11 meme pads, ~2.09 MB total — one-shots (BRUH, FAH, BOOM, WOW, MEOW, BARK,
BONK, PEANUT, OMG) + tempo-locked SCR-105 scratch and `boom-bap-90bpm.wav`
(~1.88 MB, the "BEAT" gate pad). These belong to the sampler, not the drum
grid, and are excluded from commercial-safe export unless `includeSamples`
is set (see §7).

## 3. Presets (`DRUM_PRESETS`)

8 presets; `span`/`repeat` default to 16/1 unless noted:

| id | label | span | repeat | pattern notes |
|---|---|---:|---:|---|
| `four` | Four | 16 | — | kick 0/4/8/12, snare 4/12, hat 8ths |
| `break` | Break | 16 | — | kick 0/3/10, snare 4/12, hat 2/6/8/10/14, clap 4 (default preset) |
| `offbeat` | Offbeat | 16 | — | kick 0/8, snare 4/12, hat offbeats, openhat 6/14, tom 10 |
| `drill` | Drill | 32 | 2 | UK drill: tresillo hats + `{s:15,d:3}`/`{s:31,d:3}` triplet rolls, snare on 8/24/30, kicks staggered, rimshot answers |
| `dnb` | DnB | 16 | — | kick 0 only, snare 4/10, ghost notes borrowed onto clap lane, hats 8ths |
| `jersey` | Jersey Club | 32 | 2 | kicks 0/4/8/11 + 16/20/24/27/30, nothing else |
| `trap` | Trap | 32 | 2 | kick 0/10/16/26/30, snare 8/24, hat bar 1 = 8ths + rolls, bar 2 = 16ths + rolls |
| `clear` | Empty | 16 | — | all lanes empty |

`{ s, d: 3 }` cells are triplet rolls — three hits inside one step. Presets
with `repeat` (`drill`, `jersey`, `trap`) apply `preset.repeat ?? 1` on pick
(`pickDrumPreset` in `host.js`).

### Repeat mode

`repeatSpanSteps(mode, length)` → `bars*16` when the span is a strict prefix
of the loop, else 0. `repeatTargets()` fans a write across the whole
mod-span class — that's what makes "1 bar" copy bar 1 into every bar.

## 4. Sequencer UI

Host sheet `#host-drums-sheet` (`fx-sheet fx-sheet--stage`, full-stage):
`stage-head` (S/M flags, Play transport, Done), preset row `#drum-presets`,
`tempo-pill` (− / "120 BPM" / +; value opens the tempo sheet),
`Advanced` checkbox revealing `#host-drum-adv`:

- **Loop**: 1 bar / 2 bars / 4 bars (16/32/64; "hold a longer size to copy the bars")
- **Add**: Single / Triplet write mode
- **Repeat**: Off / 1 bar / 2 bars
- **Drum pitch** slider −12…+12 st (`#host-drum-pitch`)
- `#host-drum-fx` — drum-bus FX sliders (Cutoff; see §6)
- `#sequencer` grid + hints ("Tap a cell to write. Drag to move around, pinch or Ctrl+scroll to zoom.")

Guest mirror `#controller-drums-sheet` duplicates the same structure with
`controller-` prefixed ids, plus a compact preset row
(`#controller-drum-presets-main`) inside `#sec-guest-drums` on the main
screen. The collapsed rail sections (`#sec-drums`, `#sec-guest-drums`) show
a preset row, S/M flags and an "Edit drums" button.

Measured geometry (CSS px, this session):

| viewport | element | rect |
|---|---|---|
| 1366×800 host | `#sequencer` | 1350×504 @ (8,288); 9 `.seq-row`s × 1346×48 |
| 1366×800 host | `#host-drums-sheet .fx-sheet__card` | full-stage 1366×800 |
| 1366×800 host | `#sec-drums` (rail) | 599×251 @ (767,711); presets 579×110 |
| 390×844 host | `#sec-drums` | 390×251 @ y=1190 (below fold); presets 370×110 |
| 844×390 landscape host | `#sec-drums` | 236×372 in right rail; presets 216×226 |
| 390×844 guest | `#sec-guest-drums` | 366×255 @ y=1149; presets 366×110 |

## 5. Drum bus & Lite (`effects.js`)

- `DRUM_FX = [cutoff]` — a single Cut slider. `defaultFxState.drums = {cutoff: 0}`.
- `createDrumBus` chain (full):
  `input → highshelf "air" (+1.5 dB @ 3 kHz) → lowpass (14 kHz open → 4.2 kHz
  → 900 Hz by Cut) → makeup (0.93 × baked drive-wet 0.4 + room 0.17) →
  audible → output`
- Distortion and room convolver were removed from *both* modes — waveshaper
  and convolver are the expensive nodes; their contributions are baked into
  the fixed air-shelf + makeup gain (tuned via
  `scripts/balance/drum-lite-check.mjs`). Old snapshots carrying `drums.room`
  are absorbed by `apply[id]?.()`.
- TR-808 WAVs load identically in lite — the kit sounds the same.
- `INSTRUMENT_FX.drums` doesn't exist; drums are the one voice routed
  through a dedicated bus rather than the instrument-FX spec table.

## 6. Sync & codec

- Host → wire: `drumsPayload()` =
  `{ steps, preset, repeat, pitch, gridFmt: 'str', grid }` where each lane
  is a string of `'0'|'1'|'3'` chars (3 = triplet). `publishDrums()`
  → `broadcastState({drums})` with 60 ms debounce.
- Guest → host: optimistic `applyGuestDrumCell` + `pendingDrumWrites`
  flushed as discrete `{drumSet:[…]}` controls (reliable emit, not
  volatile). `{drumRepeat}` and `{drumPitch}` ride the control channel;
  `drumPitch` is in `CONTINUOUS_CONTROL_KEYS` (throttled ~25 ms
  `CONTROL_THROTTLE_MS`, volatile OK). `applyHostDrums` adopts broadcasts.
- Codec: `drumSteps`, `drumPreset`, `drumRepeat`, `drumPitch` fields +
  sparse per-lane cell arrays — `[i+1]` = on, `[-(i+1)]` = triplet-on.
  (Commit `ad73e96` fixed a sparse-grid codec corruption + a
  hydrate-before-audio pitch loss.)

## 7. Export (`export-loop.js`)

- `DRUM_NOTES` maps kit voices to GM notes for MIDI (PPQ 480) export.
- WAV/MP3 render offline through the same bus; sampler pads only render
  when `includeSamples` is true — the meme sounds aren't cleared for
  commercial use, so exported loops silently drop them by default.
- `exportFile` prefers the mobile share sheet, then `postDownload`
  (server-mediated `.doggo.json`-style download), then a blob-URL fallback.

## 8. Constraints that matter for a redesign

- The grid is the single source of truth for drums *and* for Auto Bass's
  groove analysis — any new drum UI must keep writing the same cell shape
  (`{on, division}`) or `analyzeRhythmProfile` breaks.
- 4 voices are "extra" bank — the sequencer shows all 8 rows but the
  compact preset row on the main screen only surfaces main-bank identity.
- `drumPitch` is session-global (one slider retunes every voice) — there is
  no per-track pitch, velocity, or swing field in the wire format.
- All drum writes are session state, so a drum-grid redesign must keep the
  `{drumSet}` / `{drums}` patch contract or version the codec (`v1`).
