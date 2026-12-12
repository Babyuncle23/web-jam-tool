# Phase 1 — Stuck-note risk map (Chat 2)

Reconnaissance only: this document **maps** every path a voice can outlive its
note-off across TouchSynth / PadSampler / cue-synth / gestures / transport /
OS-lifecycle / network edges. No fixes are committed. Citations are against the
current worktree (Chat 1 changes applied), not `main`.

Empirical verification: a temporary headless-Chrome probe drove the real host
page — attacks scheduled 40–50 ms inside the lookAhead window, then raced
release / choke / silence / releaseMatching / stopAll / move / re-attack.
Result: **every release path lands correctly** (envelope ends at ~0, no stuck
voices, no exceptions). The race window is *audibly* safe by construction —
the residual is a silent free-running oscillator (CPU only, see S7). Probe
deleted after use.

## Clock model (load-bearing fact)

- Render clock: `rawContext.currentTime`. `Tone.now()` = currentTime +
  `context.lookAhead` (25 ms full / 40 ms lite — host.js:1377, engine.js:368).
- `audibleTime()` (engine.js:171) = heard position, 30–250 ms behind render.
- Both `floorTime()` (synth.js:555-567) and `PadSampler.#when` (sampler.js:606)
  clamp past times to `currentTime + 1 ms`.
- Consequence: anything scheduled inside `[currentTime, currentTime+lookAhead]`
  **cannot be un-scheduled** by a later cancel — releases must land *after* the
  pending attack, which the `slot.at + 0.0005` ordering clamps do everywhere
  (synth.js:654, 606-612; mono 612).
- Raw Web Audio semantics (OfflineAudioContext, verified): `source.stop(t)`
  with `t <= pending start` → the source **never renders** (no throw, peak 0).
  `stop()` before `start()` was ever called → `InvalidStateError`. So a
  retroactive stop is *safe* — the danger is only a stop that throws or is
  skipped while a `loop:true` source keeps a pending start.

## Block A — TouchSynth + createPooledVoice

### Invariants that hold (verified)

| Mechanism | Where | Effect |
|---|---|---|
| Release never precedes its attack | synth.js:654 `releaseAt`, mono 612 | Pending-attack release lands at `slot.at+0.0005` — envelope closes correctly, no resurrection |
| `triggerRelease` cancels scheduled envelope events ≥ `at` | via slot.synth.triggerRelease | Pending attack cannot re-fire the envelope |
| `keepAlive` = `oscillator.restart(at)` | synth.js:661 | Osc free-runs under env=0, reused on next attack — no throw on pending start (probe) |
| Steal when over cap | synth.js:701-709, 728-729 | New note steals the oldest finger's top slot — never silent-drop |
| `setPolyphony` is a soft cap | synth.js:763-765 | Lite shrink thins *new* attacks; held slots keep ringing and still release (probe: 10 voices → cap 8 → releaseMatching cleans all) |
| `releaseMatching` + bass lead | synth.js:1183-1202 | `bassLeadCleared` → `#bassFallback` picks the next held bass note — no stuck mono |
| `silence` clears all bookkeeping | synth.js:1212-1218 | `#active`/`#bassNotes`/`#bassLead`/`#chopped` cleared + every voice silenced |
| `dispose` | synth.js:1235-1238 | `releaseAll` (every `#active` id + `voice.release([])`) → total |
| Re-press releases old voice *at the new attack time* | synth.js:1100, 716-718 | If `when` is future the old note rings until then — intentional |
| `#tick` counts callbacks, never projects | synth.js:2271-2287 | `up` events cannot be skipped by tempo ramps; `#realTicks` reseeds only on restart/seek |
| Open take never previews | synth.js:2380 | 'on' without 'up' doesn't sound — recorded notes can't ring an open take |
| `#silenceTake` on finger-up | synth.js:2345-2349, `captureRelease` sampler.js side 1712 | Loop voice dies with the finger, not at its recorded 'up' step |
| `restoreEvents` keeps unchanged voices | synth.js:2511-2568 | Signature-compare; changed voices get `release` + `releaseMatching(~)` + `releaseMatching(@)` on synth **and** `release` on sampler (2561-2568) |
| Structural mutations release `loop:` on both engines | setLoopSteps 1542-1543, removeNote 2767/2786-2787, clear 3067-3068, `#applyStepShifts` (2881+) | Loop voices can't survive an edit |

