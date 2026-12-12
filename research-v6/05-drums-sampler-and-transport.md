# 05 — Drums, sampler & the transport

Scope: `src/audio/drums.js` (783), `src/audio/sampler.js` (852),
`src/views/host.js` transport/sample paths. `main @ 8cfa408`.

## DrumMachine — one Tone.Sequence on '16n' (drums.js:415-460)

```js
415|    this.#sequence = new this.#tone.Sequence(
416|      (time, step) => this.#tick(time, step),
417|      Array.from({ length: STEPS }, (_, i) => i),
418|      '16n',
419|    );
```

`setLength` rebuilds the sequence and re-anchors with `start(0)` — not
`start()` — so the pattern index stays the *absolute* transport step
(451-459):

```js
451|    this.#sequence = new this.#tone.Sequence(
452|      (time, step) => this.#tick(time, step),
453|      Array.from({ length: next }, (_, i) => i),
454|      '16n',
455|    );
456|    // start(0), not start(): the pattern index must stay the absolute
457|    // transport step or the drum grid, the bar readout and the note loop
458|    // drift apart by however far the transport had already run.
459|    if (wasRunning) this.#sequence.start(0);
```

## The step→paint path: context.draw, not setTimeout (drums.js:584-604)

```js
584|  /**
585|   * One repaint per sounding step, keyed to the audio clock: the machine's
586|   * own context.draw fires the callback on the context tick just before the
587|   * hit sounds (~8 ms of anticipation), replacing the manual setTimeout +
588|   * rAF hop. Tone.Draw — the module-level const — is bound to the default
589|   * context a lite swap parks, so its clock would freeze the UI; the node's
590|   * own Draw always ticks where the sequence does. The #onStep guard keeps
591|   * Tone.Offline exports — which never wire a step callback — away from
592|   * Draw entirely.
593|   */
594|  #schedulePaint(step, time) {
595|    if (!this.#onStep) return;
596|    this.#output.context.draw.schedule(() => this.#onStep?.(step, time), time);
597|  }
599|  #cancelPaints() {
600|    // Draw.schedule returns no per-event handle — cancel(after) is wholesale.
601|    // cancel(0), not cancel(now): now() includes lookAhead and would leave a
602|    // paint already queued inside [currentTime, currentTime + lookAhead].
603|    // Nothing else in the app uses Draw, so clearing all of it is safe.
604|    this.#output.context.draw.cancel(0);
```

This is the `highlightStep` entry into file 04 — the `atTime` it passes is
the step's audio-clock time, letting `highlightStep` compute `frac` (the
lead/lag of the callback) and the host rAF drive take over from there.
The lite context swap is *why* `this.#output.context.draw` (the node's own
context) is used rather than module-level `Tone.Draw` (bound to the parked
default context — would freeze the UI under lite).

`silence()`/`stop()` (556-582): `stop` sets `#running=false`, stops the
sequence inside try/catch (a zero-time start can ask for `time < 0`),
resets `#currentStep=-1`, `#cancelPaints`, `#onStep?.(-1)`.

## Sample loading & the player pool (drums.js:607-654)

```js
607|  /**
608|   * Replace synthesised voices with a small pool of Players sharing one buffer.
609|   * The pool is allocated once; each hit only calls `start` on the next player.
610|   * A track that fails to load keeps its synthesised voice.
611|   */
612|  async loadSamples(urlsByTrack = SAMPLE_URLS) {
...
622|          const buffer = new this.#tone.ToneAudioBuffer();
623|          await withTimeout(buffer.load(url), LOAD_TIMEOUT_MS);
624|          if (!buffer.loaded || !(buffer.duration > 0)) throw new Error('empty buffer');
625|          let playBuffer = buffer;
626|          if (id === 'clap') {
627|            const trimmed = trimClap(this.#tone, buffer);
628|            playBuffer = trimmed.buffer;
629|            this.#clapLead = trimmed.skipped;
630|          }
631|          const gain = new this.#tone.Gain(SAMPLE_GAIN[id] ?? 0.7).connect(
632|            id === 'snare' ? this.#snareShape : id === 'clap' ? this.#clapShape : this.#output,
633|          );
634|          const rawCtx = this.#output.context.rawContext;
635|          const slots = Array.from({ length: SLOTS_PER_TRACK }, () => {
636|            const slotGain = rawCtx.createGain();
637|            slotGain.connect(gain.input ?? gain);
638|            return { gain: slotGain, source: null };
639|          });
```

