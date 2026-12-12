# 01 — Crackle returned in `Full` audio mode

Research target: audible crackle/underruns are back in **Full** mode (not Lite). This file hands Gemini Deep Research the measured evidence, the architecture of the output path, the regression window, and ranked hypotheses with verification steps.

## 1. Measured evidence (this machine, Chrome headless, 48 kHz device)

### 1a. Live stress run — Full rig, busy session (~7.4 s window)

Load: 8-track drum grid (kick×8, snare×4, hat×16, clap×2, openhat×2, tom×2, cowbell×2, rimshot×3 per 32 steps), BPM 132, 14 attack/move/release bursts across all 5 instruments (chords + slides), host recorder armed with 17 notes, notes sheet DOM open.

| Metric | Value | Reading |
|---|---|---|
| `playbackStats.underrunEvents` Δ | **+150 events / 1 500 ms lost** | ~20 % of the window was broken audio |
| `clockProbe` ratio (ctxTime ÷ wallTime) | **0.841** | render thread ran 16 % behind real time — classic starvation |
| `PerformanceObserver('longtask')` | **0 tasks ≥ 50 ms** | main thread was NOT blocked |
| `synth.attack` | n=79, avg 1.9 ms, max 18.6 ms | moderate JS cost |
| `synth.move` | n=84, avg 1.3 ms, max 18.9 ms | moderate JS cost |
| `synth.release` | n=71, avg 0.55 ms, max 11.4 ms | cheap |

**Key interpretation:** zero longtasks + clock ratio 0.84 ⇒ the underruns are **audio-render-thread DSP starvation**, not main-thread jank. Any fix targeting JS scheduling alone will miss the cause.

### 1b. Context telemetry per rig

| Rig | sampleRate | baseLatency | outputLatency | audibleDelay | lookAhead | updateInterval |
|---|---|---|---|---|---|---|
| Full | 48 000 | 10 ms | 40 ms | 40.5 ms | 0.025 | 0.012 |
| Soft-Lite | 48 000 | 10 ms | 40 ms | 40.9 ms | 0.05 | 0.02 |
| Hard-Lite | 48 000 | 20 ms | 48 ms | 59.4 ms | 0.06 | 0.025 |

- **Hard-Lite now runs at device rate (48 kHz), not 24 kHz** — `latencyHint:0.014` + `renderSizeHint:'hardware'` resolves to whatever the device gives (here 20 ms base). The "critical note" in the brief is confirmed: do not assume a 24 kHz lite context anymore.
- `audibleDelayMs` ≈ outputLatency: the DAC pipeline adds ~40–60 ms behind the render clock; underruns therefore surface *later* than the graph events that cause them.

### 1c. Render-probe matrix (`scripts/audio-render-probe.mjs`)

Underrun events per 5 s, same Chrome, same machine:

| Scenario | rate | quantum | idle | load/post-release | notes |
|---|---|---|---|---|---|
| bare context | 48k | 128 | 0 | — | empty graph never starves |
| bare context | 24k | 128 | 0 | — | |
| lite rigs | 24k/48k | 128 | 0 | — | lite graph fits 128-frame budget |
| **full-48k @ q=128** | 48k | 128 | **54–96** | 228–323 | **starves even idle** |
| **full-48k @ q=256 (balanced)** | 48k | 256 | **0** | — | **fixed** |
| full-48k @ q=256 (interactive) | 48k | 256 | 1 | — | |
| full-24k @ q=128 | 24k | 128 | 0 | — | half rate halves DSP cost |
| keepalive-full-48k @ q128 | 48k | 128 | 64 | 323 | keepalive osc churn: oscRun=86, restarts=152 |

At 48 kHz a 128-frame quantum is 2.67 ms of wall budget; 256 frames is 5.33 ms. The Full graph does not fit 2.67 ms; it fits 5.33 ms.

## 2. Output path architecture (verified from source)