### Residuals

- **S7 — silent free-running oscillator (CPU only, bounded).** A pending
  `oscillator.start(at)` inside the lookAhead window is an AudioParam-independent
  event — `triggerRelease` cancels the envelope, not the source start. The osc
  starts, runs silently under env=0, and is reclaimed by `keepAlive`/next
  trigger. Bounded by pool size (≤16/instrument). Same class: a GrainPlayer
  whose `player.stop()` raced a pending `player.start()` runs muted until the
  slot's next stop/start idiom (sampler.js:723-729) or `stopAll`. **No audible
  artifact — document, don't fix.**
- `#chopped` map entries are pruned on release/choke/attack paths — a chord
  finger that dies via `releaseMatching` also clears `#chopped` (1190) — no leak.

## Block B — PadSampler + drums

### Sampler invariants that hold

| Mechanism | Where | Effect |
|---|---|---|
| `#stopSlot` | sampler.js:781-810 | gain cancel→ramp→0 over `spec.release` (60 ms default); `source.stop(when+release+0.002)` + `player.stop(when+release)` both in try/catch |
| `release(voiceId)` gate-only | sampler.js:746-757 | Early-return on non-gate — one-shots ring to buffer end **by design** |
| `releaseMatching(prefix)` | sampler.js:813-819 | Deletes `#pending` keys with prefix + `release()` per matching voice — gate-only |
| `releasePad(id)` | sampler.js:763-778 | Releases all **non-`loop:`** voices on the pad (finger-up must not kill recorded hits); also drops non-loop `#pending` |
| `stopAll` | sampler.js:823-832 | Every slot of every pad + `#voices` + `#pending` — the total sweeper |
| `#pending` (mid-decode park) | sampler.js:203, 626 | Keyed by voiceId; cleared by release/releaseMatching/stopAll; `releasePad` skips `loop:` keys deliberately |
| `onended`/`onstop` slot guards | sampler.js:687-694, 553-561 | Stale callbacks can't wipe a reused slot (`slot.source !== source` check; 120 ms onstop guard for the stop-before-start idiom) |
| Choke on re-trigger | sampler.js:632-650 | Same-pad slots fade 14 ms + source.stop — no stacking tails |
| `#useNative` engine choice | sampler.js:573-577 | Lite routes bpm pads to native sources |

### Confirmed hole — S1 (+S2)

**`toggleTransport` Stop releases `loop:` voices on the synth but NOT the
sampler** — host.js:4718-4724:

```js
audio.engine.stopTransport();
audio.synth.releaseMatching('loop:');   // sampler missing
for (const recorder of audio.loops.values()) recorder.rearm();  // transport-only, no sampler
```

- `boombap` (`mode:'gate'`, `sync:true`, sampler.js:57) sets `source.loop =
  true` (673-680) → a sounding `loop:*` boombap voice **loops forever** after
  Stop. Its 'up' is a transport-scheduled event that never fires while stopped.
  It dies only on same-pad re-trigger choke, `stopAll`, `releaseMatching`, or a
  recorder mutation (`clear`/`restoreEvents`/`removeNote`/`setLoopSteps`).
- `scratch105`/`omg` (gate, non-loop) ring to buffer end — bounded but seconds.
- **S2 (same fix):** a `loop:` hit parked in `#pending` mid-decode survives Stop
  (nothing clears it) → the settle flush (sampler.js:305-308) fires a stale
  'on' on a stopped transport — boombap loops forever again.
  `sampler.releaseMatching('loop:')` clears pending keys (815-817).

### By-design bound (document in the contract)

