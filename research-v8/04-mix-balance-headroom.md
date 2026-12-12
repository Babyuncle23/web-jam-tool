# 04 — Full-mix balancing + Kick/Bass/808 clip protection

Research target: measured per-voice levels (sample AND synth fallback), the real master chain, band-energy analysis, phone-speaker simulation, and how much headroom a 6th instrument (808) actually has.

## 1. Master chain (Full rig, verified `src/audio/engine.js:334-370`)

```
bus.mix ─┐                    ┌─ createMasterFx ─> WaveShaper(softClip) ─> destination
drumsFx ─┴─> Gain(0.78) ─> Compressor(−16dB, 2.2, atk12ms, rel220ms, knee8) ─┘  oversample:'none'
```

Soft-clipper: linear below knee **0.79 lin (−2.05 dBFS)**, tanh cap at **0.98 (−0.17 dBFS)** — zero group delay (replaced −2 dB lookahead Limiter, chain latency 12→~6 ms).

## 2. Drum voices — measured (Tone.Offline through real drum bus, 96 BPM preset break)

Sample = Michael Fischer open-drums WAV; synth = built-in fallback; `:hit` = first 300 ms, `:t50` = first 50 ms.

| Voice | kind | peak | rms | presence>1.5k | air>3k |
|---|---|---|---|---|---|
| kick | sample | −7.7 | −29.1 | −82.2 | −76.2 |
| kick | synth | −5.9 | −27.7 | −81.1 | −75.1 |
| snare | sample | −8.5 | −36.1 | −58.6 | −53.2 |
| snare | synth | −9.0 | −36.3 | **−50.0** | **−45.7** |
| hat | sample | −10.0 | −44.3 | −57.8 | −53.2 |
| hat | synth | −14.2 | −47.5 | −59.8 | −55.6 |
| clap | sample | −9.9 | −42.5 | −64.1 | −58.8 |
| clap | synth | −11.3 | −39.9 | −57.9 | −53.4 |
| openhat | sample | −15.5 | −37.1 | −52.2 | −47.2 |
| openhat | synth | −9.1 | −37.0 | −49.4 | −45.2 |
| tom | sample | −7.7 | −30.3 | −77.6 | −71.6 |
| tom | synth | −7.9 | −29.9 | −76.6 | −70.6 |
| cowbell | sample | −8.6 | −36.7 | −69.1 | −63.2 |
| cowbell | synth | −9.0 | −40.4 | −57.9 | −53.2 |
| rimshot | sample | −10.9 | −44.7 | −69.3 | −63.8 |
| rimshot | synth | −6.4 | −43.0 | −59.7 | −54.8 |

Notable:
- **Synth snare is 7.6 dB hotter in presence band than sample** (−50.0 vs −58.6): the fallback snare crack cuts through harder — the synth fallback is *not* level-matched to samples. Openhat synth is +6.4 dB peak (−9.1 vs −15.5). Rimshot synth +4.5 dB peak. When CDN fails (synth fallback), the kit's balance shifts — worth per-track `SAMPLE_GAIN`-style trims for synth voices too.
- Kick synth (−5.9) is 1.8 dB *hotter* than kick sample (−7.7) even after e019c8f's SAMPLE_GAIN 0.62→0.84.

## 3. Instruments — measured (level 0.8, single note C-area, offline)

| Instrument | peak | rms | held rms | chord peak | chord rms | pres | air |
|---|---|---|---|---|---|---|---|
| pad | −11.2 | −21.7 | −20.0 | −9.7 | −21.3 | −59.7 | −53.7 |
| bass | −7.6 | −21.8 | −19.3 | **−5.3** | −19.5 | −67.4 | −61.3 |
| organ | −18.2 | −28.9 | −26.2 | −10.4 | −25.0 | −64.3 | −58.2 |
| kalimba | −11.3 | −31.9 | **−52.1** | −7.8 | −30.2 | −69.8 | −63.8 |
| synth | −13.3 | −24.5 | −22.5 | **−2.6** | −17.4 | −62.1 | −56.1 |

Notable:
- **`synth` chord peaks −2.6 dBFS** — the single hottest sound in the app (multi-voice stack + velocity). One synth chord nearly reaches the soft-clip knee alone.
- `bass` chord −5.3 — bass + synth chords together already exceed the knee.
- `kalimba` crest ~20.6 dB (−11.3 peak vs −31.9 rms) — pure transient instrument; decays to −52 held (pluck dies completely).
- `organ` is quietest (−18.2 peak single) — held −26.2 rms vs pad −20 → organ could take +2-4 dB before crowding.

