# 03 — New 6th instrument `808` (5 procedural PeriodicWave timbres)

Research target: add an instrument `808` with 5 procedural timbres — **Sub / Spinz / Drill / Phonk / Pluck** — built from `PeriodicWave` partial stacks, with detune pitch-drop on attack and `legatoGlide` for the Drill variant, reaching **every engine parity** (full Tone voices, native-synth lite backend, pads, buses, UI, codec, export, export render, auto-bass detector) **while `Bass` stays untouched**.

## 1. The complete 5-instrument assumption registry

Everything below hardcodes the 5 ids `{pad, bass, organ, kalimba, synth}` — each is an insertion point for `808`.

### synth.js (`src/audio/synth.js`, 3327 lines)

| What | Where (approx) | Note |
|---|---|---|
| `INSTRUMENTS` (id,label,icon) | ~line 40-56 | `INSTRUMENT_IDS = INSTRUMENTS.map(id)` derives from it — append `'808'` at END: session-codec stores instruments by **tuple index**, inserting mid-array corrupts old docs |
| `INSTRUMENT_COLORS` | ~59 | + `sampler`; `808` needs a color (CSS `--inst` var too) |
| `normalizeInstrument` | 272 | whitelist → 'pad' fallback — auto-covered |
| `storedInstrument` | 282 | maps note→instrument id |
| `defaultOctaves()` | — | bass −1, others +1/0 → 808 wants −1..0 (sub lives low) |
| `MODE_VELOCITY` | — | per-mode velocity map; 808 probably `single`-only? or chords allowed |
| `BASS_PARTIALS` | — | 12-partial PeriodicWave stack — the **precedent pattern** for procedural timbres |
| `BASS_VOICE_FULL/LITE` volume −6.5 | — | separate voice consts for 808 |
| `TouchSynth` voice construction | — | `createPooledVoice`/`createMonoVoice` calls per instrument |
| Voice pools | — | full `{pad:16,organ:16,kalimba:8,synth:12}` / lite `{8,8,5,6}` → add `808` pool (mono ⇒ tiny) |
| `#bassNotes`/`#bassLead` mono stack | — | bass's monophonic voice management — 808 needs its own parallel stack (do NOT share: bass must stay untouched) |
| Lease ids `loop:`/`preview:`/`{player}:{pointer}` | — | lease routing is id-agnostic ✓ |
| `soundingNotes()` | — | feeds auto-bass `live:` rows |
| `instrumentHomeMidi(root, octave)` | — | bass register home |
| `pitchChoice`/`padScaleColumns`/`extensionFromY`/`resolveGesture`/`padNoteMarks` | — | pad geometry exports — instrument-agnostic ✓ |
| `PerformanceRecorder.addNote` | 2853 | `{step,x,y,instrument,mode,direction,degree,midi,sample,duration}` — instrument-agnostic ✓ |

### effects.js (`src/audio/effects.js`, 1152 lines)

