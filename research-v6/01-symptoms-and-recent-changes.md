# 01 — Symptoms, project frame, recent changes

Read-only research dossier for external deep-research. Companion files:
`02` audio engine & lite pipeline · `03` synth voices & recorder · `04` rhythm
strip & playhead · `05` drums/sampler/transport · `06` guest sync/touch/cue ·
`07` tests & telemetry snapshot. All file:line citations are against
`main @ 8cfa408`.

## Project frame

**doggojam** — a real-time collaborative web jam. One browser is the *host*
(it owns the single Tone.js 15.0.4 audio graph, the drum machine, and every
player's recorded loop); other browsers join as *controllers* (guests) over
Socket.io and only send touch/control messages. Deployed as static files on
GitHub Pages + a Socket.io relay on Render Free; also runs fully offline over
LAN HTTP via `server/server.js`. **Vanilla JS, no build step** — every `src/`
file is served as-is.

Audio clocks worth keeping straight (this distinction drives everything):

- **Render clock**: `rawContext.currentTime` — where the mixer is.
- **Look-ahead clock**: `Tone.now()` = `currentTime + lookAhead` —
  `transport.ticks` reads this.
- **Audible clock**: `engine.audibleTime()` — the time of the sample the
  speaker is *currently playing* (render clock minus output+base latency).
  On Android this trails the render clock by 30–250 ms.

The recorder stamps notes and the playhead paints on the **audible** clock.

## The four reported symptoms (Android Chrome, Lite host)

1. **Note-press latency** — a tap on the host pad (or relayed from a guest)
   sounds noticeably late on an Android Chrome Lite host.
2. **Audio crackle / underruns** — dropouts under load on Lite host.
3. **Stuck notes** — a note keeps ringing after its finger is gone.
4. **Open/held takes during Rec render as super-long notes** on the rhythm
   strip — a finger held while recording paints a strip that spans the
   entire loop (or wraps it) instead of growing from its attack step.

Symptom 4 is the most concrete: we traced it end-to-end and there is a
**real defect** — see the trace below and files 03/04.

## Symptom 4 trace — `endStep` uses an *absolute* clock against a *mod* step

`PerformanceRecorder.notes()` paints a still-open take out to the live
position (`src/audio/synth.js:2373-2386`):

```js
2373|      // The 'up' may carry a sub-step frac — gate hits end off-grid. A
2374|      // take with no 'up' is still held: paint it out to the audible
2375|      // position so the finger reads as a growing bar, not a 1-step nub.
2376|      segments[segments.length - 1].end = group.up ? group.up.step + (group.up.frac || 0) : this.#posNow();
2377|      segments[segments.length - 1].open = !group.up;
2378|      const split = segments.length > 1;
2379|      for (const segment of segments) {
2380|        const step = segment.on.step;
2381|        let endStep = segment.end;
2382|        // An anticipated 'on' can sit a step ahead of the heard position —
2383|        // a held take that hasn't reached its start is a nub, never a
2384|        // wrap-around bar. Legit wrapped ends span half the loop or more.
2385|        if (segment.open && endStep < step && step - endStep < this.#loopSteps / 2) endStep = step;
2386|        if (endStep == null || endStep === step) endStep = (step + 1) % this.#loopSteps;
```

`#posNow()` returns an **absolute** transport step (`src/audio/synth.js:1390-1395`)
— ticks since transport start ÷ ticks-per-16th, *no* `% loopSteps`:

```js
1390|  #posNow() {
1391|    const transport = this.#tone.getTransport();
1392|    const ticksPerStep = (transport.PPQ || 192) / 4;
1393|    const at = this.#engine?.audibleTime ? this.#engine.audibleTime() : this.#tone.immediate();
1394|    return transport.getTicksAtTime(at) / ticksPerStep;
1395|  }
```

But `segment.on.step` is **quantized and modded** into `[0, loopSteps)`
(`capture()`, `src/audio/synth.js:1722-1732`):

```js
1722|    const pos = Math.max(0, this.#posNow() - this.#lagSteps(event.lagMs));
...
1730|    const attackAbs = event.type === 'up' ? null : Math.floor(pos / s + 0.35 + 1e-6) * s;
1731|    let step = (event.type === 'up' ? Math.round(pos + 1e-6) : attackAbs) % this.#loopSteps;
1732|    if (step < 0) step += this.#loopSteps;
```

The paint consumer (`src/ui/note-roll.js:479-483`) derives the duration as
`endStep − step` clamped to `[1, steps]`:

```js
479|export function noteDuration(note, steps) {
480|  let duration = (note.endStep ?? note.step + 1) - note.step;
481|  if (duration <= 0) duration += steps;
482|  return Math.max(1, Math.min(steps, duration));
483|}
```

**Consequence**: in the first loop cycle `posNow ∈ [0, loopSteps)` so the
painted length is correct. Once the transport's absolute position crosses
`loopSteps` (i.e. every finger still held during cycle ≥ 2), `endStep` is
e.g. `78` while `step = 14` → `duration = 64` → clamped to `steps` → a
**full-width strip**, and `wrapSegments()` (note-roll.js:234-241) splits it
into head+tail covering every step. The guard at synth.js:2385 only handles
`endStep < step` (anticipated on), never `endStep ≥ loopSteps`. This matches
the reported symptom exactly: held takes *sometimes* render super-long —
namely after the first loop boundary. The recorded data itself is fine: on
release, `capture()`'s `up` path writes `Math.round(pos) % loopSteps`, so
the note re-paints correctly the moment the finger lifts. It is a **paint**
bug in `notes()`, not a data bug. The same absolute `endStep` also rides the
wire (`shareLoop()` → `wireNote`, host.js:3348-3389), so guests see the same
super-long strip, and it contaminates `guardMark`'s span math
(controller.js:2497) which expects a mod-space `endStep`.

## Recent changes (git)

HEAD — `8cfa408` `fix(mobile-lite,sync): audible-clock playheads, fast-path
lite context, clean note starts` (the commit whose "growing open-take
`endStep = posNow`" introduced the paint regression above). Its full body
documents:

- Removed forced `sampleRate: 24000` / `'balanced'` in Lite → pooled
  device-rate context with `latencyHint: 'interactive'` (keeps the AAudio
  fast path on Android).
- New `engine.audibleTime()` (output-timestamp → base+outputLatency
  fallback); recorder stamps, playheads and pulses moved onto it.
- rAF-driven `translateX` playheads under `.is-driven` (replaces mid-flight
  CSS `animation-delay` seeks that double-counted elapsed sweep).
- Deleted the `--abuts` separator; pos<0 clamp on capture (was wrapping a
  pre-step-0 tap to `loopSteps-1`).
- Guest clock measured-rate fix (`wireStepMs` EMA off wire cadence);
  `lastWireStep` cleared on transport stop; join-race TDZ fix for `strip`.

Recent history (`git log -n 10 --oneline`):

```
8cfa408 fix(mobile-lite,sync): audible-clock playheads, fast-path lite context, clean note starts
111336a fix(sync): single audible-clock source — posNow-driven playheads, RTT/2-compensated guest stamps
892e47b fix(loop,strip,guest): wrap-edge seam, BPM-churn stuck notes, latency-compensated guest carrier
4ec6107 fix(strip,pad,audio,cue): wrapped-note pieces, playhead anchor, bass Dist, cue cleanup
9c6cb17 fix(rhythm-strip): restore rounded note corners & raise collapse handle above row 2
2475b85 fix(strip): expanded row-2 occlusion — paint over pad, ⌃ on row-2 edge, capsule dock
3cda915 feat(jam): inline inst-ctl sliders, snap-grid picks, S/M exclusivity, strip polish
96201db feat(ui): compact tempo/scale bar, 5-chip instruments, opaque full-area SMP & topbar polish
6c500c6 fix(jam,strip,fx,kalimba): direct #jam entry, shared-strip sync, FX modes, chord overload
d6f7b6c feat(strip): docked 1D rhythm strip replaces nudge capsule + bar readout
```

The relevant arc: `d6f7b6c`→`2475b85`→`9c6cb17` built and polished the
docked strip; `892e47b` fixed wrap-edge seams + BPM-churn stuck notes +
guest carrier latency; `111336a` unified everything on the audible clock
(posNow playheads, RTT/2 stamps); `8cfa408` (HEAD) then moved the open-take
paint onto `#posNow()` — the line that regressed symptom 4 — plus the
device-rate lite context and driven playheads.

The repo has prior research folders `research-v*/` (style reference only).

## What to investigate next (open questions for the researcher)

- **Latency (symptom 1)**: the remaining press→sound budget on Android is
  `(pointer→attack) + (lookAhead 60 ms window) + (base+output latency)`. The
  host now schedules note attacks on the render clock — does
  `synth.attack()` pass an explicit `time` (see file 03)? Compare
  `PadSampler.#when` floor (+1 ms) vs. `Tone.immediate()` defaults.
- **Crackle (symptom 2)**: Lite widened lookAhead to 60 ms / updateInterval
  25 ms; does `playbackStats()` underrun counting still fire — and does
  `setLiteMode`'s stage-1 `setLookAhead(0.04, 0.018)` sit *between* the two
  static presets rather than at lite's own `0.06/0.025`?
- **Stuck notes (symptom 3)**: candidate edges — `pointercancel`/
  `lostpointercapture` coverage (touch-pad.js:57-58), volatile *move* drops
  are safe but is anything else routed volatile? `#closeOpenTakes` on
  stop(); `capture()`'s `take > 1` stale-take close (synth.js:1750-1754).
- **Symptom 4**: the fix is presumably `endStep = posNow % loopSteps`
  (mod before compare) — but check the wrap/anticipation interaction before
  concluding; the half-loop guard at :2385 exists for a reason.
