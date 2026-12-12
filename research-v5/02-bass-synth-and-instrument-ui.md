# 02 — Bass synth & instrument UI

Snapshot of `origin/main` @ `9c6cb17`. The Bass voice, its per-instrument
control surface, the guest-side cue approximation, and the Auto Bass
generator that writes bass lines into the shared loop.

## 1. The Bass voice (`src/audio/synth.js`, 2917 lines)

- Bass is **mono by rule**: in `resolveGesture` a bass touch always resolves
  to a single scale degree — no chord modes (`mode: 'single'` is forced
  guest-side too; the Notes/Chords selector hides while Bass is selected).
- `defaultOctaves().bass = 2` → home register C2; README documents bass
  sounding ~2 octaves below the other instruments by default.
- `MODE_VELOCITY` has no bass entry → velocity factor 1.0.
- `BASS_PARTIALS` — a 12-partial phase-coherent stack for the full voice.
- `BASS_VOICE_FULL` = `MonoSynth` with custom partials:
  - envelope **A 0.014 / D 0.22 / S 0.72 / R 0.18**
  - lowpass **−12 dB/oct, Q 1.1**
  - filter envelope **260 Hz base, ×1.8 octaves**
  - **portamento 0.028 s**, volume −1
- `BASS_VOICE_LITE` = plain `Synth` with the same osc/envelope and
  portamento — the filter section is simply absent.
- `createMonoVoice` does floorTime + lastAttack nudging; the lead track
  (`#bassNotes`/`#bassLead`, `bassResumeId`) implements covered-note resume.
  Note: the pad's mono-lead path **retriggers** rather than glides on x-axis
  moves ("this node does not glide") — glide only lives inside the
  portamento constant of a held voice.
- `TouchSynth` pools (full/lite): pad 16/8, organ 16/8, kalimba 8/5,
  synth 12/6; bass is a single mono voice, not pooled.

## 2. Per-instrument FX (`src/audio/effects.js`)

- `INSTRUMENT_FX.bass = [drive 'Dist', cutoff 'Cut']` — two sliders.
- `defaultFxState.bass = { drive: 0, cutoff: 0.62 }` — Cut starts at 62%.
- Lite: `instrumentFxSpecs`/`drumFxSpecs` return `[]`, so no FX chips or
  sliders exist at all; in **soft-lite** (runtime toggle on a full session)
  only the bass **cutoff** lowpass stays live — everything else mutes in
  place (nodes stay built for instant return).

## 3. Guest cue approximation (`src/audio/cue-synth.js`)

The guest's private-practice micro-synth flattens every instrument to
one-osc-per-voice:

```js
bass: { wave: 'triangle', type: 'triangle', lp: 350, attack: 0.012, release: 0.11 }
```

12 permanent Osc→LP→Gain voices; steal order free → oldest loop → oldest
live; loop notes get `gainMul 0.45`. Full details in digest 03 §5.

## 4. Auto Bass (`src/audio/auto-bass.js`, 1029 lines)

Layered pipeline that turns the live session into a bass line:

1. **Harmony** — `detectChord` over metric-weighted windows → Viterbi
   chord-span smoothing (`spans` = `{from,to,chord}`); `TEMPLATES`/`TRIADS`
   score against the notes everyone plays.
2. **Rhythm profile** — `extractRhythmFeatures` computes **16 normalized
   features** off the live drum grid + BPM (activity, kick_dens, four_reg,
   bb_24/bb_half/bb_2step, snare_tres, k_sync, jers_k, hat_tres, off_hat,
   ghost_16, hat_16, trip_rate, bpm_norm, fast_ghost). Gaussian RBF
   (σ = 0.75) blends against 8 preset centroids (`PRESET_BPM` fills the BPM
   feature for preset reference grids) → continuous `PRESET_PARAMS`
   (kickLock, offbeatPump, sustainCap, staccato, slideProb, snareDodge,
   ghostProb, heavy808). Overrides: Dembow-tresillo → `dembow`;
   activity ≤ 0.12 → `chill`.
3. **Groove deck** — `VARIANT_DECK = [root, bounce, walk, sync, deep]`,
   indexed by `rollIndex` (each Auto tap cycles). heavy808 ≥ 0.5 switches
   the variants into 808 behaviour (sustains, syncopated `ACCENT_808`
   spots, thinner walks).
