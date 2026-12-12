# Chat 3 — Phase 1 recon: audio engine / buffering / master chain / Auto-Lite

Base: `313b706` — Chat 2 committed atomically (Step 0).
Probes clean: `verify-rhythm-strip` 139/139, `verify-live-overlay` OK,
`bpm-stuck-check` OK, `recorder-quantize-check` OK — all green on the
pre-commit tree.
Empirical runs: headless Chrome **159.0.0.0** (Windows, device rate 44.1 kHz).
Two throwaway probes (`_ctx-matrix-probe.mjs`, `_hotswap-probe.mjs`) ran and
were deleted — no working-code changes beyond the Chat-2 commit.

## Block A — AudioContext, buffering, context pool, hot-swap

### Current layout

- `LITE_CONTEXT_OPTIONS` / `FULL_CONTEXT_OPTIONS` — `src/audio/engine.js:24-40`.
  Both are the same cascade today:
  `{latencyHint:'interactive', renderSizeHint:256}` → `{latencyHint:'interactive'}`
  → `{latencyHint:'balanced'}` → `{}`. Device-rate, 256-quantum preferred.
  `createContext` (`engine.js:86-95`) walks the cascade try/catch — older
  engines throw `TypeError` on unknown options (verified: a bogus
  `renderSizeHint` enum value throws `TypeError` on construction).
- Pools: `liteContext`/`liteToneContext`, `nativeContext`/`nativeToneContext`,
  `onLiteContext` (`engine.js:61-71`). `parkContext` suspends the context
  being left (`engine.js:76-82`). Wrappers are cached so a re-entry reuses
  the same `Tone.Context` — no stacked Transport/Destination singletons.
- `#pickContext()` (`engine.js:234-282`) runs inside `start()` **before**
  `tone.start()` and before any node exists. Lite → pooled lite context
  (gated by `lite.lowSampleRate`, `engine.js:239`); full → pooled native
  context; leaving lite swaps back and parks the lite context. A failed
  creation leaves whatever context Tone already had — audio still starts.
- Mode checks — hard-lite marker is `lite.coarseTouch` everywhere:
  `host.js:1723` (`tier = hard|soft|full`), `host.js:2621` (strip),
  `host.js:4815` (pad throttle), `rhythm-strip.js:896,1023` (per-step DOM
  gate), `controller.js:2395`. Effective-lite (`lite || dynLite`) gates:
  `host.js:338,353,536-539,1294,1396,3534,5457`; `effects.js:215,674`
  (`liteFx`); `synth.js:856-878`; `sampler.js:212-234,630-638`;
  `engine.js:239,293,323`; `main.js:122` (`lite ? LITE : null`).
- `detectLiteHost()` (`main.js:438-442`): `cores<=4 || memory<=4`, both
  defaulting to 8 when absent. Misses 8-core/6-8 GB Android mid-rangers and
  **all iOS** (`navigator.deviceMemory` is undefined → 8 → full).
  `?lite=` accepts only `1|true` (main.js:446) — `?lite=hard`/`soft`
  currently read as **false → Full**. The role checkbox is binary.

### Empirical — AudioContext option matrix (Chrome 159)

| options | accepted | state | baseLatency | renderQuantumSize |
|---|---|---|---|---|
| `{latencyHint:0.014, renderSizeHint:'hardware'}` | yes | running | 0.020 | 128 |
| `{latencyHint:0.012|0.015, renderSizeHint:'hardware'}` | yes | running | 0.020 | 128 |
| `{latencyHint:'interactive', renderSizeHint:'hardware'}` | yes | running | 0.010 | 128 |
| `{latencyHint:'interactive', renderSizeHint:256}` (prod) | yes | running | 0.010 | **256** |
| `{latencyHint:'interactive'}` (prod fb) | yes | running | 0.010 | 128 |
| `{latencyHint:'playback'}` | yes | running | 0.020 | 128 |
| `{renderSizeHint:'bogus'}` | **TypeError** | — | — | — |
| `{sampleRate:24000}` | yes | running | 0.0100 | 128 |

- `renderQuantumSize` is readable pre-resume and stable post-resume.
- `'hardware'` picks the device's real hardware quantum (128 on this
  desktop; on Android typically the AAudio burst size). Numeric hint sets an
  explicit quantum. No `renderCapacity` API in 159.
- `playbackStats` exists on plain `AudioContext` (Chrome 159): platform
  object `{underrunDuration, underrunEvents, totalDuration, averageLatency,
  minimumLatency, maximumLatency}` — `toJSON()` for serialization,
  `Object.keys()` returns `[]` (IDL attrs, not own props). Stats update
  ~once per second (MDN/spec). **All durations are seconds** — see Block C.
