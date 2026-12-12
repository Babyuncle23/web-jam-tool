# 02 — Audio engine & the Lite pipeline

Scope: `src/audio/engine.js` (451 lines), `src/audio/effects.js` (1135),
`src/views/host.js` lite/auto-lite sections, `src/main.js` detection.
Everything below is verbatim at `main @ 8cfa408`.

## Context options (engine.js:24-40)

```js
24|const LITE_CONTEXT_OPTIONS = [
25|  { latencyHint: 'interactive' },
26|  {},
27|];
```

```js
35|const FULL_CONTEXT_OPTIONS = [
36|  { latencyHint: 'interactive', renderSizeHint: 256 },
37|  { latencyHint: 'interactive' },
38|  {},
39|];
```

> History note: an earlier Lite profile forced `sampleRate: 24000` +
> `'balanced'`. HEAD removed it — a 24 kHz resample loses Android's AAudio
> fast path and *adds* latency. Lite now rides the device rate.

Context pooling/swap (`engine.js:61-71`, module level):

```js
61|let liteContext = null;
62|let liteToneContext = null;
63|let nativeContext = null;
64|let nativeToneContext = null;
65|let onLiteContext = false;
66|
67|/** Both pooled contexts stay warm; whichever Tone isn't pointed at gets
68| *  suspended so a parked context renders nothing. */
69|function parkContext(raw) {
70|  try {
71|    raw?.suspend?.()?.catch?.(() => {});
```

`#pickContext` lite branch (`engine.js:234-252`):

```js
234|  #pickContext() {
235|    if (typeof this.#tone.setContext !== 'function') return;
236|    const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
237|    if (!Ctor) return;
238|    try {
239|      if (this.#lite?.lowSampleRate) {
240|        if (!onLiteContext) {
241|          // Park whatever Tone currently runs — the managed native context
242|          // or the lazily-created default — it renders again on re-entry.
243|          const current = this.#tone.getContext()?.rawContext;
244|          liteContext ??= createContext(Ctor, LITE_CONTEXT_OPTIONS);
245|          if (!liteContext) return;
246|          liteToneContext ??= new this.#tone.Context(liteContext);
247|          this.#tone.setContext(liteToneContext);
248|          onLiteContext = true;
249|          // Park only a context we actually left — never the lite one itself.
250|          if (current && current !== liteContext) parkContext(current);
251|        }
252|        return;
```

Swap-back for a full session after a lite one (254-276): recreates the
managed 256-quantum native context, `setContext(nativeToneContext)`,
`parkContext(liteContext)`. Comment at 230-232: *"without it a full session
after a lite one would silently keep rendering at 24 kHz"* — stale comment,
the 24 kHz itself is gone.

## The audible clock (engine.js:159-190) — the fix for stamps/playhead

```js
159|  /**
160|   * The context time of the sample the speaker is playing NOW. The graph
161|   * clock (immediate()/currentTime) is the render position; on mobile the
162|   * DAC sits 30–250 ms behind it, so a playhead or a recorded stamp read off
163|   * the render clock leads the beat the ear actually hears.
164|   * Preferred source: getOutputTimestamp()'s contextTime↔performanceTime
165|   * pair, extrapolated to now. Android Chrome can report {0,0} right after
166|   * start/resume — then, or when the implied delay is insane (a >600 ms
167|   * "delay" means a stale pair after a freeze, negative means the pair is
168|   * ahead of the render clock), fall back to outputLatency+baseLatency,
169|   * clamped 0–500 ms; missing fields just mean audible = render clock.
170|   */
171|  audibleTime() {
172|    const raw = this.#tone.getContext()?.rawContext;
173|    const ctxNow = raw?.currentTime ?? 0;
174|    let cand = NaN;
175|    try {
176|      const ts = raw?.getOutputTimestamp?.();
177|      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
178|        cand = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
179|      }
180|    } catch {
181|      // A thrown timestamp is the same as a missing one.
182|    }
183|    const delay = ctxNow - cand;
184|    if (Number.isFinite(cand)) {
185|      if (delay >= 0 && delay <= 0.6) return cand;
186|      if (delay < 0) return ctxNow;
187|    }
188|    const lat = Math.min(0.5, Math.max(0, (raw?.outputLatency || 0) + (raw?.baseLatency || 0)));
189|    return ctxNow - lat;
190|  }
```

`latencyInfo()` (193-210) exposes `sampleRate/baseLatency/outputLatency/
outTs/audibleDelayMs` for probes; `playbackStats()` (215-222) unwraps Tone
15's `_nativeEventTarget` facade to reach Chrome's `playbackStats`
(underrun counters — the auto-lite sensor).

## start() — dynamics + scheduler window (engine.js:284-340)