- **S6:** `release()`/`releaseMatching()` skip non-gate pads → a non-gate
  `loop:`/`smp:` voice rings to buffer end — bounded. **Implicit invariant:
  `sync:true` must always pair with `mode:'gate'`** — only `boombap` qualifies
  today; a future non-gate sync pad would loop forever through every release
  path except `stopAll`. Encode this as a spec-table assertion.
- `release()` uses `time ?? immediate()` without `#when` flooring — a past
  `time` still works (Chrome treats past as now; stop-before-start → never
  plays). Harmless.

### Drums

- `silence()` (drums.js:557-569) chokes all sample slots + triggerRelease on
  fallback synth voices; `stop()` (571-582) halts the sequence + `draw.cancel(0)`.
- Drum hits are one-shots — no held voices; not a stuck-note surface.
- `#cancelPaints` deliberately `cancel(0)` (599-604) — same lookAhead lesson.

## Block C — gestures, UI, lifecycle, cue-synth

### Host — well defended

`TouchPad` binds `pointerup`/`pointercancel`/`lostpointercapture` to `#onUp`
(touch-pad.js:54-58); `releaseHeld()` (246-257), `setLocked(true)` (88-99) and
`destroy()` (259-277) all emit synthetic `up` for held pointers.

`visibilitychange` → `onVisibility` (host.js:5573-5581):
- hidden → `emergencySave()` + `beginPark()` (5511-5538): `duckMaster(0.18)`,
  `forgetFingers()` — `hostPad.releaseHeld()` + `fxFingers.clear()` +
  `samplerUi.releaseAll()` + **`sampler.stopAll()`** (5502-5508) —
  `synth.silence()`, `drums.silence()`, and after 180 ms grace stops transport
  + drums. Covers *every* voice class including `loop:` sampler voices.
- visible → `beginWake()` (5540-5571): `resumeContext`, `synth.silence()`,
  `rewindTransport`, `recorder.rearm()`, restart drums+transport, restore gain.
  Loop voices re-attack fresh on the next `#tick` — clean restart semantics.

`sample-grid.js` additionally binds `window.blur → dropAll` (614).

`dispose` on view destroy (host.js:5690-5711): `pad.destroy`, `samplerUi.destroy`,
`recorder.clear()` each, `synth/drums/sampler/bus/drumsFx/engine.dispose`,
`socket.disconnect` — `engine.dispose` suspends the raw context (engine.js:435-444,
parkContext 76-82) as defense-in-depth.

`fxPadDown/Move/Up` + `fxFingers` + `masterHolder`/`filterHolder`
(1563-1698): engine `holding()` is the source of truth (1646); all reset paths
clear both holders (park 5504, reopenSession 5282-5294, peer:leave 5338-5352).

`setLiteMode` (1361-1400): soft — caps pools, shortens pad tail, adjusts
lookAhead; never rebuilds; live voices unaffected (verified).

### Guest — the hole

**`controller.js` has no `visibilitychange`/`pagehide`/`blur` listener at all**
(grep: only `disconnect`→status 1102, `sessionClosed`→status 1103). Consequences:

- **S3:** a guest whose tab freezes/backgrounds *mid-hold* never emits `up`.
  The host's `peerId:` synth voice (or `smp:` gate pad) rings until the socket
  actually dies — server-side `disconnect` → `peer:leave` → `clearPeer`. A
  merely-backgrounded mobile tab can keep its websocket alive indefinitely via
  OS keep-alive → **unbounded ring**. Same window exposes `preview:peerId`
  voices, `masterHolder`/`filterHolder` FX state, `soloHolders`, and an open
  recorder take (closed only at `peer:leave` → `recorder.stop()` →
  `#closeOpenTakes`).
- `pad.releaseHeld()` exists and is called on mode/instrument switches
  (controller.js:1597, 2067, 2080) — just not on lifecycle events.
- `disconnect` handler (1102) sets a status string only — no
  `pad.releaseHeld()`/`samplerUi.releaseAll()`/`cueSynth.silence()` locally.