`src/audio/engine.js`:
- `FULL_CONTEXT_OPTIONS` (engine.js:43-47): `{latencyHint:'interactive', renderSizeHint:256}` → fallbacks shed flags. `LITE_CONTEXT_OPTIONS` (30-36): `{latencyHint:0.014, renderSizeHint:'hardware'}` → … → `{}`.
- `#pickContext()` (engine.js:267-315): full gets a **managed device-rate context**; lite gets a pooled separate context; `parkContext()` suspends the outgoing context (kept for re-entry — Chrome caps live contexts).
- Master chain (engine.js:334-370): `master Gain(0.78)` → `Compressor(-16 dB, 2.2, atk 12 ms, rel 220 ms, knee 8)` → `masterFx` → **`WaveShaper(softClipCurve, 2048)` oversample 'none'** → destination. The soft-clipper (knee 0.79, ceil 0.98, engine.js:48-67) replaced the lookahead Limiter — zero group delay, ~12 ms → ~6 ms chain latency.
- `playbackStats()` (engine.js:224-236) and `clockProbe()` (241-244) are the two starvation accessors — Chrome `playbackStats` exposes `underrunEvents` + `underrunDuration` (SECONDS in current API).
- Scheduling window (engine.js:357-366): full 25 ms lookAhead / 12 ms updateInterval; wide lite 60/25 ms.
- `previewBpm` (engine.js:403-411): step-writes `bpmParam.value` — **never** `setTargetAtTime`: TickParam used to expand one setTarget into ~51 linearRamp events and wedge `forEachTickBetween` (getDurationOfTicks→0 → main-thread wedge). This is the *most recently fixed* crackle-adjacent bug.

`src/audio/effects.js` (convolver/oversample audit):
- Two **shared send convolvers** remain on the instrument bus — `roomReverb` + `hallReverb`, IRs trimmed to ~1.3 s/2.9 s (effects.js:267-273). They replaced four private convolvers. Drum convolver was fully removed (fbfc237) — silence gates feed makeup instead.
- Lite builds **zero** convolvers (effects.js:46, 273: "instruments run dry").
- **Only one oversampled node: `bassDrive.oversample = '2x'`** (effects.js:341) — the bass waveshaper in Full mode doubles its internal rate. Everything else is `'none'` or default.
- Master FX has silence gates on cutoff/hipass/crush/wah + dual-bank stutter + dub delay — idle FX ≈ free (fbfc237).

`src/audio/drums.js`: `#triggerSample` uses raw `createBufferSource` + per-track gain slots — cheap; `#tick` iterates 8 tracks/step, triplet hits divide the 16th.

## 3. Regression window (git log, newest first)

| Commit | Touches | Why it matters for crackle |
|---|---|---|
| `e019c8f` | previewBpm→step-writes (TickParam wedge fix); kick SAMPLE_GAIN 0.62→0.84; DrumMachine output 0.65→0.85; bassHp 40→48 Hz; drum makeup ×0.85→0.9; BASS voice −4.5→−6.5 | Fixed the JS wedge; but **+2.7 dB kick, +2.3 dB drum bus, +0.9× makeup** push the soft-clipper harder *and* louder tails keep more sources alive → more render-thread work per quantum |
| `3b3834e` | defaultLevels pad 0.45→0.6, organ/kalimba/synth 0.8→0.88; LITE_PRE_GAIN 1.15→1.0; bassHp 32→40 Hz | Louder pads/keys → denser summed mix → clipper knee entered more often; more sustained partials |
| `fbfc237` | drum convolver + waveshaper removed; silence gates added | Big DSP win already banked — not a suspect |
| `2f0c862` | `FULL_CONTEXT_OPTIONS` added (256-frame hint) | The original crackle fix; see hypothesis H1 |

## 4. Ranked hypotheses

