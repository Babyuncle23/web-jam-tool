# 05 — `auto-bass.js` audit (algorithmic bass composer)

Research target: correctness, state management, UX contract, performance and edge cases of the Auto button (`#btn-auto-bass`, bass card) that writes a full bass line into the host's loop from the harmony everyone plays.

## 1. Architecture (verified, `src/audio/auto-bass.js` 1029 lines + `src/views/host.js` wiring)

Two halves, lazy-loaded on first tap (`loadAutoBass` → `lazyImport('../audio/auto-bass.js')`, host.js:16, 2325-2340 — the ~30 KB module is never fetched until used).

### Detection: `loopChordSpans(bundles, opts)` (auto-bass.js:258-512)

- Groups every recorder's notes into **(player, instrument) layers**; `bass`/`sampler` notes are skipped, muted/soloed-out instruments skipped via `audible` set.
- Per layer, sounding pitch classes fold into per-step `stepPcs`/`stepLow`; a **harmonic role index H** (polyRate .2 + triadRate .16 + avgPoly .1 + explicit .16 + durScore .1 + strongRatio .06 + occRate .08 + regScore .04 + rolePrior .1, `:195-207`) decides chordal vs melody layers — a busy kalimba melody can't drag the pad's progression.
- Layer weight: `exp(2·(H−Hmax))` if any chordal layer (polyRate≥.25 | explicitRate≥.35 | avgPoly≥1.6), else `exp(0.8·(H−Hmax))`.
- `live` rows (currently held fingers) claim the transport's current bar only; `loop:` voices are skipped (already in bundles) — no double-counting.
- Windows: 8th-grid (2 steps) when chordal, half-bar (8) for pure monophonic; per-window pc weights = layer weight × metric weight (`metricWeight`: bar 1.0, half .75, beat .55, 8th .4, 16th .3).
- `emissionForRoot` scores all 12 roots vs `TEMPLATES` (18 shapes: single-note → 7/9/alt chords) with inside×2(root) / outside×0.7 / missing-cost scoring + hint×1.5 + diatonic prior + anchor bonus.
- **Viterbi** over windows: `stayBonus` hysteresis (bar .35, half .55, beat 1.1, else 1.45) + P5/P4 transition bonus (.16) → root path; consecutive same roots merge to **spans** `{from,to,chord}`.
- `chordForRoot` re-names the chord on span pcs with ≥12%-of-max weight filter; empty input falls back to `tonicChord` (root triad of session scale).
- Longer guest loops fold modulo their own `bundleSteps` onto the host grid.

### Generation: `generateBassLine({bars, spans, bassHome, root, scale, rng, drums, rollIndex})` (682-1029)