- `navigator.audioSession` absent on desktop Chrome — iOS-only API, must
  stay behind `'audioSession' in navigator` (the cue-synth.js:64 pattern).
- 1.5 s starvation-ratio dry run (Δctx.currentTime / Δperf.now, running,
  idle): **0.99999** — clean signal for the cross-browser detector.

### Tone.js 15 vs render quantum

Tone's only `128/sampleRate` dependency is in the **offline** render path
(OfflineAudioContext `updateInterval` — correct, offline always renders
128-frame quanta). The live ticker is a worker/interval clocked by
`updateInterval` — quantum-agnostic. `renderQuantumSize` is read only in
`effects.js:683` with a `|| 128` fallback (adaptive). Production has run
`renderSizeHint:256` on both pools since `8cfa408`; the whole probe suite
passes on Chrome 159 at quantum 256. **192/256 quanta break nothing** in
`AudioEngine`/`Transport`/`TouchSynth`.

### Hot `tone.setContext()` mid-session — measured, not guessed

Probe: running full session → `tone.setContext(new Tone.Context(new AudioContext()))`:

- `getTransport()`, `getDestination()`, `context.draw` are per-Context
  singletons — the swap returns a **fresh stopped Transport** (`state:
  'stopped'`, `seconds: 0`), new Draw, new Destination.
- The old context keeps `state:'running'` with its own advancing clock —
  every pre-built node (DrumMachine, pools, sampler, masterFx, buses,
  decoded players) stays bound to it: a **zombie graph** still billing the
  render thread, outputting to a context nothing hears.
- New context starts at `currentTime = 0`; `immediate()` writes onto
  old-context AudioParams land ~1.5 s in the past on the old timeline —
  right after the swap the page threw `TypeError … reading 'time'` (stale
  scheduled callbacks on torn state), while `engine.contextState` and
  `latencyInfo()` silently followed the new context — **silent total
  failure, no thrown error at the swap site**.
- AudioBuffers decoded on one context are playable on another in practice
  (Chrome/Firefox), but every *node* is context-bound — buffers are the
  small part; the rebuild is the graph.

**Verdict:** hot `setContext` is impossible without a full graph rebuild —
and the rebuild is total (Transport state, scheduled sequences, Draw,
voice pools, delay lines all die with the old context). The safe shapes:

- **At entry/restart**: `#pickContext` already does this — extend it
  (Hard-Lite option set).
- **Mid-session**: treat escalation as an **in-place session rebuild** —
  `disposePartial()` + `startAudio()` onto the pooled hard-lite context,
  replaying session state through the existing recorder/hydrate machinery
  (the same path `pendingHydrate`/`hydrateSession` uses). One-shot, rare,
  covered by the toast.
- **Live-safe knobs without a swap**: only `setLookAhead`/`updateInterval`
  (`engine.js:368-375`) — the output buffer size is fixed at construction
  forever.

## Block B — master chain, hidden latency, lite FX waste, iOS

### Output topology (`engine.js:293-330`)

- **Full**: `master Gain(0.78)` → `Compressor(−16/2.2)` → `masterFx` →
  `WaveShaper(softClipCurve, oversample:'none')` → destination.
- **Lite**: `master Gain(0.78)` → `masterFx` (lite cut stage only) →
  `Compressor(−12/4)` → destination. The compressor sits in the *limiter
  seat* and is the only dynamics node — a `DynamicsCompressorNode` carries
  ~6 ms hidden look-ahead.
- `DEFAULT_MASTER_GAIN = 0.78` (`engine.js:11`) is the same pre-shaper level
  both modes feed. The lite compressor's −12 dB/4:1 catches drum+chord
  peaks; a bare `softClipCurve` knee at ~−2 dBFS would crunch the same mix
  earlier — plan a small pre-gain (~0.8–0.9, tune on the balance probes,
  `scripts/balance/`) so the lite clipper behaves like the ducking it
  replaces. Drums run ×1.35 output (`drums.js:323`) — hottest contributor.
- `WaveShaper(oversample:'none')` has ~0 group delay — same trick full mode
  already uses in the limiter seat (`engine.js:305-309`).

### Lite FX waste audit

- `createInstrumentBus` lite: dry chains but still builds per-instrument
  input+makeup+audible gains and the highshelf darkens (pad −4.5 dB, others
  −8 dB) — `effects.js:223-243`. Bass keeps hp+biquad+darken. All single
  biquads/gains — small waste; darken shelves are skippable in lite.