4. **`generateBassLine`** — slot mask first (span boundaries planted as
   roots *before* variants run; kick-locked hits, openhat fifths, triplet
   chords, snare-dodged hits), then variant passes, then ghost approaches
   at `ghostProb` (budgeted on heavy kits, off in walk). Two-pass voicing:
   anchors resolved against a register window `low = max(24, bassHome())`
   → `high = min(home+14, 60)` pulled toward home by `anchorReg` memory;
   odd-16th approaches aim at the *final* midi of the next anchor,
   diatonic only (1–2 semitones, never chromatic).
5. **Output** — `{step, duration, x, y, degree}` events; **degree, never
   midi**, so generated strips transpose with session key exactly like
   recorded ones. `y` = 0.9 on quarter steps / 0.55 off. Durations breathe
   with `sustainCap`/`staccato`, stretch with heavy808, never cross the
   next attack. Non-enumerable `.meta = { style, variant }` rides along.
   `bassOctave` for degree resolution uses the player's *raw* octave so a
   moved slider can't shift the line.

UI: `#btn-auto-bass` lives inside the bass inst-card (disabled until the
recorder has enough harmony to read).

## 5. Instrument card UI

Markup (`index.html`, host `#instrument-cards` / guest `#controller-cards`):

```
.inst-card[data-card=pad|bass|organ|kalimba|synth]
  .chip.inst-card__pick          (instrument select)
  .mix-flags.inst-card__mix      (S / M — host cards only)
  .inst-ctl[data-ctl=…]          (inline sliders, filled at runtime)
  .btn.inst-card__more           ("More" — opens the instrument sheet)
  #btn-auto-bass                 (bass card only, host)
```

- Only the **selected** card renders visible — `.inst-cards` shows one card
  at a time (`is-on`); the 5-chip row above picks it. Host cards carry S/M
  mix flags (S/M exclusivity from `3cda915`); guest cards don't.
- `.inst-ctl` gets `buildGuestRows(target)` — Octave slider (`Oct · n`,
  1–6, `{octave:{instrument,value}}` throttled control) + the instrument's
  FX sliders; `compact` labels in the narrow card. In the coarse-landscape
  rail `.inst-ctl` is hidden → the "More" button opens the sheet instead.
- Selected card tint: `--inst` color at 30% fill; per-instrument hue via
  `INSTRUMENT_COLORS` (bass = warm red/orange swatch, visible in shot 06).

Measured geometry (CSS px):

| viewport | `.inst-card[data-card=bass]` | bass `.inst-ctl` | notes |
|---|---|---|---|
| host 1366×800 | 579×308 @ (777,392) | 557×198 (4 sliders: Vol/Oct/Dist/Cut) | Auto row 557×40; More hidden |
| host 390×844 | 370×308 @ (10,872) | 348×198 | Auto 348×40; below fold |
| host 844×390 landscape | 216×116 @ (610,319) | hidden | More 94×52 + Auto 94×52 side-by-side |
| guest 390×844 (cue) | 366×220 @ (12,919) | 344×198 | no S/M, no Auto |

## 6. Bass-relevant wire contract

- `{octave:{instrument:'bass',value}}` — continuous control, throttled.
- `{effect:{instrument:'bass',key:'drive'|'cutoff',value}}` — same channel.
- Bass events in the loop are degree-relative `{step,degree,x,y,mode}`
  with `mode:'single'`; `instrument:'bass'` tags the lane.
- Codec carries `octaves.bass` + `effects.bass{drive,cutoff}`; nothing
  bass-specific in the header fields — a new bass UI mostly rides the
  existing continuous-control path.

## 7. Gotchas for a redesign

- Bass can't chord — any UI offering chord extensions on bass is dead UI
  (the app hides Notes/Chords deliberately).
- Generated bass is degree-stored; if a redesign ever stores midi, loops
  stop transposing with session key.
- `.inst-ctl` is the only always-visible control surface — in landscape
  it's dropped entirely; a new bass panel must have a "More"-equivalent
  overflow path or it disappears on 844×390-class screens.
- The Auto button lives *inside* the bass card — moving the card moves the
  feature entry point.