```js
284|  /** Must be called from a user gesture ("Start Audio"); browsers block audio otherwise. */
285|  async start() {
286|    if (this.#started) return this;
287|    this.#phase = 'starting';
...
290|      this.#pickContext();
291|      this.#usedRawContext = this.#tone.getContext()?.rawContext ?? null;
292|      await this.#tone.start();
293|      if (this.#lite?.oneDynamics) {
294|        /** Lite's single dynamics node sits after the FX chain in the
295|         * limiter seat: a firmer knee/ratio catches peaks the way the
296|         * limiter did, at one DynamicsCompressorNode instead of two. */
297|        this.#limiter = new this.#tone.Compressor({
298|          threshold: -12, ratio: 4, attack: 0.006, release: 0.2, knee: 10,
303|        }).toDestination();
304|      } else {
305|        /** Full mode keeps the musical compressor but swaps the lookahead
306|         * limiter for a zero-delay soft-clip shaper in the same seat —
307|         * oversample 'none' keeps it at ~0 group delay and free on CPU. */
308|        this.#limiter = new this.#tone.WaveShaper(softClipCurve, 2048).toDestination();
309|        this.#limiter.oversample = 'none';
310|        this.#compressor = new this.#tone.Compressor({
311|          threshold: -16, ratio: 2.2, attack: 0.012, release: 0.22, knee: 8,
316|        });
317|      }
318|      const context = this.#tone.getContext();
319|      /** Lite widens the window: the transport clock wakes less often and a
320|       * weak CPU gets jitter headroom, at ~30 ms more latency. lookAhead is
321|       * assigned first — its setter rewrites updateInterval to ahead/2 — and
322|       * the finer wake-up is then set explicitly. */
323|      const ahead = this.#lite?.wideLookAhead ? 0.06 : 0.025;
324|      if (Number(context.lookAhead) !== ahead) context.lookAhead = ahead;
325|      const interval = this.#lite?.wideLookAhead ? 0.025 : 0.012;
326|      if (Number(context.updateInterval) !== interval) context.updateInterval = interval;
327|      this.#masterFx = createMasterFx(this.#tone, this.#bpm, this.#lite);
```

`softClipCurve` (48-60) is a tanh-style shaper; `setLookAhead` (368-375) is
the live retune used by dynamic/auto lite — *order matters: the lookAhead
setter rewrites updateInterval to ahead/2, so the interval is assigned
after* (365-367).

## The LITE flag object (effects.js:43-54)

```js
43|export const LITE = {
44|  lowPolyphony: true, // smaller voice pools: pad 8, organ 8, kalimba 4, synth 6 (synth.js)
45|  singleFat: true, // fat oscillators drop to count 1 — no ×3 oscillators per note (pad, bass)
46|  reducedFx: true, // instruments run dry — only the bass cutoff keeps a node; no convolvers at all
47|  lowSampleRate: true, // Lite runs its own pooled AudioContext (device rate — a forced 24 kHz loses the AAudio fast path on Android) (engine.js)
48|  wideLookAhead: true, // context lookAhead 0.05 s instead of 0.02 — fewer scheduler wake-ups, more jitter headroom
49|  lowDpi: true, // the pad canvas is capped at 1.5× device pixels — a 3× phone paints ~4× fewer pixels (touch-pad.js)
50|  shortTails: true, // pad release 1.4 s instead of 2.2 s — released voices go quiet sooner (synth.js)
51|  coarseTouch: true, // host pad moves throttle to ~21 Hz — fewer retriggers and repaints per slide (touch-pad.js)
52|  cheapViz: true, // pad renderer: desync canvas, baked note layer, flat finger dot, ~30 fps paint cap (touch-pad.js)
53|  oneDynamics: true, // one post-FX compressor does the compressor+limiter job — one DynamicsProcessor fewer (engine.js)
54|};
```

NB: flag names lie a little — `lowSampleRate` now means "own pooled
context at device rate"; `wideLookAhead` comment says 0.05 but start()
writes 0.06 (engine.js:323). Instrument FX chips: `instrumentFxSpecs`
returns `[]` in lite (61-63) → instruments run dry, only bass cutoff keeps
a node (46); `defaultFxState` (84-93) still seeds pad reverb/chorus
(0.35/0.3) etc. but lite never builds those nodes. Drum FX:
`createDrumBus` (565-604) builds a leaner chain in lite.

## Lite selection & dynamic lite

`main.js:437-447` — weak-device heuristic + `?lite=1|0` override:

```js
437|/** Weak-device heuristic for the lite default; ?lite=1|0 overrides it. */
438|function detectLiteHost() {
439|  const cores = Number(navigator.hardwareConcurrency) || 8;
440|  const memory = Number(navigator.deviceMemory) || 8;
441|  return cores <= 4 || memory <= 4;
442|}
```

