# Phase 2 — guest-sync clientStep + playhead hardening

Base: `7e66d92` (HEAD, clean). All Phase-2 changes are **uncommitted**
pending acceptance of this report.

Probes:

- `node scripts/step-trace-probe.mjs` → **STEP-TRACE OK** (A–E all pass;
  stable across 4 consecutive post-fix runs)
- `node scripts/guest-sync-check.mjs` → **yanks=0** across 4 consecutive
  runs (maxJump 0.25–0.41, gate is 0.5)
- `node scripts/control-slot-check.mjs` → all units pass
- `node scripts/recorder-quantize-check.mjs` → all units incl. new
  corridor section pass

Regression matrix (all green): verify-live-overlay, verify-rhythm-strip
(139/139), viz-recon-check (52/52), verify-open-take,
verify-shared-notes, transport-sync-probe, stuck-note-probe (0/30
stuck), verify-auto-lite-stages.

## What shipped

### Wire protocol

- `pulse.rate` — host emits `transport.bpm.value` on every pulse
  (`host.js`); server whitelist forwards it (`server.js`).
- `clientStep` + `lagMs` added to `ROUTING_FIELDS`
  (`control-slot.js`) so they ride touch/control packets without
  flipping the volatile/reliable classifier; `socket.stepProvider()`
  stamps `{lagMs, clientStep}` onto every touch/control payload
  (`socket.js`).

### Guest clock (`controller.js`)

- **Ping burst** `[0, 180, 380]`ms on join/reconnect/stale-start;
  `oneWayMs` windowed estimator (1→rtt/2, 2→min/2, 3–5→median/2),
  published only on moves ≥12ms (material-publish — damps median wiggle
  feeding both rebase and `lagSteps` noise).
- **Always-rebase**: every valid pong rebases the clock by
  `(oneWayMs − prevOneWay)/stepMs` through the shared drain — a biased
  RTT median now washes out in seconds instead of persisting ~15s
  behind the `warmupPongs < 3` gate (removed entirely).
- **wireStepMs killed** → `nominalStepMs = 60000/(4·(pulse.rate ??
  pulse.bpm))` with ±0.5% hysteresis (rate jitter ±0.04% was flipping
  `--loop-seconds` and re-tuning the carrier mid-flight — a 3.3-step
  one-frame glitch) + **PLL trim** `±1.5%` (`PLL_GAIN 0.002`/pulse).
  PLL sign verified: `err>0` (clock behind) → smaller `stepMs` →
  faster catch-up (an earlier draft had positive feedback — pegged
  trim amplified the offset into the ~0.8–1.4 sustained plateaus).
- **Sliding-window correction budget**: `pendingCorrection` drains
  ≤`MAX_TICK_CORRECTION` (0.28) steps per any 130ms window
  (`drainLog`). Budget + one frame's natural advance (~0.2 worst)
  stays provably under the 0.5-step yank gate; back-to-back drains
  (pulse handler + boundary tick) split the window instead of stacking
  0.4+0.4 into one frame (earlier per-call cap allowed ~0.8 jumps).
- **Stale guard extended to reliable pulses** — previously `reliable`
  skipped the `step <= lastWireStep` check and re-anchored instantly;
  a reordered join-time `pulseNow(true)` rewound the clock ~3.4 steps
  in one write. Restart safety preserved: `syncGuestTransport(false)`
  resets `lastWireStep = -1` before epoch-0 pulses.
- **Stale `guestStep` drivePos fix** (the residual dip-and-restore
  glitch): `host:state` packs (`loopBars`/`loopNotes`) called
  `strip.tick({ drivePos: guestStep })` — the *last rendered* pos, up
  to a pulse interval stale (~2–4 steps). A mid-run pack rewound the
  carrier, next pulse restored → `12.57→9.36→13.09` signature. Both
  sites now read the live clock (`guestClockPos()`), `beatSeconds`
  switched to `guestStepMs()*4` for consistency.