- **H1 — `renderSizeHint:256` is not honored on this engine.** Chrome may ignore the hint (older builds, platform back-end, or option dropped by the cascade). If the live context is actually 128-frame, the probe matrix says crackle is *guaranteed*: 54–96 underruns/5 s idle. **Verify:** there is no `renderQuantumSize` getter — infer: create `new AudioContext({latencyHint:'interactive', renderSizeHint:256})`, measure `baseLatency` (256→≈5.3 ms render quantum; 128→2.67 ms; our measured 10 ms base ≈ 2×256-frame pipeline vs ~4×128 — ambiguous) **or** diff underruns vs a forced default context. Direct check: run `audio-render-probe` with patched `FULL_CONTEXT_OPTIONS` (remove renderSizeHint) — if numbers match today's run, the hint was dead.
- **H2 — DSP budget regressed post-`2f0c862`.** The last two commits raised kick +2.7 dB / drum bus +2.3 dB / makeup +~5 % and bassHp 40→48 Hz (more low-mid content survives the HPF). Louder mix ⇒ more sustained voices alive per bar (voices decay to silence slower, oscillators run longer) and the soft-clipper's tanh region is entered more often — cheap per-sample but nonzero. Combined with keepalive voice churn (oscRun 86, **restarts 152** in keepalive-full-48k@q128), the graph may simply exceed the quantum under load.
- **H3 — Keepalive/voice churn.** `keepalive-*` rows show the keepalive mechanism restarts oscillators (152 restarts/5 s worst case). Each restart is node churn inside the render quantum. If the returned crackle correlates with gesture endings (post-release 323/5 s), suspect the voice-release → keepalive path.
- **H4 — Silent starvation from a *parked* context still rendering.** `parkContext` suspends, but if a context swap strands a still-running graph (failed suspend, or a context created outside `#pickContext`, e.g. `cue-synth.js:68` creates its own `AudioContext({latencyHint:'interactive'})`), two graphs compete for the render thread. Audit: count live `AudioContext`s in-session (`node-leak-probe`).
- **H5 — Lite↔Full context-pool edge.** After a lite session, `nativeToneContext` re-entry restores the managed context; a failed `createContext` keeps Tone's default (probably 128-frame on desktop). If the crackle only appears *after* a lite round-trip, this is the path.

## 5. What the data rules out

- **Main-thread long tasks** — zero ≥50 ms during 150 underruns. Not a JS-blocked-scheduler problem.
- **Lite rigs** — 0 underruns even at 128-frame quantum; the lite graph is within budget. The complaint is Full-only.
- **Convolvers** — only 2 shared sends remain (pad/kalimba wet); drums' is gone; can't explain a *returned* crackle unless reverbs are run at high wet. Worth measuring `reverb-perf-check` anyway.
- **Oversampling** — single `2x` site (bass drive) — bounded cost, but check it isn't on a *hot* path: bass waveshaper processes every bass partial.

## 6. Suggested next probes for Gemini to design

1. Quantum inference probe: for each `FULL_CONTEXT_OPTIONS` candidate, create the raw context, log `sampleRate/baseLatency/outputLatency`, run 10 s busy-session, report underruns — builds a hint→quantum→underrun truth table.
2. Voice-count probe: instrument `synth.attack/release` + drum `createBufferSource` to count *live* sounding nodes per 16th; correlate underrun bursts with live-node spikes (node-leak-probe.mjs counts by stack already).
3. Keepalive audit: find the keepalive oscillator mechanism (`oscRun=86`, `restarts=152`) — likely `native-synth` choke fades (`fadeFor` 12–35 ms) or preview drones; measure whether restarts ride the render thread.
4. `cpu-sampler.mjs` + `perf-probe.mjs --sampler`: attribute render-thread % per subsystem (voices vs FX vs convolvers).
5. A/B the last two commits: `git worktree` at `3b3834e` vs `e019c8f`, same stress script → underrun diff isolates the gain bump's DSP cost.

## 7. Fix directions (ranked, non-mutually-exclusive)

1. Force-verify the 256-frame quantum; if the hint is flaky, fall back to `latencyHint:0.01`-style numeric or accept `'playback'` on weak devices (trades latency for quantum size).
2. Add a Full-mode *second* context tier: if `playbackStats` shows sustained underruns (autoLite already exists — `autoLiteStage`), drop to a "safe-full" rig at device rate with `renderSizeHint:512`.
3. Reduce concurrent oscillators: cap pooled voice count adaptively, shorten voice release tails, audit keepalive restarts.
4. Re-price the e019c8f gain bumps against clipper headroom — the mix now peaks +0.3 dBFS *before* the shaper (see 04-mix-balance for the measured +0.3 dB raw peak).

## 8. Source references