- `INSTRUMENT_FX[instrument]` — slider specs per instrument; `808` wants its own FX list (e.g. Drive/Cut/Glide/Decay? — task's timbres could also ride here as a "Timbre" selector).
- `defaultLevels()` `{pad:0.6, bass:0.8, organ:0.88, kalimba:0.88, synth:0.88}` → add `808` (recommend ~0.75 — see mix file: headroom is ≈0).
- `createInstrumentBus(Tone)` — inputs keyed per instrument (`bus.setLevel(id, v)`; mix-probe loops `defaultLevels` keys); add `808` input + makeup.
- Lite `reducedFx` path — instruments dry; `808` needs its lite handling (probably keeps cutoff only like bass).
- Silence gates are per-FX-node — new FX node must gate.

### native-synth.js (`src/audio/native-synth.js`, 709 lines)

- `PROFILES` per instrument — add `808` profile (`gain`, `portamento` precedent on bass).
- `createNativeVoices(tone, inputs, poly)` — same voice interface; PeriodicWaves cached in `WeakMap<context,…>` — **the exact cache pattern the task asks for** (per-context procedural waves, no per-voice rebuild).
- `fadeFor(freq)` 12–35 ms choke fades — reuse for 808 releases.

### host.js (`src/views/host.js`)

- `MIX_VOICES = ['pad','bass','organ','kalimba','synth','drums']` (1223) → append `'808'` — drives solo/mute/mix-flags.
- `ROLL_VIEWS = [...INSTRUMENT_IDS, SAMPLER_INSTRUMENT]` (2241) — auto.
- `pickInstrument`/`cycleInstrument` (2266-2287) — auto via INSTRUMENT_IDS.
- `state.levels/octaves/effects/mute/solo` map tables — codec+defaults flow through.
- `paintInstruments`, `renderInstCtl`, `inst-card__auto` — `#btn-auto-bass` is bass-card-only; decide whether 808 gets Auto too (task: audit says auto-bass can target 808 for heavy kits — see 05 file).
- `state.instrument` + `state.fxFor` — fine.
- `audible` set for auto-bass (2346): `INSTRUMENT_IDS.filter(!mute && solo)` — 808 joins automatically; **detector must skip '808' like 'bass'** (auto-bass.js skips `inst==='bass'` explicitly — add `'808'`).
- `bassHome`/`instrumentHomeMidi` for 808 octave mapping.

### controller.js

- `INSTRUMENT_IDS` imports (line 8) — auto.
- `ROLL_VIEWS` (2356), `cycleInstrument` (2416) — auto.
- `#controller-instruments`/`#controller-cards` HTML — new chip+card (index.html 608-645).
- Pad modes: `MODE_VELOCITY` per mode; fx lane throttle (1699-1763) unchanged.
- Cue: `cue-synth.js` plays guest notes through a minimal synth — add 808 profile or map 808→bass cue (cheap fallback).

### index.html

- `#instrument-row` chip strip (204-209): add chip `<button class="chip has-swatch" data-instrument="808">808</button>`.
- `.inst-card[data-card='808']` block (211-262): pick + mix-flags + ctl + more (+ optional auto) + `--inst` color in style.css (4272-4276 palette).
- Controller mirror (608-645): same additions.
- `#host-drums-sheet`/`#controller-drums-sheet` unaffected (808 is a melodic instrument, not a drum track).

### style.css

- `.inst-chips` flex row handles 6 chips automatically (flex 1 1 0) — measured budgets below.
- `.inst-card[data-card='808'] { --inst: #… }` (4272-4276) — pick a distinct hue (808s read as orange/red; bass is #c4512c — choose pink/magenta or purple).
- `@media (max-width:360px)` label-drop already covers icon-only small screens.

### session-codec.js

- `TUPLE_INSTRUMENTS = [...INSTRUMENT_IDS, SAMPLER_INSTRUMENT]` — **append order critical**; 808 lands index 5 (sampler stays 6) if appended at end of INSTRUMENTS. Old docs (indices 0-4 + 5=sampler) decode fine.
- `MIX_VOICE_IDS` literal copy (45) → add '808'.
- `sanitizeMapTable` over INSTRUMENT_IDS for octaves/levels → auto once defaults exist.
- `sanitizeDrums`/`sparseDrums` — drums unchanged.
- Notes `{instrument:'808', mode, degree/midi, step, endStep}` — flows through existing sanitize (instrument validated against INSTRUMENT_IDS at ~198).

### export-loop.js

- `INSTRUMENT_CHANNEL` (26-32): add `808: 5` (GM channel 6; drums stay ch-10).
- `buildLoopMidi` maps via `normalizeInstrument` — auto.
- `renderLoopAudio`: creates `new TouchSynth(engine, bus)` + `bus.setLevel(id, lvl)` over `defaultLevels` keys — auto once defaults include 808.

### auto-bass.js

- `ROLE_PRIOR {pad,organ,synth,kalimba}` — add `808: ~0.0`? and **skip '808' in detector** alongside `bass`/`SAMPLER_INSTRUMENT` (lines ~274, 373).
- `instrument === 'bass'` special-cases in generator — task could later let Auto target '808' for heavy808 styles (drill/trap `heavy808:1` already exists in PRESET_PARAMS — see 05 file).

### socket/protocol

- `control-slot.js` `ROUTING_FIELDS`/`CONTINUOUS_CONTROL_KEYS` — check whether fx sliders key by instrument name (`effects:{inst}:{fx}`); new instrument flows through string keys automatically. `bpmPreview` alias exists — nothing instrument-specific.
- `sendControlThrottled` slots keyed by control object fields — new instrument slider = new slot string, automatic.

## 2. Sound design — PeriodicWave timbres

Precedents in code: `BASS_PARTIALS` (12-partial stack for bass), native-synth `WeakMap<context,PeriodicWave>` cache. Proposal:

| Timbre | Partial recipe (sketch) | Envelope | Character |
|---|---|---|---|
| Sub | fundamental + 2nd at −24 dB, faint 3rd | sustained, ~1s+ | clean sine-ish 808 sub |
| Spinz | fund + 2nd −18, 4th −30 | medium | brighter "spinz" knock-sub |
| Drill | fund + oct + slight 5th | sustained + **legatoGlide** | sliding UK-drill sub |
| Phonk | fund + 3rd −20 + noise-ish high partials | punchy mid | cowbell-adjacent phonk bass |
| Pluck | fund + 3-5 harmonics decaying | short percussive | 808 pluck/mallet |

Implementation points:
- `Tone.Oscillator({type:'custom', partials:[…]})` or `context.createPeriodicWave(real, imag)` → reuse `BASS_PARTIALS` factory shape; cache waves per (timbre, context) in WeakMap — mirrors native-synth.
- **Detune pitch-drop**: attack ramps `osc.detune` or frequency from e.g. +x semitones → 0 over ~40-120 ms (the 808 "drop"); implement inside the voice's attack (envelope on detune param), per timbre amount/curve; Synth.js voices already build envelopes — extend voice spec with `drop:{semi, time}`.
- **legatoGlide**: Drill variant — mono voice, portamento between successive notes: when `#lead` active and next note attacks, glide `detune`/`frequency` with `exponentialRampTo` over ~60-200 ms instead of re-attacking (no envelope retrigger). Native-synth `PROFILES.bass.portamento` is the working precedent.
- Timbre selection: simplest — an FX-row slider/select on the 808 card (`INSTRUMENT_FX['808']` spec, e.g. discrete `timbre` 0-4) stored in `state.effects['808'].timbre` → routes voice creation; alt: separate "mode" on the pad. Discrete select via chips is more consistent with kit/preset UX than a continuous slider.

## 3. Voice topology recommendation

- 808 is **monophonic** (slides need one voice; sub stacking causes mud): `createMonoVoice`-style, own `#eightNotes`/`#eightLead` stack parallel to `#bassNotes` (leave bass stack untouched as required).
- Pool: `{808: 1}` full / `1` lite (mono) or 2 for release overlap; slides cross-fade into the new pitch instead of polyphony.
- Modes: `single` only (chords off — sub chords are mud; pad geometry `mode:'single'` forces). MODE_VELOCITY entry `single` only.

## 4. Measured UI budget (live DOM, this repo)

`.inst-chips` = `display:flex; gap:6px` with `flex:1 1 0` chips, `min-height:44px`, `--tap:52px` global.

| Viewport | row W | 5 chips today | 6 chips projected | labels |
|---|---|---|---|---|
| 320×568 (coarse) | 300 | 55.2×46 | **~45.2×46** | hidden already (≤360px media) → icon-only, still ≥44px tap ✓ |
| 390×844 (coarse) | 370 | 69.2×62.3 | **~56.7×62** | shown; "Kalimba" ellipsizes at ~57px — expect truncation or drop threshold adjustment |
| 844×390 landscape coarse rail | 216.2 | 38.4×46 | **~31×46** | hidden; **below 44px tap floor** — 16px icon + padding still fits but cramped; rail is 253px total |
| 1366×800 desktop | 578.7 | 110.9×62.3 | **~91.5×62** | fine |

Bass card today: S/M chips, Vol/Oct/Dist/Cut 4 sliders, Auto (348px w on mobile). Card is `flex-wrap` — a 5th ctl row (Timbre) fits same width.
Landscape rail: card shrinks to 216×116 — `inst-ctl` hidden there already (`moreShown:true`), sliders move to a popover ("More" pattern) — the timbre selector should live behind "More" on coarse-landscape.

## 5. Registry checklist (implementation order)

1. synth.js: `INSTRUMENTS` append `{id:'808',label:'808'}` + COLORS + defaultOctaves + pools + mono stack + timbre specs + PeriodicWave cache + drop/glide support.
2. effects.js: `INSTRUMENT_FX['808']`, `defaultLevels['808']`, bus input, lite path.
3. native-synth.js: `PROFILES['808']` (gain, portamento, wave shape map) + WaveMap entries.
4. index.html: chip + card (both views) + `--inst` color in style.css.
5. host.js/controller.js: `MIX_VOICES`, auto-bass `audible`/skip-list, `ROLL_VIEWS` auto ✓, `instrumentHomeMidi` case.
6. session-codec.js: `MIX_VOICE_IDS` add; TUPLE order auto (append-only); verify old docs decode.
7. export-loop.js: `INSTRUMENT_CHANNEL['808']=5`.
8. cue-synth.js: 808→bass fallback or own cue profile.
9. auto-bass.js: skip '808' in `storedInstrument` filters (+optional heavy808 target later).
10. UI copy: avoid Roland trademark "TR-808" in strings — display "808" as the generic genre term or "SUB" — align with file 02 naming policy.

## 6. Open questions for Gemini to resolve

- Timbre UX: FX-row discrete chips vs card-level selector vs pad-mode? (Recommend FX-row — consistent with existing effect spec plumbing, persists in `state.effects`.)
- Should `808` participate in `chords` mode at all? (Recommend single-only.)
- Auto-bass targeting: reuse heavy808 generator to write into '808' instead of 'bass' when a kit is drill/trap? (auto-bass already computes `heavy808` flag.)
- Mute/solo groups: 808 pairs with bass in the low end — does solo'ing 808 keep bass audible? (Today solo means solo; keep semantics.)
- Sampler lane interplay: none (SAMPLER_INSTRUMENT is separate).
- 808 notes in note-roll: `colorFor`/`INSTRUMENT_COLORS['808']` + `pitchesFor` — sub notes live midi 24-48; roll rows auto-extend.