## 4. Full mix — measured through REAL chain (busy 8-track grid + all 5 instruments, 4.5 s)

| Render | peak lin | peak dB | rms | sub<160 | mid 160-1.5k | pres>1.5k | air>3k | phone(220 HPF) rms |
|---|---|---|---|---|---|---|---|---|
| `fullMix` (comp+fx+softClip) | 0.922 | **−0.7** | −12.8 | −12.8 | −45.3 | −44.2 | −39.1 | −59.9 |
| `fullMixRaw` (master→dest only) | **1.034** | **+0.3** | −13.5 | −13.5 | −45.5 | −44.4 | −39.4 | −60.2 |
| `kickSub` (kick×2 + mock 808 sub −6dB) | 0.889 | −1.0 | −19.8 | −19.8 | −50.9 | −49.8 | −44.9 | −65.3 |

### 4a. Headroom for an 808: essentially zero today

- Raw mix already **exceeds 0 dBFS by +0.3 dB** — the compressor+clipper pulls it to −0.7. The shaper's linear zone (≤0.79) is exceeded for much of the busy window; the mix lives *in* the tanh knee.
- Adding an 808 at the same level budget → deeper into tanh → audible pumping/grit on the sum. **An 808 needs ~3-5 dB of freed headroom.** Options:
  - defaultLevels re-voice: organ/kalimba/synth sit ~4-10 dB under bass — rebalancing toward a flatter mid stack frees sub space cheaply. Bass is the only level that *must* drop if 808 joins at ~0.75.
  - Kick+808 sidechain-style slotting: 808 `attack` envelopes that duck under kick onsets (auto-bass already avoids overlapping kick steps for root notes — a complementary musical fix).
  - Raise `DEFAULT_MASTER_GAIN`? No — reduces everything including crackle margin; prefer re-voicing.

### 4b. Sub band dominates everything

- **CORRECTED (see §7 errata):** true sub<160 rms −19.1 vs total −14.1 — the mix is low-mid-heavy, NOT sub-only: 160–500 Hz (−22.6) and 500–1.5 kHz (−23.1) sit within ~4 dB of the sub. Kick is the only truly sub-dominated voice (sub −23.3 vs its rms −22.4).
- `kickSub` solo render: peak −1.0 dB with a modest sub — in the full mix this same stack would push ~+0.5-1 dB into the clipper on every kick+808 coincidence → **kick+808 collisions are the clipping risk**, not sustained energy.

### 4c. Phone-speaker reality (HPF 220 Hz one-pole sim)

- **CORRECTED:** with a proper 2-pole Butterworth HPF @220 Hz the full mix's phone rms is −16.1 vs −14.1 flat — phones lose ~2-4 dB of *total* level (the sub is gone but mids survive nearly intact). Kick is the worst-hit voice (−36.7 vs −22.4 own-rms ≈ −14 dB): its body is sub-only.
- Consequence for the 808 timbre design stands but for a different reason: an 808 pure-sub lands in the band phones physically delete — it still needs **2nd/3rd harmonic content** (Spinz/Phonk/Pluck mid partials) to read as bass on phones, while the rest of the mix remains audible there.
- Phones hear the mix in 160 Hz–4 kHz (−22..−28 dB); 808 should claim some 300–800 Hz energy (Pluck/Phonk) rather than piling into <160 Hz where kick already owns −23 dB.

## 5. Drum bus chain (verified `src/audio/effects.js`)

```
drums.output → highshelf(+1.5 dB @ 3 kHz "air") → lowpass(14 kHz) → makeup.gain → master
makeup = makeupFromWets({drive:0.4, room:0.17}) * 0.9   // was ×0.85 pre-e019c8f
```

- Drum drive/room FX are **silence-gated** (fbfc237): when a wet band is idle the node is bypassed — the makeup model compensates with flat gain instead of real processing.
- `bassHp` filter in the drum/bass path moved 32→40→48 Hz across the last two commits — each step passes more low-mid kick body into the shared sub band (relevant to the sub-crowding in §4b).
- Instrument buses use `INSTRUMENT_FX` per-instrument nodes + two shared send reverbs (room ~1.3 s, hall ~2.9 s IRs); lite rig (`reducedFx`) builds none of it — see file 01.

## 6. Band-energy interpretation for balancing