- **S8 (adjacent, not stuck-note):** socket.io auto-reconnect gives a new
  socket.id; the guest never re-joins → silently a ghost (`socket.data.code`
  is null → server drops all emits, server.js:191-194). Voices don't stick
  (host already cleaned at `peer:leave`), but the guest looks connected.
  Buffered stale `up`s are dropped server-side — safe by accident.

### cue-synth — guest-local voices

- 12 permanent osc→LP→gain voices (cue-synth.js:99-122); `attack` for
  `source:'live'` with no `dur` → `releaseAt = Infinity` (221-224) — held
  until `release(id)` (258-274) or `silence()` (277-293).
- Callers: `cueStart/cueMove/cueEnd` (controller.js:2036-2056, ids `cue:*`),
  `exitCue` → `silence()` (2081), roll preview `cuePrev:*` (496-509).
- **S4:** `onVisibility` (cue-synth.js:123-134) only *resumes* on 'visible' —
  nothing silences on 'hidden', and the guest never calls `silence()` outside
  `exitCue`/`dispose`. A backgrounded guest whose AudioContext stays live
  rings `releaseAt=Infinity` voices forever (locally, headphones).
- `attack` no-ops while suspended (238) — misses attacks, opposite failure.
- `dispose` (326-340) closes the context — only on view destroy.

## Block D — network edges

| Path | Behavior | Verdict |
|---|---|---|
| Guest `up` | `sendTouch` — reliable emit (socket.js:299-304); only `move` is volatile | `up` can't be dropped on the wire — only never-sent (S3) |
| Server touch relay | server.js:191-205 — move→`emitVolatile` w/ drain-tail, down/up→reliable | Clean |
| Server control relay | server.js:207-228 — volatile iff *all* keys continuous; reliable evicts queued volatile tail (225) | Clean |
| `clearPeer` | host.js:5152-5179 — `releaseMatching(peerId:)`, `releaseMatching(smp:peerId:)` incl. pending, `setSampleSolo(false)`, synthetic `up` into recorder per `padFingers` | Complete |
| `peer:leave` | host.js:5328-5355 — clearPeer + `releaseMatching(preview:peerId)` + `recorder.stop()` (closes open takes) + masterHolder/filterHolder release | Complete |
| `reopenSession` | host.js:5268-5311 — clearPeer all, master/filter reset, non-host/saved recorders `clear()` (which releases `loop:` on both engines) | Complete |
| Host disconnect | server.js:288-290 → `session:closed` + session delete; host view destroy parks the context | Complete |
| No grace window | disconnect fires `peer:leave` immediately; socket.io defaults pingInterval 25 s + pingTimeout 20 s | The only "detector" for a dead guest — the S3 window is bounded below by this (~20–45 s) and unbounded above (OS-kept-alive sockets) |

**S5 — protocol asymmetry (over-release, evidence for the contract).**
`sampleRelease` → `releasePad(id)` (host.js:4967-4974) releases *every*
non-`loop:` voice on that pad — including other peers' held `smp:` voices.
The data model has per-voice granularity (`smp:peerId:seq`, host.js:1815)
but the release path is pad-wide. Wrong-direction bug — it cuts notes that
should hold — and proves `releasePad` needs an owner filter.

## Consolidated risk register

| # | Surface | Bound | Severity | Evidence |
|---|---|---|---|---|
| S1 | `loop:` gate-pad voice rings through transport Stop | **∞ for boombap** | High — audible | host.js:4719-4723 + sampler.js:752 |
| S2 | `#pending` parked `loop:` hit flushes onto stopped transport | ∞ for boombap | High — audible | sampler.js:305-308, 626 |
| S3 | Frozen/backgrounded guest mid-hold (synth/smp/preview/fx/solo/take) | ~20–45 s+ → ∞ | High — audible | no lifecycle in controller.js |
| S4 | cue-synth held voice while guest backgrounds | ∞ (local) | Medium — local-only | cue-synth.js:123-134, 221-224 |
| S5 | `sampleRelease` kills other peers' voices on same pad | n/a | Medium — wrong-direction | host.js:4967-4974, sampler.js:773-777 |
| S6 | non-gate pad voices are release-immune (design) | buffer end | Low — document invariant | sampler.js:752; `sync ⇒ gate` implicit |
| S7 | pending-attack osc / grain keeps running silently | pool-bounded | Low — CPU only | synth.js:661; probe-verified silent |
| S8 | silent guest reconnect → ghost session | ∞ (functional) | Low — no voices stick | controller.js + server.js:191 |