`host.js:342-344` — `AUTO_LITE_OFF` (exempted by `?autolite=0` or
`navigator.webdriver`). Dynamic `setLiteMode` (1383-1422) flips bus /
masterFx / synth / sampler / renderer live and widens the window to
`0.04/0.018` (line 1399) — note this is *not* lite's static `0.06/0.025`.

```js
1394|    if (audio) {
1395|      audio.bus.setLite(next);
1396|      audio.engine.masterFx?.setLite(next);
1397|      audio.synth.setLite(next);
1398|      audio.sampler.setLite(next);
1399|      audio.engine.setLookAhead(next ? 0.04 : 0.025, next ? 0.018 : 0.012);
1400|    }
```

## Auto-lite adaptation (host.js:1424-1463)

One 2 s window; distress = ΔunderrunEvents ≥ 4 **or** ΔunderrunDuration ≥
40 ms **or** (no playbackStats → interval drift > 120 ms). Two consecutive
distressed windows → stage 1 `setLookAhead(0.05, 0.02)`; a third → stage 2
`setLiteMode(true, {auto:true})`. Manual return to Full pins
`autoLiteLocked` so auto never pushes again (1388-1393).

```js
1436|      distressed = sample.underrunEvents >= 4 || sample.underrunDuration >= 40 || sample.drift > 120;
...
1449|        distressed = autoLiteLastTickAt > 0 && now - autoLiteLastTickAt > 2120;
1453|    autoLiteStreak = distressed ? autoLiteStreak + 1 : 0;
1454|    if (autoLiteStreak < 2) return;
1455|    if (autoLiteStage === 0) {
1456|      autoLiteStage = 1;
1457|      audio.engine.setLookAhead(0.05, 0.02);
1459|    } else if (autoLiteStage === 1) {
1460|      autoLiteStage = 2;
1461|      setLiteMode(true, { auto: true });
1462|    }
```

## startAudio() build order (host.js:3716-3858)

`new AudioEngine({bpm, lite})` → `engine.start()` raced against a 3 s
watchdog (iOS stalled-resume escape, 3724-3739) → `createInstrumentBus`,
`createDrumBus`, `DrumMachine`, `TouchSynth(engine, bus, {…, lite})`,
`PadSampler(engine, {…, lite})` → wiring (3777-3780):
`sampler.output→engine.master`, `drums.output→drumsFx.input`,
`drumsFx.output→master`, `bus.mix→master`, `drums.onStep(highlightStep)`.
Lite still loads the full 808 kit (3794-3796). Boot log line (3847):
`'lite mode — 24 kHz context, fewer voices, dry instruments, EQ drums, no
8-bit/wah'` — **stale string**, the context is device-rate since HEAD.

## Latency budget summary (symptom 1 inputs)

Press→sound on Lite ≈ pointer handler + `synth.attack` (file 03) +
schedule offset inside the 60 ms lookAhead window + hardware output
latency (visible via `latencyInfo().audibleDelayMs`). The *heard-vs-seen*
gap is separately compensated by `audibleTime()` for stamps/playheads —
that compensation does not shorten the audio path itself.

## Follow-up findings (clarifying questions)

**Live attacks do NOT eat the 60 ms lookAhead.** `TouchSynth.attack` uses
`touch.time ?? this.#tone.immediate()` (synth.js:1061) — `immediate()` is
`context.currentTime` (the *render* clock), not `Tone.now()`
(currentTime+lookAhead). `floorTime` then clamps to `currentTime + 1 ms`
(synth.js:558-566). Neither `soundTouch` nor the guest wire payload ever
sets `touch.time`, so every live press schedules ~1 render quantum out.
The 60 ms window only shifts when *scheduled* events' callbacks run —
loop playback fires at its exact audio `time`. Live press latency =
pointer→handler + ~1 quantum + output latency.

**`underrunDuration` units bug — auto-lite's duration leg is dead.**
`AudioPlaybackStats.underrunDuration` is **seconds** per W3C. host.js
compares the delta to `>= 40` with no `* 1000` (1440-1442):

```js
1441|        const dMs = (stats.underrunDuration ?? 0) - (autoLiteLastStats?.underrunDuration ?? 0);
1442|        distressed = dEvents >= 4 || dMs >= 40;
```

Inside a 2 s window a `dMs >= 40` means 40 *seconds* of underrun —
impossible → the duration leg never fires. Distress is detected only via
`underrunEvents >= 4` or the no-playbackStats interval fallback
(`now - lastTickAt > 2120`, 1449). The test feed
(`sample.underrunDuration >= 40`, 1436) inherits the same assumption, so
tests can't catch it — synthetic values are already inflated.
**`averageLatency`/`maximumLatency` are likewise seconds** — worth
collecting in the field (see file 07's probe plan).