- The mix is **bass-forward but mid-bearing** (corrected): sub −19.1 vs total −14.1, lo-mid −22.6, mid −23.1 — within 9 dB of each other. Loudness still concentrates in kick+bass+808, but mids are the articulation/phone layer, not 30 dB down.
- Leveling strategy: keep sub total constant (trade bass↔808 energy), let mids grow freely — organ/kalimba/synth can rise 2-4 dB each without touching clipper headroom since peaks, not rms, drive the tanh knee.
- The compressor (−16 dB thresh, 2.2 ratio) mostly reacts to the sub band too — bass-heavy moments already pump the whole mix; 808 sustains will pump it more, which is why note-level kick/808 slotting beats level-only fixes.

## 7. Reproducing these numbers

```
node server/server.js                       # :43117
node scripts/balance/mix-probe.mjs          # per-voice table (uses OLD limiter chain — update or take per-voice only)
node scripts/balance/kick-bass-peak-check.mjs
node scripts/balance/lite-mix-peak-check.mjs
node scripts/balance/native-mix-check.mjs
node scripts/balance/snare-candidates.mjs   # snare crack A/B
node scripts/balance/bass-dist-check.mjs    # bassDrive 2x oversample cost
node scripts/balance/reverb-*.mjs           # shared send reverb cost
```

Measurement method used here: `Tone.Offline` renders through the *real* `DrumMachine`/`TouchSynth`/`createInstrumentBus`/`createDrumBus`/`createMasterFx`/`softClipCurve` imports — the probe script is `scripts/zz-v8-dossier.mjs` (temporary, deleted after this dossier ships; section C is copy-pasteable).

## 8. Clip-protection recommendations

1. **Instrument-level budget**: with `defaultLevels` today {pad .6, bass .8, organ .88, kalimba .88, synth .88}, recommend 808 ≤ 0.7 and a companion trim: bass .8→.7 when 808 present (auto-bass `audible`-style context), or synth .88→.82 (it owns the loudest chord peak).
2. **Kick collision protection**: 808 voice could duck ~3 dB for 30-60 ms on kick hits — the drums→bus path has no sidechain today; simplest is *note-level* (auto-bass/step scheduling avoids same-step kick+808) or a per-voice env notch keyed off `drums` step data at schedule time (host knows the grid).
3. **Soft-clip margin**: keep post-comp peak ≤ knee+6 dB worst case; current raw +0.3 → +3-4 dB into knee with 808 → more tanh curvature = audible saturation. Re-voicing is mandatory, not optional.
4. **Lite parity**: lite rigs run dry + zero convolvers + LITE_PRE_GAIN 1.0 into same softClipCurve — 808's lite profile (`PROFILES` gain) should be set so a lite session's summed peak stays ≤ ~0.9 (native-mix-check/lite-mix-peak-check can measure).
5. **Regression test**: `scripts/balance/kick-bass-peak-check.mjs` + `lite-mix-peak-check.mjs` + `native-mix-check.mjs` — extend with an `808` layer and a kick+808-same-step worst case; gate CI on peak ≤ −1 dBFS post-clip.
6. **Synth-fallback parity**: per-track synth fallback levels are *not* matched to their sample counterparts (openhat +6.4 dB, rimshot +4.5, snare presence +7.6, kick +1.8 — §2). A CDN-less session is louder and harsher; apply per-track `SYNTH_GAIN` trims mirroring `SAMPLE_GAIN`.

## 9. Cross-references

- File 01 (crackle): the +0.3 dB raw peak + e019c8f gain bumps are also DSP-budget suspects — re-voicing helps both dossiers.
- File 02 (909 kit): per-kit `SAMPLE_GAIN` tables belong in `KIT_DEFS`; re-run this page's measurements per kit.
- File 03 (808): timbre recipes must allocate ≥300 Hz energy; defaultLevels entry follows §5.1.
- File 05 (auto-bass): `heavy808` kit detection already exists — reuse it to auto-lower 808/bass level on drill/trap kits.

## 6. Quick-reference numbers for prompts

- Master: gain 0.78, comp −16/2.2/12/220/8, clipper knee 0.79 ceil 0.98.
- Full mix (corrected bands): peak −0.8 raw, rms −14.1; sub −19.1 / lo-mid −22.6 / mid −23.1 / pres −28.5 / air −28.8; phone-model rms −16.1 (−2 dB under full).
- Hottest single sounds: synth chord −2.6, bass chord −5.3, kickSub stack −1.0.
- Synth-fallback mismatches: openhat +6.4 dB, rimshot +4.5, snare pres +7.6, kick +1.8.
- 808 budget: defaultLevel ≤0.7 + bass trim OR sub-ducking; needs ≥300 Hz partials for phone audibility.

## 7. Errata — the §4 band table was measured with a broken filter (corrected)