- If `drums` given: `extractRhythmFeatures` → **16 features** (activity, kick_dens, four_reg, bb_24, bb_half, bb_2step, snare_tres, k_sync, jers_k, hat_tres, off_hat, ghost_16, hat_16, trip_rate, bpm_norm, fast_ghost) → **Gaussian RBF (σ=.75)** vs 8 preset centroids (computed once via `tileCells` over `DRUM_PRESETS`) → blended `PRESET_PARAMS` {kickLock, offbeatPump, sustainCap, staccato, slideProb, snareDodge, ghostProb, **heavy808**}.
- Style overrides: `snare_tres>.6 && bb_half<.5` → 'dembow'; `activity≤.12` → 'chill'. `drill`/`trap` presets carry `heavy808:1` (slideProb .45-.65, sustainCap .88-.94, snareDodge .96-.98).
- **5-variant deck** `['root','bounce','walk','sync','deep']` picks by `rollIndex % 5` — the re-roll mechanic.
- Mask: spanStarts planted as `root` first (chord changes can't be erased by variants); then kick-locked roots, openhat offbeat fifths, triplet chord hits (skipped when heavy), snare-adjacent chords (weighted by snareDodge); variant passes carve/accent; ghost `approach` on odd 16ths (capped on heavy kits, off in walk); `deep` keeps ≥3 sustains on heavy kits.
- **Two-pass voicing**: pass A resolves even-step anchors near `anchorReg` (register memory `0.65·anchor + 0.35·home`, clamp [24, min(home+14,60)]; floor max(24, home) keeps degree ≥0 so pad column 0 stays free); pass B aims odd-16th approaches 1-2 semitones at the *next resolved anchor*, diatonic-only, ≤5-7 semitone jumps.
- Durations: cap `(0.45+0.75·sustainCap)·(1−0.5·staccato)`, `qBase=6+4·heavy`, `offBase=3+5·heavy`, never crossing the next attack.
- Output: `{step, x, y, degree, duration}` — **degree stored, never midi**, so strips transpose with session key; `y=.9` on quarter anchors else .55; `.meta={style,variant}` non-enumerable.

## 2. Host wiring (host.js:2325-2405)

- `rollAutoBass` → `recorderFor('host')` (creates `PerformanceRecorder` lazily) → bundles = all recorders' `notes()` + `loopSteps`; `atStep = transportAbsoluteStep()` (stopped transport → −1 → clamps to 0).
- `audible` = `INSTRUMENT_IDS.filter(!mute[id] && (!anySolo || solo[id]))` — solo-aware ✓.
- **Context key** = `root|scale|steps|drumSteps|bpm|drumsSig|spanRoots` — any change rewinds the deck to variant 0; same context advances it. `drumsSig` = `TRACKS.map(t => drumsPayload().grid[t.id]).join('')` — string grid includes on+triplet chars; *division included, pitch knob NOT* (drumPitch doesn't affect rhythm signature — fine) and **kit choice wouldn't either** (see file 02 — add kit to contextKey if kits change feel).
- Old auto-notes removed by voiceId (`state.autoBassIds` filtered to still-live ids) → `recorder.removeNote(id)`; one `rememberEdit('host',['host'])` → **single undo step** restores the whole previous line ✓.
- New ids pushed via `recorder.addNote({step,x,y,instrument:'bass',mode:'single',degree,duration})`; `ensureTransport()` starts playback if stopped; `markLoopDirty`+`refreshLoops`+`flushLoopPush` broadcast.
- Caption `setLabel("Cmaj7 → F7 · drill · bounce")` = heard spans + style + variant — good UX readout.
- `state.autoBassIds/RollIdx/ContextKey` persisted in `sessionSnapshot` (4265) and restored on hydrate (4370-4373) — reload keeps ownership of auto strips.
- Enabled only when audio ready (`setControlEnabled(el.autoBass, true)` 3937).

## 3. Audit findings

### Correct ✓

- Detector skips bass/sampler/muted; live-finger layer isolated to current bar; `loop:` excluded — no self-listening.
- Deck restart on context change (harmony/kit/tempo/key/steps) — predictable UX.
- Undo atomic (whole swap one entry); strips are ordinary notes — visible, movable, exportable, deletable.
- Degrees not midi → key changes retune the line.
- Boundaries guaranteed: spanStarts re-planted after every variant pass; `if (!slots.some(Boolean)) slots[0]='root'` — never silent.
- `coveredSteps` handles wrapped notes (end ≤ start wraps); bundle length folds onto host grid; odd bundleSteps (`%16`) skipped cleanly.
- Cost is click-only (not on the hot path); Viterbi is windows×12×12 ≈ 4-16×144 ops — trivial.

### Risks / edge cases

- **User-edited auto strips vanish**: `autoLeft` removal keys on voiceId — if the user moved an auto strip (id unchanged), next Auto tap deletes their edit silently. Mitigation: count edits as "adoption" (drop id from autoBassIds on user move — needs an edit hook the recorder doesn't emit today).
- **`contextKey` misses mute/solo set and held-finger harmony** — re-rolling after a mute toggle replays the same variant on different harmony… actually spans change → key changes → deck rewinds. Mute-without-span-change keeps deck — acceptable.
- **No transport running** (`atStep=-1`→0): live fingers treated as bar 0 — reasonable.
- **`heavy808` styles write long sustains that fight the kick** — the generator dodges *snares* (snareDodge) but not kick collisions; on drill kits a sustained root under every kick is correct-by-genre, but see file 04: same-step kick+sub is the clipper's worst case. Musical fix exists in mask logic (kickLock plants roots *on* kicks — deliberate).
- **PerformanceRecorder identity**: generated notes get ordinary voiceIds — no "auto" marker except `autoBassIds`; a session reload restores the set, but a *guest* sees plain bass notes (no provenance — fine).
- **Not multiplayer-aware**: only host runs it; guests' notes enter via `bundles` — correct.
- **`bassHome` uses raw octave slider** (bassOctave derived from `bassHome()/12 −1`): octave slider moves re-voice the line's stored degrees — next roll lands in the new register; existing strips keep old degrees (they transpose as expected — degrees are absolute).
- **`rng` default `Math.random`** — not seeded; same context + same deck position gives the *same variant* but not the same line — intended (re-roll = variation).
- **Empty-everything path**: tonicChord span + 'clear' kit → sparse root/fifth line — sane default.
- **`kit` not in contextKey**: once file 02's `drumKit` exists, `drumsSig` stays same but feel changes → append kit id to the key.

### Interaction with the new `808` instrument (file 03)

- Detector must skip `'808'` like `'bass'` (two `storedInstrument` skip sites ~274/373) or 808 sustains hijack the harmony reading.
- `heavy808` flag already exists: a natural follow-up is "Auto writes into `808` instead of `bass` when the kit is drill/trap" — the generator's `slideProb`+`sustainCap` params ARE the 808 vocabulary (glide slides = legatoGlide in file 03).

### Small-code observations

- `chordLabel` reuse keeps names consistent with pad captions (`detectChord` returns the same naming the pad shows).
- `degreeForMidi` scans −24..48 every event (linear, fine at ~30 notes/roll).
- `NOTE_INDEX`/`SCALE_STEPS` local copies duplicate synth.js tables — a drift hazard if scales grow (minor duplication, flag for consolidation).
- `PRESET_PARAMS` keys are strings shared with `DRUM_PRESETS` ids — a preset rename silently orphans its params (add an assertion in auto-bass-check).
- `CENTROIDS` memoizes on first use — preset edits mid-session wouldn't reflect; acceptable (session-static presets).

## 4. Tests

- `scripts/probe-auto-bass.mjs`, `scripts/auto-bass-check.mjs` exist — check what they assert (style classification, span boundaries, deck rotation) and extend for: user-edited auto strip deletion, kit-field contextKey, 808-skip.
- Manual smoke (this session): `#btn-auto-bass` is `inst-card__auto` (348 px wide on 390 px phone — full-width row) inside the bass card only.

## 5. Suggested prompts for Gemini

1. Formalize "adoption": how to detect a user edit of an auto-generated strip and drop it from `autoBassIds` (recorder has no event bus — option: tag notes with `auto:1` field through codec + watch `onMoveGroup` changes).
2. Evaluate whether `heavy808` mode should emit *legato-linked* events (portamento chains for file 03's Drill timbre) instead of discrete sustains.
3. Audit RBF σ=0.75 vs nearest-centroid: measure misclassification rate on the 8 presets (round-trip each preset grid → argmax should return itself).

## 6. Measured — real 8×8 RBF matrices + generation spans (on `main`)

Round-trip through `extractRhythmFeatures` (16-feature vector, `RBF_SIGMA=0.75` at auto-bass.js:616). `analyzeRhythmProfile` on each factory preset returns **self as argmax for all 8**; `clear` is renamed 'chill' by the `activity<=0.12` override (auto-bass.js:663), `dembow` is unreachable from presets (needs `snare_tres>0.6` live grid).

Normalized blend weights (each row sums to 1):

| row\col @σ=.75 | four | break | offbeat | drill | dnb | jersey | trap | clear |
|---|---|---|---|---|---|---|---|---|
| four | .428 | .133 | **.250** | .014 | .056 | .090 | .008 | .021 |
| break | .153 | .493 | .184 | .035 | .043 | .039 | .018 | .035 |
| offbeat | .250 | .160 | .428 | .012 | .075 | .052 | .007 | .017 |
| drill | .017 | .035 | .014 | .504 | .048 | .037 | **.323** | .022 |
| dnb | .074 | .049 | .100 | .054 | .568 | .099 | .022 | .035 |
| jersey | .109 | .041 | .062 | .038 | .090 | .518 | .028 | .114 |
| trap | .010 | .020 | .009 | **.348** | .021 | .030 | .543 | .019 |
| clear | .032 | .047 | .026 | .029 | .040 | .145 | .023 | .658 |

| row\col @σ=.45 | four | break | offbeat | drill | dnb | jersey | trap | clear |
|---|---|---|---|---|---|---|---|---|
| four | .782 | .030 | .175 | .000 | .003 | .010 | .000 | .000 |
| break | .035 | .904 | .059 | .001 | .001 | .001 | .000 | .001 |
| offbeat | .172 | .050 | .769 | .000 | .006 | .002 | .000 | .000 |
| drill | .000 | .000 | .000 | .773 | .001 | .001 | **.225** | .000 |
| dnb | .003 | .001 | .008 | .001 | .978 | .008 | .000 | .000 |
| jersey | .013 | .001 | .003 | .001 | .007 | .961 | .000 | .015 |
| trap | .000 | .000 | .000 | **.225** | .000 | .000 | .774 | .000 |
| clear | .000 | .001 | .000 | .000 | .000 | .015 | .000 | .983 |

Takeaways: at σ=.75 the blend is *musically sloppy but stable* — worst bleed is drill↔trap (.32-.35, both heavy808 anyway → harmless), four↔offbeat (.25, both backbeat); at σ=.45 it's near-argmax. A live grid *between* presets still resolves; σ=.75 was a reasonable default, σ=.45 would make transitions jumpier. Only jersey keeps a real identity halo (.15 from clear).

`generateBassLine` (seeded rng, `rollIndex:0` → variant `root`, spans=[]): note counts scale ~linearly with length — 16 steps: 2–7 notes; 32: 2–13; 64: 2–23; span coverage .81–1.00 everywhere. `clear` emits just **2 notes at any length** (chill floor) — suspicious: at bars=4 its cover=1.00 but only 2 sustains — intended 'chill' minimalism, but worth flagging if a 4-bar empty-ish line looks broken in the roll. drill/trap lines are ≥4-step sustain-dominated (10 of 11 notes at bars=4) — the `heavy808` path already emits the long-tail shape file 03 wants; `legatoGlide` would chain these sustains.