- `createMasterFx` lite: **still builds bankA+bankB** — 2 DelayNodes +
  grab/fb/out gains, always recording at `grab=1` (`effects.js:698-712`) —
  plus the whole cutoff stage. Roll *is* the lite FX pad (mode chips hidden,
  mode locked 'roll', `host.js:536-539`), so the banks can't simply go —
  but they could build lazily on first hold instead of recording from boot.
  crusher/wah/dub correctly absent (`effects.js:727-763`).
- `createDrumBus` lite == full: air shelf + lowpass + makeup(baked
  drive0.4+room0.17) + audible (`effects.js:565-604`). Cheap, no waste.
- No `oversample !== 'none'` paths remain in lite (bassDrive's `2x` is
  liteFx-gated, `effects.js:340-341`).

### iOS AudioSession + 'interrupted'

- `navigator.audioSession.type='playback'` is set only on the **guest**
  side (`cue-synth.js:64`, guarded). The **host engine never sets it** —
  on iOS the ringer switch / session policy can mute the host context.
- 'interrupted' handling exists only in `cue-synth.js:151-170`
  (statechange → silence live voices; resume on visibility/devicechange/
  gesture). The host relies solely on `visibilitychange` → `beginPark`/
  `beginWake`→`resumeContext` (`host.js:5539-5623`, `engine.js:401-409`).
  An iOS 'interrupted' while the page stays **visible** (call banner, Siri,
  alarm overlay) fires no visibilitychange — the host stays silent until
  the next hide/show. **Hole**: add a raw `statechange` listener +
  a gesture-bound `resumeContext()` retry path on the host.

### Stale 24 kHz / 0.05 mentions to fix in Phase 2

- `engine.js:13-16` header: "Lite runs the whole graph at 24 kHz" — false
  since `8cfa408` (device-rate fast path).