Nothing else: `#perform`'s future-dated attacks are ordered by the `slot.at`
clamps (probe-verified); `restoreEvents`/`clear`/`removeNote`/`setLoopSteps`/
`#applyStepShifts`/`clearSample`/`eraseSampleHits`/`captureRelease`/`#closeOpenTakes`
/`#stampLoopCopies` all terminate their voices on both engines; `take>1` stale
close + `#closeStep` clamps keep takes paired; volatile-vs-reliable slot
discipline on both client and server prevents stale-tail releases; `beginPark`
/`beginWake`/`dispose`/`clearPeer`/`peer:leave`/`reopenSession` are the six
well-formed teardown paths.

## Block E — the unified voice-pool contract + watchdog

Today each engine is correct in isolation; the gaps are all at the *ownership*
edges (who sweeps a voice when its owner vanishes). The contract makes
ownership explicit so a native synth (Chat 4) plugs into the same discipline.

### Lease model

Every engine that can hold a sounding node registers voices in a shared
`VoiceRegistry` shape:

```ts
leaseId: string            // 'host:3', 'peerAb12:1', 'loop:host:take4@2', 'smp:peerAb12:7', 'preview:host:1', 'cue:2'
owner:   'host' | peerId | 'cue-local'
kind:    'live' | 'loop' | 'oneshot' | 'preview' | 'cue' | 'hit'
gen:     number            // owner generation — bumped on silence/stopTransport/clearPeer/reopen; stale-gen leases sweep free
attackedAt: ctxSeconds     // render clock
deadline: ctxSeconds|∞     // oneshot = attack+buffer+tail; loop = scheduled 'up' + release + margin; live/preview = ∞ (owner-held)
```

- `gen` solves the unavoidable lookAhead race: an attack already scheduled when
  its owner dies can't be un-scheduled — but a stale-`gen` lease is swept on
  the next tick regardless of envelope state.
- `deadline` for `loop:` voices is computable: `#perform` knows `up.step`/`frac`
  at attack time (`#byVoice`); pass `until` through `attack()` (bass already
  takes `until` — synth.js:2391, `#bassUntil` 2299-2310) → generalize.
- `releaseOwner(owner)` ≡ today's `releaseMatching(owner + ':')` (synth) and
  `releaseMatching('smp:' + owner + ':')` (sampler) — one call, one owner,
  all engines.
- `releasePad(id, { owner })` scopes the finger-release to that owner's voices —
  fixes S5 without a protocol change (host derives owner from `data.peerId`).

### Watchdog (orphan detection) — host-side, ~500 ms interval

Per sweep, per engine (data already exposed: `soundingNotes()` 951,
`soundingIds` 477 — extend to full lease rows):

1. `kind:'live'|'preview'` && `owner` is a peer && `lastHeard[owner]` stale >
   threshold → `releaseOwner(owner)` (+ clearPeer recorder close + fx/solo).
   `lastHeard` = max timestamp of any inbound event (touch/control/ping —
   guests already ping every ~3.4 s, so quiet-but-present peers stay warm).
   Live voices of the *host* are never swept by this rule.
2. `kind:'loop'` && `!transportRunning` → sweep (also fixes S1/S2 even if the
   toggleTransport callsite regresses).
3. `kind:'loop'` && no armed `on`/`up` pair for that voiceId in its recorder
   (`#byVoice` check) → orphan → release.
