# Phase 2 — stuck-note hardening

Base: `2aac92e` (Chat 1 committed atomically). All Phase-2 changes are
**uncommitted** pending acceptance of this report.

Probe: `node scripts/stuck-note-probe.mjs` → **30/30 scenarios pass,
0 stuck voices, 0 missed releases, 0 deferred events.**

## What shipped

### Lease contract (the seam for Chat 4's native synth)

Both voice engines now expose the same lease surface:

- `leases()` → `[{leaseId, voiceId, owner, kind, gen, stale,
  attackedAt, deadlineSteps?, deadlineAbs?}]`
- `release(id, when?)`, `releaseMatching(prefix, when?)`,
  `releaseOwner(owner, when?)` (alias of `releaseMatching(owner + ':')`)
- `genOf(owner)`, `bumpGen(owner)` — `silence`/`releaseMatching` bump the
  owner gen so any post-release pending-attack stray lands with a stale
  gen and the watchdog can sweep it. (`Number(null)` is `0`, so all
  optional-`when` params use `!= null` guards.)

Lease ids: `loop:{owner}:{voiceId}` / `{owner}:{fingerId}` /
`smp:{owner}:{sampleId}:{seq}` / `preview:{owner}:…`. Kind is `loop` |
`live` | `preview` | `oneshot` (`smp:`).

`cue-synth.js` exports a `leases()` of the same shape for parity.

### S1 — boombap infinite ring on Stop (fixed)

`toggleTransport` Stop now calls `audio.sampler.releaseMatching('loop:')`
alongside the synth call (host.js ~4728). Audited `beginPark`,
`reopenSession`, `stopAll` — they already kill both engines;
`toggleTransport` was the only hole. Probe: `S1 boombap loop dies on
Stop`.

### S2 — pending decode stale-on

`#pending` keys are the voiceIds themselves, so
`releaseMatching('loop:')` also drops mid-decode `loop:` hits before they
can flush (sampler.js:898-899) — the same Stop call covers the stale-on
race. Anything that still slips through lands as a `loop:` lease the
watchdog's `loop-stopped` rule reaps within one sweep.

### S3 — guest lifecycle barrier (fixed)

`controller.js`: `releaseAllHeld()` on `visibilitychange` → hidden,
`pagehide`, `window.blur`, and AudioContext `statechange` →
interrupted/suspended. Listeners are installed before any state can
change underneath and removed in `destroy()`. Probe: `S3 guest blur
releases host voice`, `S3 guest blur releases gate pad`.

### S4 — cue-synth silence on hidden (fixed)

`cue-synth.js onVisibility` now silences live voices on hidden/interrupted
(held `releaseAt=Infinity` voices) instead of only handling the 'visible'
resume. Probe: `S4 cue silences on hidden`.

### S5 — owner-scoped pad release (fixed)

`fireSample` voiceId is `smp:{peerId}:{sampleId}:{seq}`;
`sampleRelease` → `releasePad(id, when, {owner})` releases only
`smp:{owner}:{id}:` voices — a guest's held voice survives the host
lifting the same pad (and vice versa). Because `trigger` chokes all
sounding slots on a pad, the same-pad sequence is: guest taps → chokes
host → host lifts → guest survives. Probe: `S5 owner-scoped releasePad`.

### Host-side barriers

`window.blur`/`pagehide` → `forgetFingers()` (releaseHeld only — no park
kill), with listener cleanup in destroy. `lastHeard` /
`previewHolds` maps live next to `padFingers`; `lastHeard` is stamped on
inbound touch/control/ping and exposed to tests as
`__jamDbg.stampHeard(owner)`.

### `#tick` ordering + `untilSteps`

`#tick` performs all `up` events before `on` events within a step, and
`#perform` passes `untilSteps` (the recorded span, generalized from
`#bassUntil`) into `synth.attack`/`sampler.trigger` — every `loop:` lease
carries a deadline. One-shots get `deadlineAbs = when + dur*stretch + .5`
instead (buffer end bounds them anyway).

### `setPolyphony` shrink (fixed)

Bug found by the probe: `slot.index` was the fixed pool index, not the
rank among active slots, so `index >= cap` killed almost everything.
Now count-based — releases the newest-attacked active slots down to the
new cap and prunes `#active`/lease records. Probe:
`setPolyphony shrink releases + prunes`, `post-shrink voices settle`.

### Watchdog — `src/audio/voice-watchdog.js` (new, ~172 lines)

500 ms sweep over `synth.leases() + sampler.leases()`:

| Rule | Bound |
|---|---|
| `dead-owner` | guest `lastHeard` silent > 12 s → `releaseOwner`; `'host'` exempt |
| `finger-orphan` | `live` lease, no `padFingers`/`previewHolds` entry > 1 s |
| `stale-gen` | `gen < genOf(owner)` (post-release pending-attack stray) |
| `loop-stopped` | `kind=loop` while `!transportRunning` |
| `loop-orphan` | `kind=loop`, `!recorder.hasVoice(voiceId)`, age > 1 s |
| `loop-deadline` | `kind=loop` past `deadlineSteps`; oneshot past `deadlineAbs` |

Every kill appends `{t, why, leaseId, owner, kind}` to
`watchdog.actions` (ring buffer). Guest keepalive ≈ 3.4 s ping ⇒ 12 s TTL
≈ 3 missed pings.

## Files

- `src/audio/voice-watchdog.js` — new
- `src/audio/synth.js` — lease helpers, `#ownerGen`, `#leaseFields` in all
  three attack branches + bass move, contract methods, gen bump in
  `releaseMatching`, `setPolyphony` count-based shrink, `#tick`
  up-before-on, `#perform untilSteps`, `hasVoice`/`loopSeconds`
- `src/audio/sampler.js` — `untilSteps` param, lease fields, owner-scoped
  `releasePad`, contract methods
- `src/audio/cue-synth.js` — silence-on-hidden, `leases()`
- `src/views/host.js` — S1 sampler call, S5 voiceId/`{owner}`, blur/pagehide
  barrier, `lastHeard`/`previewHolds`, watchdog construction + stamps +
  destroy, `watchdog` getter, `__jamDbg.stampHeard`
- `src/views/controller.js` — `releaseAllHeld` + lifecycle listeners +
  `cue.voices` test hook
- `scripts/stuck-note-probe.mjs` — +17 scenarios (335 lines)

## Residuals (accepted)

- A pending `oscillator.start` inside the lookAhead window can't be
  cancelled — the osc runs free under env=0 (CPU only, pool-bounded).
- `smp:` voices for a *dead guest* rely on the 12 s `lastHeard` TTL —
  between blur and TTL they ring until the sweep (by design; bounded).
- The watchdog is host-only; a guest stuck mid-hold with a dead host has
  no authority to ask — guest-side leases exist via `cue.leases()` should
  a future sweep be wanted.
- Debug scripts `_orphan-dbg.mjs` / `_sixfingers-dbg.mjs` removed; the
  other `scripts/_*.mjs` predate this phase.
