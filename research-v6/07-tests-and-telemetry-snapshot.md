# 07 — Tests & telemetry snapshot

All probes run on this machine against the dev server (`http://127.0.0.1:43117`,
`node server/server.js`), headless Chrome via `puppeteer-core` +
`C:\Program Files\Google\Chrome\Application\chrome.exe`, `main @ 8cfa408`.
The `__jam.*` hooks the probes drive: `__jam.autoLiteSample`,
`__jam.setLiteMode`, `__jam.liteMode`, `__jam.autoLiteStage`; auto-lite is
exempted by `?autolite=0` or `navigator.webdriver`.

## Results

| Probe | Result |
|---|---|
| `verify-rhythm-strip` | **PASS 139/139** |
| `viz-recon-check` | **PASS 52/52** |
| `bpm-stuck-check` | **PASS** |
| `guest-sync-check` | **PASS** — 20 pulses, yanks=0, maxJump=0.49, 532 samples, alwaysRunning |
| `verify-open-take` | **PASS** |
| `step-trace-probe` | **FAIL (1)** — guest drift `0.99 > 0.6` under injected 120±50 ms latency |

### What each probe covers

- `verify-rhythm-strip` — the full strip suite: gesture grammar, cluster
  paint, expand/row2, driven vs seeked carrier (file 04's surface).
- `viz-recon-check` — host 390×844 + 844×390-coarse viewports and guest
  pad/strip/cue-zone geometry; exercises the `#rect` re-read on layout
  shift (touch-pad.js:157).
- `bpm-stuck-check` — A/B/C BPM churn hunting orphan loop voices
  (`#tick` counting under tempo ramps, synth.js:2244).
- `guest-sync-check` — steady-state guest clock: yanks and maxJump over
  20 pulses / 532 samples.
- `verify-open-take` — voice lifecycle of a held take across a loop
  boundary (wraps `Tone.Synth/FMSynth.triggerAttack/Release` and counts
  `__held`).
- `step-trace-probe` — the deep trace: per-tap `cssPos` vs `stamped` vs
  `rendered`, `pos(ticks)` vs `audible`, `ΔlookAhead`, guest drift trail
  under injected latency. The sections: A host-full, B host-lite,
  B2 post-freeze tap, B3 fake-120ms output pipeline, C BPM churn,
  D guest under 120±50 ms both ways.

### verify-open-take output (symptom 3/4 voice behaviour)

```
held voices while finger down across boundary: 1 (want 1 — only the live finger)
held voices right after finger up: 0 (want 0 — nothing may keep ringing)
loop voices attacked during the pass: 1 (want > 0 — the recording plays back)
held voices after a full pass: 0 (want 0 — it ends at its own 'up')
PASS
```

So the *audio/voice* side of a held take is clean — no armed loop-voice
drone, exactly one held live voice across the loop boundary. Symptom 4 is
therefore confined to the **paint model** (`notes()` endStep, file 03/04),
not the recorder's voice lifecycle. Confirms the file-01 trace.

### step-trace-probe — verbatim key sections

Host-side sections are all clean — stamps land exactly on the grid under
Full, Lite, post-freeze, a fake-120 ms output pipeline, and BPM churn:

```
== A — Host FULL (lookAhead 0.025s) ==
   →4 |     —    4.01    4.00    4.11   |     36.67     36.42    0.24
   →8 |     —    8.05    8.00    8.13   |     104.67     104.15    0.51

== B — Host LITE (lookAhead 0.04s) ==
   →4 |     —    4.02    4.00    4.11   |     132.48     132.08    0.39
   →8 |     —    8.08    8.00    8.13   |     168.63     168.29    0.33

== B2 — 300ms freeze then instant tap ==
   css@tap 12.99 | stamped 15.00 | cap.pos 175.96 cap.aud 175.33 | post-thaw css 19.23 aud%32 19.35

== B3 — fake 120ms output pipeline ==
   latencyInfo: {"sampleRate":48000,"baseLatency":0.01,"outputLatency":0.024,"outTs":{"contextTime":23.645333333333333,"performanceTime":28943.5},"audibleDelayMs":120}
   →4 css 4.05 aud@down 196.13 stamped 4.00
   pos<0 tap → stamped 0.00 (cap.pos 0.48 cap.aud 0.00)

== C — Host after BPM churn ==
   →4 |     8.87    4.01    4.00    4.11   |     36.71     36.12    0.59
   →8 |     17.17    8.03    8.00    8.13   |     72.69     72.27    0.42
   anchor offsets (anchor-implied − audible, steps): [-200.89]
```

The **guest** section under injected 120±50 ms latency fails:

```
== D — GUEST under 120±50ms both ways ==
   →4 |     —    4.02    4.00    4.12   |     101.23     100.88    0.35
   →8 |     —    8.03    8.00    8.14   |     134.94     134.39    0.55
   host caps tail: [... lag:42, lag:91, lag:87, lag:87, lag:91, lag:91 ...]
   guest|css − hostAud| trail: [0.98,0.85,0.99,0.61,0.64,0.39,0.43,0.26]
   guest dbg: {"guestStep":200.52726479855332,"lastWireStep":196.8258728183787,"oneWayMs":100.5,"guestTickBpm":120,"wireStepMs":140.43583200658153,"running":true,"clock":200.62695445609987}

STEP-TRACE FAIL (1):
   ✗ D: guest drift worst 0.99 > 0.6
```

Reading this:
- Guest taps **stamp correctly** (4.00, 8.00) — the `lagMs` compensation
  works for the *recorded* grid.
- But the guest's **CSS playhead drifts** up to 0.99 steps vs the host's
  audible clock — the `guest|css − hostAud|` trail decays [0.98→0.26] as
  `wireStepMs` converges (measured 140.4 ms vs the true 125 ms @120 bpm
  16th — jitter inflates the EMA early).
- `oneWayMs 100.5` vs the injected ~120 ms — the median-5 RTT/2 estimator
  undershoots during warmup, so early pulses anchor the guest clock
  behind truth and it takes several pulses to slew back.
- The **recorded** guest take shows `s3→4` for a `→4` target — one step
  early; lag overshoot on the *down* (the capture `lag:42` is already
  the mid-gesture value, but the down packet raced ahead of the median).
- Anchor offset `−200.89` (section C) is the pre-drive parked seek the
  rAF loop corrects — a benign artifact of probe ordering, not drift.

### Historical perf captures (repo `perf-*.json`, browser-process CPU %)

Before/after of the previous lite pipeline round (label `before-v2-lite` →
`after-v2-lite`, 1 guest, `perf-*.json`):

| phase | before cpu | before script | after cpu | after script |
|---|---|---|---|---|
| host idle | 5.0 | 2.7 | 4.2 | 1.4 |
| host rec-drag | 32.5 | 8.1 | 21.6 | 5.6 |
| host fxpad | 13.1 | 5.5 | 8.6 | 3.6 |
| host sampler | 14.1 | 7.6 | 7.3 | 2.4 |
| controller rec-drag | 23.5 | 3.6 | 19.7 | 3.4 |
| controller fxpad | 24.0 | 3.3 | 17.1 | 2.9 |

And the earlier lite-vs-baseline pair (`perf-jam-before` → `perf-jam-lite`):

| phase | before | lite |
|---|---|---|
| host rec-drag cpu | 15.4 | 11.7 |
| host fxpad cpu | 9.9 | 7.7 |
| controller fxpad cpu | 16.6 | 11.9 |

So the lite pipeline measurably cuts host rec-drag CPU ~34% and guest fxpad
~28% — yet symptom 2 (crackle) is still reported on Android Chrome, i.e.
the residual pressure is on the *audio render thread* (voice count ×
buffer rate), not these main-thread numbers.

### guest-sync-check

20 pulses, `yanks=0`, `maxJump=0.49` steps, 532 samples, alwaysRunning —
the guest clock's slew converges with no snap-back once `wireStepMs` is
warm. The step-trace FAIL is the *cold/warm-up* phase of the same clock,
not a steady-state divergence.

### bpm-stuck-check

A/B/C all clean, no orphan loop voices across BPM churn — `#tick`'s
callback counting (file 03:2244-2249) survives tempo ramps.

### viz-recon-check

52/52 — host 390×844 + 844×390-coarse and guest strip/zone/cue geometry
all consistent; `row2` overlays and `is-driven` carrier behave. Guest pad
top moves 53 px between Live/Cue (padTop Live=326 Cue=379) — the rect
re-read on layout shift (touch-pad.js:157) is exercised.

## What the telemetry says about the four symptoms

1. **Latency** — host stamps are exact (ΔlookAhead 0.24-0.59 steps is the
   *scheduled* window, not a stamp error). Guest stamp error ≈ one step
   early on the down (`s3→4`) — the RTT median undershoots at warmup.
   The *felt* latency budget is `oneWayMs + audibleDelayMs ≈ 100 + ~10-120`
   (B3 shows audibleDelayMs=120 on a fake pipeline — real Android values
   run 30-250 ms per engine.js:160).
2. **Crackle** — no underrun counters fired in any probe run
   (`autoLiteSample` is a test feed; real `playbackStats` never
   distressed on this hardware). Crackle on the field Android is a CPU
   question — the lite pipeline (file 02) is the mitigation surface.
3. **Stuck notes** — `verify-open-take` + `bpm-stuck-check` clean; every
   release path (file 03 inventory) covered. A stuck note would most
   plausibly come from a *missed* `up` on a connection drop mid-gesture
   (guest disconnect leaves the host's `padFingers`/`#line` open — no
   sweep on `peer:leave` was observed in the capture path).
4. **Super-long take** — paint-only, confirmed. `verify-open-take` proves
   the *voice* side is right; `notes()` `endStep = #posNow()`
   (unmodded absolute) vs `on.step` (mod) is the defect. The
   `segment.open` guard at synth.js:2385 only fixes `endStep < step`.