4. `kind:'oneshot'` && `now > deadline` → sweep (belt-and-braces over onended).
5. cue-synth (guest-local): same registry, sweep rules 4 + `releaseAt=Infinity`
   voices past a session-age TTL — plus the lifecycle listeners it lacks.

### Hard-TTL (cap on worst-case ring, independent of bug class)

- `live`/`preview`/`cue` voices: TTL on *owner silence*, not hold length —
  legit long holds survive while the owner keeps sending traffic; a dead owner
  gives the voice `lastHeard + T` to die. T ≈ 15 s catches S3 inside the
  ping-timeout window instead of waiting for socket death.
- `loop` voices: `deadline = scheduledUp + release + 1 step` — hard cap
  `loopDuration × 2` regardless of recorder state; transport-stopped ⇒ sweep
  on next tick (rule 2 is the cheap version of the same idea).
- Sweep order matters: check gen first (kills pending-attack strays), then
  deadline, then owner health.

## Phase 2 — implementation plan

Ordered by severity; each item names its files and the autotest that proves it.
All new tests extend `scripts/stuck-note-probe.mjs` (boot host page → patch
`__voices` → prove "stuck" only after a full loop cycle).

| # | Change | Files | Autotest |
|---|---|---|---|
| P1 | `audio.sampler.releaseMatching('loop:')` on transport Stop | host.js:4720 | record boombap gate → Stop → `soundingIds` empty immediately |
| P2 | Guest lifecycle listeners → `pad.releaseHeld()` + `samplerUi.releaseAll()` + `cueSynth.silence()` + fxFingers/masterHold release on `visibilitychange`/`pagehide`/`blur` | controller.js (~1102 region), cue-synth.js:123 | CDP `Page.setWebLifecycleState('frozen')` mid-hold → host sees `up` (or watchdog fires) |
| P3 | `VoiceRegistry` + lease fields (`owner`, `kind`, `gen`, `deadline`) threaded through attack/trigger/release; `releaseOwner`; `releasePad(id,{owner})` | synth.js, sampler.js, cue-synth.js, host.js | releasePad scoped: peer B release no longer cuts peer A's gate voice (S5) |
| P4 | `until`/deadline for loop voices: `#perform` passes computed 'up' time into `attack`/`trigger` | synth.js:2351-2394 (`#bassUntil` generalizes), sampler.js trigger opts | loop voice survives its 'up'+margin then is force-released even with transport running |
| P5 | Watchdog sweep: `lastHeard[peerId]` stamped on every inbound event; rules E1–E4 on a 500 ms interval (piggyback `#tick` or its own `setInterval`) | host.js (new ~100 lines), possibly `src/audio/voice-watchdog.js` | kill a guest socket transport without closing TCP (CDP) → voices die ≤ T, not at socket timeout |
| P6 | Spec-table assertion `sync ⇒ gate` + `#pending` owner keys already correct | sampler.js top | unit test: non-gate sync pad rejected at construction |
| P7 | (Optional) guest rejoin path: on `connect` after `peerId` was live, re-`joinSession` + re-seed — functional fix, not stuck-note | controller.js:1102-1103 | reconnect → touches land again |
| P8 | Sampler `releasePad`/`release` honors `#pending` owner (already does for prefix) — verify `smp:` pending keys cleared on clearPeer — regression test only | — | park a guest hit mid-decode → disconnect → pending never flushes |

Non-goals for Phase 2: S7 (CPU-only, bounded, documented); `emitVolatile`/
slot discipline (already correct); recorder take bookkeeping (heavily defended).

Phase 3 hooks: `VoiceRegistry` is the seam the native synth (Chat 4) plugs
into — same lease shape, same sweep; export-loop (`export-loop.js`) renders
through `#perform` on an OfflineAudioContext where `floorTime`/`#when` are
already offline-aware (synth.js:562-566, sampler.js:606-609) — the watchdog
must no-op when `context.isOffline` or deadlines will clamp a deterministic
render.