- `engine.js:230-231`: "keep rendering at 24 kHz".
- `host.js:3880`: startup log says "24 kHz context".
- `sampler.js:141-142`: "slow 24 kHz resample".
- `effects.js:47`: `lowSampleRate` flag name lies (it's "own pooled
  context" now) + `effects.js:48` "0.05 s instead of 0.02" — actual
  `wideLookAhead` is 0.06/0.025 vs full 0.025/0.012.
- `scripts/verify-context-swap.mjs:66-71,85-97`: still **asserts 24000 Hz**
  — stale test, would fail today.
- `scripts/audio-render-probe.mjs:6-7`: "24 and 48 kHz" matrix comment.
- `PROMPT_CONTEXT.md:67`: documents 24 kHz + `'balanced'` cascade and
  lookAhead "0.03/0.012 ↔ 0.06/0.025" — code actually does
  0.04/0.018 ↔ 0.025/0.012.

## Block C — Auto-Lite mechanics and bugs

### The state machine (`host.js:343-351, 1376-1463, 3881-3885, 5706-5714`)

- `AUTO_LITE_OFF` = static `lite` || `?autolite=0` || `navigator.webdriver`.
  Armed after `startAudio()` in full mode: `setInterval(autoLiteTick, 2000)`.
- `autoLiteTick(sample)` early-returns on `!audio || dynLite ||
  autoLiteLocked` and on hidden/parked — **the machine stops completely
  once stage 2 lands**; a stage-3 escalation needs this guard restructured
  (keep ticking while `dynLite && autoLiteStage >= 2`).
- Stages: `1` → `setLookAhead(0.05, 0.02)` + log; `2` →
  `setLiteMode(true,{auto:true})` → FX park + poly caps + `is-lite` +
  pill 'lite · auto' + `.pill--auto` + toast + `broadcastState({lite})` +
  `setLookAhead(0.04, 0.018)`.
- Manual `setLiteMode(false)` sets `autoLiteLocked` — a "Back to full"
  button reuses exactly this path.

### Bug 1 — `underrunDuration` seconds vs ms

`autoLiteTick` reads `stats.underrunEvents` and `stats.underrunDuration`
(`host.js:1431-1439`), comparing `dMs >= 40` against what it thinks are ms.
Per the Web Audio 1.1 spec (`AudioPlaybackStats`) the field is **seconds**,
updated ~1 Hz — the comparison needs 40 s of underrun inside a 2 s window:
**dead code path today; only `dEvents >= 4` and the >2120 ms tick-drift
fallback ever fire.** The legacy `playoutStats` (ms units) was removed in
Chrome M147 — that's how the unit skew got in. Fix: normalize at the
source (`stats.underrunDuration * 1000`) and keep the synthetic contract in
ms — `verify-dynamic-lite.mjs:84` feeds `{underrunEvents:6,
underrunDuration:80}`; either keep the key name or rename to
`underrunDurationMs` and update the probe in lockstep. Note
`perf-probe.mjs:232-233`/`audio-render-probe.mjs:252` mislabel the same
field "underrunMs" — tooling has the same unit bug.

### Bug 2 — lookAhead regression across stages

- full start: `0.025 / 0.012` (`engine.js:323-326`)
- auto stage 1: `0.05 / 0.02` (`host.js:1450`)
- auto stage 2 / manual soft-lite: `0.04 / 0.018` (`host.js:1392`)
- static lite: `0.06 / 0.025` (`engine.js:323-326`)

Stage 2 **narrows** the window stage 1 just widened — non-monotonic. Live
touches ride `tone.immediate()` (`synth.js:1130,1201,1232,1247,1261`;
`sampler.js:671,830,853`) so lookAhead only moves the Transport scheduler
window + Draw paints — never touch latency. Monotonic proposal:
`Full 0.025/0.012 → Soft 0.05/0.02 → Hard 0.06/0.025`, with soft-lite
keeping the widened window instead of relaxing.

### Cross-browser starvation detector (for iOS Safari / old Chrome)

All inputs already reachable via `engine.tone.getContext().rawContext`
(add a small `engine.clockProbe()` → `{state, currentTime}` for hygiene):

- Per 2 s tick with `rawContext.state === 'running'`:
  `ratio = ΔrawContext.currentTime / Δ(performance.now()/1000)`;
  `ratio < ~0.90` ⇒ distressed window (audio thread starving / output
  device stalled).
- Discard the first ~1 s after start/resume — reuse
  `resetAutoLiteBaseline()` (host.js:1459-1463, called on `beginWake`,
  host.js:5589); stamp a fresh `clockBaseline` there and at timer arm.
- Keep the existing `>2120 ms` tick-lateness as a secondary main-thread
  signal; `playbackStats` deltas remain the primary signal where present
  (with the seconds→ms fix above).
- Verified: idle ratio over 1.5 s ≈ 0.99999 on Chrome 159.

### Toast / pill surface

`showLiteToast(text)` → `#host-toast` (`index.html:141`, `.toast`,
`style.css:667-683`): text-only, `pointer-events:none`, auto-hides 3.5 s,
shared with `view.notify()`. For 6A's "return to Full" affordance: extend
the same element with an optional action button (`pointer-events:auto` on
the button only), wired to `setLiteMode(false)` — which also sets
`autoLiteLocked`, matching the product decision exactly. `paintLitePill()`
(`host.js:1340-1357`) already renders `lite · auto` + `.pill--auto` — a
third stage needs a label variant ('safe mode' copy TBD in Phase 2).

## Recommended architecture

### Tiers

| tier | entry | context | graph | lookAhead/interval | exits |
|---|---|---|---|---|---|
| Full | default, `?lite=0` | `nativeContext` (interactive+256) | all FX | 0.025/0.012 | — |
| Soft-Lite | `?lite=soft`, pill, auto stage 2 | same full context | FX parked via `setLite(true)`, poly caps, short tails | 0.05/0.02 | pill→Full (locks auto), stage 3 |
| Hard-Lite | checkbox/`?lite=hard`/auto-detect, auto stage 3 | pooled lite ctx — **new cascade**: `{latencyHint:0.012–0.015, renderSizeHint:'hardware'}` → `{'interactive',256}` → … | lean build (LITE flags) | 0.06/0.025 | restart only |

- 2B (buffer): Hard-Lite cascade starts with the numeric-hint +
  `'hardware'` quantum — controlled output buffer at device rate; the
  'interactive'+256 option stays as fallback for engines without enum
  support. Verified accepted on Chrome 159; bogus enum throws (cascade
  covers).
- 4B (Bluetooth UX): no UI changes — `audibleTime()` already anchors
  playheads/stamps to the heard clock (`engine.js:171-190`).
- 6A cascade: `stage 0 →1` widen lookAhead → `→2` Soft-Lite + toast → `→3`
  in-place rebuild onto the Hard-Lite context (disposePartial + startAudio;
  loops/state replay via the hydrate machinery). Gate each escalation on
  `≥2` consecutive distress windows after a ≥1 s post-arm grace.
- Auto-lite stays OFF under static `lite` (already) and under `?lite=soft`
  should arm with `autoLiteStage` pre-set to 2 so only stage-3 can fire.

### Chat-4 seam (native synth)

`TouchSynth`/`PadSampler` plug into the graph behind the **Chat-2 lease
contract** — `leases()`, `release(id,when)`, `releaseMatching`,
`releaseOwner`, `genOf`, `bumpGen`, `soundingNotes()`, `setLite`,
`silence()`, `dispose()`, plus `attack(touch)`/`release` called from
`soundTouch`. A native engine just implements that surface against
`instrumentBus` inputs; `cue-synth.js` is the reference pure-WAA voice
pool, `sampler.js:628-639`'s `#useNative` path is the in-tree precedent.
Watchdog/recorder/host need zero changes if the contract holds.
Export (`export-loop.js:206-232`) renders on `tone.Offline` — always full
quality, untouched by lite tiers.

## Phase 2 plan (files → changes → tests)

1. `src/audio/engine.js`
   - `HARD_LITE_CONTEXT_OPTIONS` cascade `{latencyHint:0.014,
     renderSizeHint:'hardware'}` → `{'interactive',256}` → `{'interactive'}`
     → `{'balanced'}` → `{}`; rename stale flag `lowSampleRate` → e.g.
     `ownContext` (update `effects.js:47` LITE + `#pickContext` read).
   - Lite limiter seat: `preGain` + `WaveShaper(softClipCurve,2048,
     oversample:'none')` replacing `oneDynamics`'s `Compressor`; pick the
     pre-gain on a balance probe.
   - `navigator.audioSession.type='playback'` (guarded) before context use.
   - `clockProbe()` → `{state, currentTime}`; keep `playbackStats()` but
     return `underrunDurationMs` (×1000) — or normalize at the caller.
   - Raw `statechange` listener surface → notify host on `'interrupted'`.
   - Header comments: drop 24 kHz claims.
2. `src/views/host.js`
   - `autoLiteTick` restructure: keep ticking at stage ≥2; normalize
     stats→ms; add clock-ratio distress; 1 s post-arm grace; stage-3 →
     `rebuildIntoHardLite()` (disposePartial + startAudio + state replay +
     one-time toast), guarded `autoLiteEscalated` so it can't loop.
   - `setLiteMode` lookAhead → monotonic `0.05/0.02` on soft.
   - Toast action variant + 'Back to full' button → `setLiteMode(false)`.
   - `resumeContext` retry on next trusted gesture after 'interrupted' +
     `releaseHeldInputs()` on that state. Fix "24 kHz" log line.
   - `?lite=soft` start: build full rig + `dynLite` on + `autoLiteStage=2`.
3. `src/main.js` — `?lite=0|1|soft|hard` (`1`/`true`/`hard` → lean rig,
   `soft` → soft-lite start, `0` → full); `detectLiteHost()` → tier
   (`pointer:coarse`/UA-mobile + cores/mem), checkbox stays the manual
   hard override.
4. `src/audio/effects.js` — fix `lowSampleRate`/`wideLookAhead` comments;
   optional lazy roll banks or hard-lite kill (measure first).
5. `src/audio/cue-synth.js` — no change needed (already sets audioSession,
   handles 'interrupted'); keep contract parity.
6. `PROMPT_CONTEXT.md` — refresh lite/auto-lite/context-pool sections.

### Test plan

- `verify-context-swap.mjs` — update: lite asserts device-rate +
  `renderQuantumSize` expectation; keep ≤3-context invariant.
- `verify-dynamic-lite.mjs` — update sample contract (`underrunDurationMs`),
  new lookAhead expectations (0.05/0.02 soft), assert toast action exists
  and locks auto on tap.
- New `verify-auto-lite-stages.mjs` — stage 0→1→2→3 via `autoLiteSample`
  (extend hook with `{clockRatio}`), rebuild-once guard, toast button.
- New `verify-lite-entry.mjs` — `?lite=0|1|soft|hard` landing states +
  detectLiteHost tier matrix (inject navigator props).
- `latency-probe.mjs`/`perf-probe.mjs`/`audio-render-probe.mjs` — rename
  the 'underrunMs' reads to seconds semantics; keep numbers comparable.
- Re-run: verify-rhythm-strip, verify-live-overlay, bpm-stuck-check,
  recorder-quantize-check, stuck-note-probe (watchdog intact through the
  rebuild path).

### Open product questions for Phase 2 sign-off

- Pre-gain value before the lite soft-clip (start 0.85 — measure).
- Lazy roll banks vs always-recording in hard-lite (CPU vs first-tap latency).
- `?lite=soft` + auto cascade armed at stage 2 — confirm UX copy
  ('lite · auto' pill + toast wording, e.g. 'safe mode' for stage 3).
- detectLiteHost tier cut-lines for iOS (UA-sniff `iPhone|iPad|iPod` → at
  least soft, or rely on auto cascade only?).