- `src/audio/engine.js` — context cascade, master chain, playbackStats/clockProbe, lookAhead tiers, previewBpm TickParam fix.
- `src/audio/effects.js` — `makeupFromWets`, silence gates, `bassDrive` 2x, shared reverbs (lines ~267-273, 341, 741).
- `src/audio/drums.js` — `#tick`/`#hit`/`#triggerSample` (lines 696-760), `#schedulePaint`.
- `src/audio/synth.js` — voice pools (full `{pad:16,organ:16,kalimba:8,synth:12}`, lite `{8,8,5,6}`), `createPooledVoice`, BASS_PARTIALS 12-partial stack.
- `src/audio/native-synth.js` — hard-lite backend, `fadeFor` 12–35 ms choke fades, PeriodicWave WeakMap cache.
- `src/audio/cue-synth.js:68` — separate guest `AudioContext({latencyHint:'interactive'})` — outside the managed pool.
- Probes: `scripts/audio-render-probe.mjs` (matrix above), `scripts/perf-probe.mjs`, `scripts/node-leak-probe.mjs`, `scripts/cpu-sampler.mjs`, `scripts/latency-probe.mjs`, `scripts/balance/*`.

## 9. Follow-up measurements — verified on `main` (post-dossier)

- **H1 RESOLVED — the hint is honored.** Live host context: `renderQuantumSize=256`, `baseLatency=10 ms`, `outputLatency=40 ms`, 48 kHz, `running`. `FULL_CONTEXT_OPTIONS` go straight into the native ctor: `new Ctor(options)` at `src/audio/engine.js:275-276` where `Ctor = globalThis.AudioContext` (no `standardized-audio-context` — `typeof standardizedAudioContext === 'undefined'`; Tone 15 `Context` only wraps it). The q=128 rows in the matrix above were the probe's *default* contexts, not the app's. So idle crackle at Full cannot be quantum starvation at q=256 — the live crackle is **load-driven**.
- **Context audit (ctor-patched):** boot creates exactly 2 contexts — `[q128 suspended]` (parked hard-lite pool, created at boot) + `[q256 running]` (Full). `autoLiteSample` escalation to stage 2 → `[susp q128, susp q256, running q128]`: the Full context is parked (suspended), the hard-lite rig gets a *new* q128 context — the boot-parked pool entry stays suspended, unused. Back to Full → `[susp q128, running q256(orig), susp q128]`: the original full context resumes. Max 3 contexts, **exactly one ever `running`** — parked contexts bill no render callbacks. No leak on Full→Hard→Full. `cue-synth.js:68`'s own `AudioContext` exists **only on the controller path** (`src/views/controller.js:10,2267` — lazy on first pad touch); host never creates it.
- **A/B `3b3834e` vs `e019c8f` (same stress, q=256, 2 runs each):** 40, 41 vs 0, 42 underruns /3.6 s — **statistically indistinguishable** (same-build spread 0→42 exceeds any between-commit delta). `e019c8f` changed only gains + `previewBpm` step-writes (main-thread fix) + sampler gate-loops — zero DSP-graph change. The gain bumps did NOT cost render budget; **H2 weakened** — crackle is structural (graph size + keepalive), not level-driven.
- **Node-cost isolation (full graph, forced q=128, 48 kHz, 5 s windows; single runs, noisy ±40):**

  | arm | idle underruns | post-release | restart calls |
  |---|---|---|---|
  | base | 7 | 333 | 152 |
  | convolvers→Gain passthrough | 0 | 350 | 152 |
  | `bassDrive.oversample` forced `none` | 54 | 342 | 152 |
  | keepAlive `restart` stubbed | 85 | 131 | 52 |
  | noconv + ka-off | 0 | **4** | 52 |
  | noconv + no-os2x | 4 | 359 | 152 |

  Attribution: **post-release ≈ 60 % keepAlive restarts** (333→131 when `Source.restart` is a no-op — the still-running keepAlive oscillators are the post-release bill); **convolvers carry the rest** (131→4 when both removed ≈ 99 % of post-release cost) and dominate the idle bill (conv-off arms land 0-4 vs base/noos arms 7-85). `bassDrive` 2× oversample ≈ minor (<20 underruns/5 s). The real q=256 headroom is 4× the budget, but gesture-burst load + the 152-restart/5 s keepAlive storm is exactly what the live +150/7.4 s stress run measured.
- **Corrected crackle model:** Full at q=256 is safe at idle; the underruns cluster at note-burst + release moments where 86 pooled oscillators + 2 convolvers + restart churn collide inside one 5.33 ms quantum. Cheapest wins in order: (a) cap keepAlive restart rate / kill restart-on-release, (b) shorten convolver IR or gate them behind send>0 (already wet:1 always-on), (c) q=512 'safe-full' tier only if (a)+(b) still underrun.