Synthesised fallbacks: `kick` MembraneSynth (325), `snare` NoiseSynth +
lowshelf/airshelf (335-339), `hat`/`openhat`/`cowbell`/`rimshot` MetalSynth
(345-402), `clap` NoiseSynth + highshelf (355-357), `tom` MembraneSynth
(382). On lite, the *kit still loads* — only the drum FX chain is leaner
(host.js:3794-3796 comment: *"Lite still loads the full kit — only the
drum FX chain is leaner"*).

## PadSampler — `#when`, the trigger floor (sampler.js:599-655)

```js
599|  /**
600|   * Lower bound for trigger times: on a live context a past time must clamp
601|   * to now+1ms or the start bursts immediately. Offline renders skip the
602|   * floor — the offline clock runs ahead of event times and clamping smears
603|   * hits. The context is the node's own, never the global getContext() —
604|   * the chat-2 lesson: an offline render swaps the global one.
605|   */
606|  #when(time) {
607|    const context = this.#output.context;
608|    const floor = context.isOffline ? 0 : (context.rawContext?.currentTime ?? 0) + 0.001;
609|    return Math.max(floor, Number.isFinite(time) ? time : this.#tone.immediate());
610|  }
```

`#when` is the sampler's latency floor — any scheduled time in the past is
clamped to `currentTime + 1 ms`. Compare with `PerformanceRecorder.#posNow`
which reads the *audible* clock (≈30-250 ms behind render). A *live* pad
tap reaches `#when` with `time = undefined` → `this.#tone.immediate()`
(render clock) — i.e. live sampler hits schedule ~`lookAhead` out and then
wait base+output latency, *but* the *recorded* hit that lands in the loop
is stamped off `audibleTime`. That asymmetry is a candidate contributor to
symptom 1's felt latency.

`trigger` (617-655+): ensures the pad is loaded (`#ensureLoad` — lazy
decode per pad, parked taps flush on settle), chokes the same pad's slots
(`CHOKE_SECONDS` fade), then picks `pad.pool[pad.cursor % len]` and ramps
its gain — the pool-per-pad `Native` engine keeps hits cheap (567-596).
`release`/`releasePad` (746-780) ride `pad.spec.release` /
`GATE_RELEASE_SECONDS` fade; `releaseMatching(prefix)` (813-819) kills a
loop-family; `stopAll`/`dispose` (822-850) hard-stop.

`syncOf`/`phase/cycle` (467-535) land beat-synced pads on the caller's
playhead position — `clock.getTicksAtTime(this.#tone.now()) * grainSize`
advances the buffer pos (470); `sampleLoopClock` (host.js:1812-1826) is
the host-side caller that feeds `fireSample` (1833).

## Transport control (host.js:2465-2470, 4715-4733)

```js
2465|  function ensureTransport() {
2466|    if (!audio || audio.engine.transportRunning) return;
2467|    audio.engine.startTransport();
2468|    paintTransport(true);
2469|    pulseNow(true);
2470|  }
```

```js
4715|  /** Play/Stop is shared: the topbar button, the drum machine button, and guest toggles all land here. */
4716|  function toggleTransport() {
4717|    if (!audio) return;
4718|    if (audio.engine.transportRunning) {
4719|      audio.engine.stopTransport();
4720|      audio.synth.releaseMatching('loop:');
4721|      // The clock reset to tick 0: re-anchor every loop strip into the first
4722|      // cycle, or a note armed at bar N stays silent for N bars after resume.
4723|      for (const recorder of audio.loops.values()) recorder.rearm();
4724|      highlightStep(-1);
4725|      pulseNow(true);
4726|      paintTransport(false);
4727|    } else {
4728|      audio.engine.startTransport();
4729|      paintTransport(true);
4730|      pulseNow(true);
4731|    }
4732|    publishHarmony();
4733|  }
```

`stopTransport` → `releaseMatching('loop:')` silences all loop voices, then
`recorder.rearm()` re-anchors every loop's armed `scheduleRepeat` because
the transport reset to tick 0 (an 'on' armed at bar N would otherwise sit
silent for N bars). `highlightStep(-1)` parks the strip; `pulseNow(true)`
ships a *reliable* boundary tick to guests (file 06).

`engine.rewindTransport` (engine.js:411-421) stops then
`transport.position = 0` — the "park at loop top" used on stop.

## BPM (host.js:2292-2340 area + engine.js:342-363)

`engine.setBpm` cancels in-flight preview ramps then writes
`transport.bpm.value` and `masterFx.setBpm`. `previewBpm` `rampTo`s the
transport without committing `#bpm`/`masterFx` (a held stutter must not
re-grab its slice per slider tick). `previewSharedBpm`/`commitSharedBpm`
(host.js:2292-2340) wrap those for the UI, and `pulseNow`/`paintNotePlayhead`
ship `bpm: displayBpm()` on every wire pulse so guests pace the same rate.

## Latency/crackle notes for this layer

- Drum paint anticipation is fixed ~8 ms (context.draw before the hit) —
  tight, and *not* jittery like a rAF hop; playhead lag lives in the
  *drive* layer, not here.
- `updateInterval`/`lookAhead` (file 02) gate how often `#tick`'s callback
  fires — under lite's `0.06/0.025` window each tick is scheduled ~60 ms
  ahead of its audio time; that window is where crackle-vs-latency is
  traded.
- Sampler hits are the *only* live sound that doesn't route through the
  instrument bus (host.js:3754-3756 comment — SOLO must not mute itself).

## Follow-up findings (clarifying questions)

**`toggleTransport` Stop leaks a sounding gate-pad loop voice.** The stop
path (host.js:4719-4723) calls `audio.synth.releaseMatching('loop:')` —
synth voices only — and `recorder.rearm()` (synth.js:2274-2281) is pure
transport housekeeping (`#disarmLoop() + #syncTick()`), containing **no**
sampler release. A loop gate-pad voice `loop:{player}:{voiceId}` sounding
at Stop keeps ringing: the transport halts so its scheduled 'up' release
never fires, and nothing calls `audio.sampler.releaseMatching('loop:')`.
It dies only when the same pad re-triggers (pool choke) or its recorder
mutates (`restoreEvents`/`removeNote`/`setLoopSteps`/`clear`). A one-shot
self-ends; a **gate pad rings indefinitely — real stuck-sound hole**
(symptom 3), gate-pad-specific. Fix surface: `toggleTransport` should
`audio.sampler.releaseMatching('loop:')` alongside the synth call.

**`oversample` inventory — Lite carries zero oversampling shapers.** The
only two `oversample` writes in `src/`:

```js
engine.js:309      this.#limiter.oversample = 'none';        // full-mode shaper limiter
effects.js:341     if (bassDrive) bassDrive.oversample = '2x';
```

`bassDrive` is `liteFx ? null : keep(new tone.WaveShaper(...))`
(effects.js:339-341) — **null in Lite**. So the `'2x'` node exists only in
Full, and even there it's starved by the `driveIn` Gain(0) gate until
drive > 0. `#snareShape`/`#clapShape`/`#snareAir`/`bassHp`/`driveHp`
(drums.js:335-357, effects.js:328-347) are **BiquadFilters**, not
WaveShapers — no oversample cost; they persist in lite by design (drums
chain is "leaner, not empty"). Lite's only dynamics processor is the
single post-FX `Compressor` (oneDynamics).

**Synthesised drum fallbacks are fully evicted after the 808 load.**
`loadSamples` (drums.js:644-646) runs `disconnect() + dispose() + delete`
per track that loaded — the `MembraneSynth`/`MetalSynth`/`NoiseSynth`
fallback leaves the graph entirely. A track that *failed* keeps its synth
voice and stays `tracks[id] = 'synth'` (610, 649-650).