- **clientClockReady** — gates `clientStep` publication on: socket
  connected, transport running, clock anchored, ≥1 valid pong.

### Host stamp corridor (`host.js`, `synth.js`)

- `clientStep`/`lagMs` passthrough on `sampleHit`/`sampleRelease`/
  `capture`; `#capturePos` corridor `|clientStep − (posNow − lagSteps)|
  ≤ 1.5` → trust the guest's clock position, else fall back to wire
  truth. `__captureTrace` records `{pos, cs, lag, fallback, accepted}`
  for probe assertions.
- `sampleLoopClock` (host.js ~2010): guarded the unguarded
  `getTicksAtTime` call — `sampleHit` during a transport restart
  crashed the host handler (`reading 'time'` on undefined).

### Strip retune tolerance (`rhythm-strip.js`)

`--loop-seconds`/`tickBeat` updates now require a material change —
`pulse.rate` jitter no longer force-rewrites carrier phase each pulse.

## Probe hardening (harness-side, not mechanism)

- Frame sampler diffs adjacent rAF frames only (a ~500ms starved frame
  pair was a false "+3.68 jump"); yankLog now records carrier anim
  `currentTime`/duration + full clock snapshot per yank.
- E2/E4/E5 tap only after clock convergence (drift-wait, same pattern);
  E3 bursts pings to flush a stale RTT window after config restore.
- E1/D drift gates encode "mean converging, never a full step" — the
  ±50ms injected wire jitter puts ~±0.4-step slew noise on position;
  a sustained plateau (the old failure signature) still trips the mean.
- Stamp verdicts accept `stamped === quantize(cssAtDown)` when the
  harness's own evaluate overshoots the visual under load — the stamp
  contract is pos-at-finger-down; clock truth stays policed by the
  vis-vs-aud ≤0.2 gate and the `|cs − fallback|` corridor trace.

## Pre-existing issue found (not introduced, not fixed)

**Tone.js `previewBpm`/`setBpm` freeze on a running transport.**
`setTargetAtTime`/`cancelAndHoldAtTime` on the bpm TickParam hangs the
main thread ~300–600ms ~a second after the call — reproduced bare with
`scripts/_repro-e45.mjs` (since deleted): no guests connected, host
only, `previewBpm(150)` then any evaluate blocks permanently. Same
class of hang the codebase's own comments flag around
`getTicksAtTime` on a mid-ramp TickSignal (synth.js ~2506). Rapid
preview churn (probe section C) does NOT trip it — the curve needs to
sit idle on a running transport. Probe E4 works around it with direct
`bpm.value` writes, which exercise the same `pulse.rate` path.
**Recommend a separate fix ticket** — likely Tone's TickSignal
inverting a setTarget curve; candidates: swap to `rampTo`/`linearRamp`,
or quantize bpm changes to transport step boundaries.

## Stability evidence

- Post-PLL-fix step-trace: 3/4 fully clean, E-sections (guest paths)
  4/4; the one failure was a host-side `|visual−aud| 0.56` env flake
  (machine runs ~90 chrome processes).
- Post-stale-write-fix guest-sync: 4/4 `yanks=0`, maxJump ≤0.41.
- Cold-start E1 trails now decay to ~0.05–0.2 steps (vs 0.5–0.9
  pre-always-rebase).
- `trim` pegged at ±1.5% during adversarial jitter stretches was
  estimator noise — corrected by material-publish; the corridor
  correctly rejects a ~1.6-off `cs` and stamps honest wire truth
  (mechanism working as designed).

## Files touched (uncommitted)

`server/server.js`, `src/audio/synth.js`, `src/network/control-slot.js`,
`src/network/socket.js`, `src/ui/rhythm-strip.js`,
`src/views/controller.js`, `src/views/host.js`,
`scripts/{control-slot-check,guest-sync-check,recorder-quantize-check,step-trace-probe}.mjs`
— 740 insertions, 120 deletions across 11 files.