`mix-probe.mjs`'s `alphaOf` (one-pole LP coefficient) used `rc/(rc+dt)` ≈ 0.98 instead of `dt/(rc+dt)` ≈ 0.02 — the tracker became nearly transparent, so every `v − lp` "highpass" residual collapsed to tracking noise. That is exactly what produced the impossible `air(−39.1) > pres(−44.2)` +6 dB anomaly (air is a subset of pres) and the −59.9 phone figure. The corrected measurement (one-pole `a=dt/(rc+dt)`; bands via LP differences; phone = RBJ 2-pole Butterworth HPF @220 Hz, Q=1/√2, 4 s renders @48 kHz through the real bus/FX):

| voice | peak | rms | <160 | 160–500 | 500–1.5k | 1.5k–4k | >4k | phone |
|---|---|---|---|---|---|---|---|---|
| pad single / chords | −7.7 / −5.2 | −17.9 / −17.0 | −28.2 / −29.0 | −24.8 / −25.0 | −25.1 / −23.8 | −32.2 / −29.4 | −36.1 / −32.8 | −18.0 / −17.1 |
| bass single / chords | −7.7 / −5.4 | −20.5 / −18.2 | −23.7 / −21.3 | −27.6 / −25.3 | −33.3 / −30.9 | −42.2 / −39.9 | −46.5 / −44.1 | −25.5 / −23.1 |
| organ chords | −8.1 | −22.0 | −32.6 | −30.2 | −29.3 | −33.6 | −36.1 | −22.2 |
| kalimba chords | −5.1 | −38.6 | −51.0 | −46.8 | −45.2 | −50.7 | −54.1 | −38.6 |
| synth chords | −1.1 | −15.7 | −27.8 | −23.8 | −22.5 | −28.0 | −31.2 | −15.8 |
| kick sample / synth | −6.0 / −3.8 | −22.4 / −20.5 | −23.3 / −21.4 | −33.8 / −31.6 | −41.9 / −39.6 | −51.5 / −49.3 | −55.7 / −53.6 | −36.7 / −33.9 |
| snare sample / synth | −6.2 / −4.4 | −28.6 / −28.7 | −35.9 / −49.1 | −39.3 / −47.0 | −40.9 / −42.7 | −39.9 / −40.7 | −35.3 / −32.0 | −30.1 / −28.8 |
| openhat sample / synth | −12.2 / −5.7 | −29.2 / −29.1 | −62.2 / −63.6 | −55.9 / −57.4 | −47.5 / −49.0 | −41.9 / −43.5 | −31.8 / −31.5 | −29.2 / −29.1 |
| tom sample / synth | −6.0 / −5.8 | −23.6 / −22.7 | −26.0 / −26.1 | −31.2 / −29.5 | −38.5 / −35.8 | −47.6 / −45.2 | −51.3 / −49.5 | −32.2 / −27.9 |
| clap sample / synth | −7.6 / −6.2 | −34.9 / −32.5 | −55.5 / −38.4 | −50.0 / −46.1 | −44.4 / −45.5 | −44.1 / −45.3 | −40.8 / −38.0 | −34.9 / −33.9 |
| cowbell sample / synth | −6.6 / −4.9 | −29.9 / −32.4 | −44.5 / −56.7 | −39.5 / −50.7 | −36.4 / −43.6 | −40.6 / −41.7 | −43.2 / −37.2 | −29.9 / −32.4 |
| rimshot sample / synth | −7.7 / −0.7 | −37.4 / −33.2 | −53.4 / −62.5 | −49.5 / −56.3 | −46.0 / −48.1 | −46.5 / −43.6 | −45.1 / −36.7 | −37.4 / −33.2 |
| hat sample / synth | −8.2 / −6.1 | −35.2 / −40.0 | −69.9 / −74.7 | −63.7 / −68.5 | −55.1 / −59.9 | −49.4 / −54.3 | −37.6 / −42.3 | −35.2 / −40.0 |
| **fullMix** | **−0.8** | **−14.1** | **−19.1** | **−22.6** | **−23.1** | **−28.5** | **−28.8** | **−16.1** |

What changes: the sample-vs-synth "presence gap" claims in §2 (built on the same broken highpass) are unreliable in sign and magnitude — the corrected table shows synth fallbacks are mostly *hotter peaks* (rimshot +7.0 dB, openhat +6.5, clap +1.4) but spectrally *darker* below 1.5 kHz for snare (−47 vs −39) and cowbell (−51 vs −40). Kick synth is +2.2 dB peak AND +1.9 dB sub vs sample — still mismatched, still the loudest sub voice after itself. The "sub-dominates-everything" narrative was an artifact; the real mix spread is ~10 dB across 160 Hz–4 kHz.
