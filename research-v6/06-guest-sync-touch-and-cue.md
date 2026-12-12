# 06 — Guest sync, touch relay & the cue path

Scope: `src/views/controller.js` (2803), `src/network/socket.js`,
`server/server.js`, `src/audio/cue-synth.js` (368), `src/ui/touch-pad.js`
(866), `src/views/host.js` touch handlers. `main @ 8cfa408`.
Symptom 1's wire half lives here.

## The wire path (socket.js:289-386)

`lagProvider` — every stampable packet carries the guest's measured
one-way latency:

```js
289|  /** The guest sets this to its RTT/2 estimator — every packet that can
290|   * stamp a note carries the current one-way wire delay so the host can
291|   * shift the recorded step back onto the grid the tapper actually saw. */
292|  lagProvider = null;
293|
294|  #lagPayload() {
295|    const lag = this.lagProvider?.();
296|    return Number.isFinite(lag) && lag > 0 ? { lagMs: Math.round(lag) } : {};
297|  }
```

```js
299|  sendTouch(touch) {
300|    if (!this.#socket) return;
301|    const payload = { ...touch, clientTime: Date.now(), ...this.#lagPayload() };
302|    if (touch.type === 'move') this.#socket.volatile.emit(EVENTS.touch, payload);
303|    else this.#socket.emit(EVENTS.touch, payload);
304|  }
```

Only `move` flies volatile (drop-tolerant); `down`/`up`/controls ride the
ordered channel — a dropped up/down would desync a take. `sendControl`
(306-312) deletes the pending volatile slot before emitting — a reliable
value must not be re-overwritten by a stale queued volatile.

`sendControlThrottled` (314-354): continuous controls coalesce per
`controlSlotKey`, fly volatile, `{ms}` tightens a lane (guest masterFx at
~12 ms, 321-322).

`pulse` (356-372) — live ticks volatile, boundary ticks flagged `reliable`
ride the ordered emit (the volatile flag alone only covers client→server):

```js
362|  pulse(step, { reliable = false, running = true, bpm } = {}) {
...
366|    if (reliable) {
367|      payload.reliable = true;
368|      this.#socket.emit(EVENTS.pulse, payload);
369|    } else {
370|      this.#socket.volatile.emit(EVENTS.pulse, payload);
```

`ping`/`pong` (374-386): ping is *reliable* (a volatile join-window ping
would leave stamps uncompensated ~3.4 s), pong is volatile back.

## The guest clock (controller.js:1101-1342)

State (1101-1130): `guestStep` (shown step), `lastWireStep` (sequence
guard — accepts only pulses emitted after the last *accepted* wire step,
never compared to the extrapolated `guestStep` which already runs a hop
ahead), `guestTickBpm` (pulse.bpm → local extrapolation tempo),
`rttSamples`/`oneWayMs` (median-5 RTT/2, clamp 0..300 ms).

```js
1118|  /** True one-way wire latency in ms — the median of the last 5 ping RTTs
1119|     halved, clamped to a sane ceiling. The old implied−pulseStep EWMA
1120|     compared the carrier to its own compensated anchor, so jitter ratcheted
1121|     it forward without bound; a real round-trip measurement cannot. */
1122|  const rttSamples = [];
1123|  let oneWayMs = 0;
1127|  function guestOneWaySteps() {
1128|    const stepMs = wireStepMs || 60000 / Math.min(200, Math.max(40, guestTickBpm)) / 4;
1129|    return Math.min(3, Math.max(0, oneWayMs / stepMs));
1130|  }
```

`guestClock` — the transport estimate `{ base: steps, at: perfMs }`,
extrapolated at the *measured wire rate*:

```js
1247|  /* The guest's transport estimate: a base step anchored at a wall instant,
1248|     extrapolated at the wire tempo. Pulses slew it 35% toward their
1249|     measured truth (step + RTT/2) — convergence in ~3 pulses with no
1250|     snap-back, because a pulse's VALUE is an exact posNow sample; only its
1251|     arrival TIME jitters. The rAF drive renders the estimate every frame —
1252|     the carrier never free-runs, so there is no slack-band wander and no
1253|     saw-tooth. */
1254|  let guestClock = null; // { base: steps, at: perfMs }
1255|  let guestDriveRaf = 0;
1256|  /* The extrapolation rate is MEASURED off the wire — ΔwireStep / Δarrival
1257|     time, EMA'd. pulse.bpm (displayBpm on the host) can disagree with the
1258|     transport's true rate (preview drags, restored sessions), and any
1259|     constant rate error shows up as an unbounded lead the slew can't hold. */
1260|  let wireStepMs = 0;
1264|  function guestClockPos() {
1265|    const stepMs = wireStepMs || 60000 / Math.min(200, Math.max(40, guestTickBpm)) / 4;
1266|    return guestClock.base + (performance.now() - guestClock.at) / stepMs;
1267|  }
1268|  function ensureGuestDrive() {
1269|    if (guestDriveRaf || !state.transportRunning || guestClock == null || !pulseVisualsNeeded()) return;
1270|    guestDriveRaf = requestAnimationFrame(driveGuest);
1271|  }
1272|  function driveGuest() {
1273|    guestDriveRaf = 0;
1274|    if (!state.transportRunning || guestClock == null || !pulseVisualsNeeded()) return;
1275|    applyPulseStep(guestClockPos(), true, 0, 0, true);
1276|    guestDriveRaf = requestAnimationFrame(driveGuest);
1277|  }
```

Pulse handler (1279-1328) — the stale check, RTT/2 anchor, and the
measured-rate EMA:

```js
1279|  socket.on(EVENTS.pulse, ({ step, running, bpm, reliable }) => {
1280|    if (!(step >= 0)) return;
1283|    guestTickBpm = Math.min(200, Math.max(40, Number.isFinite(Number(bpm)) ? Number(bpm) : Number(state.bpm) || 96));
1287|    const lagSteps = guestOneWaySteps();
1288|    const stale = !reliable && step <= lastWireStep;
1289|    if (stale) {
1290|      if (typeof running === 'boolean') syncGuestTransport(running);
1291|      return;
1292|    }
1293|    lastWireStep = step;
1298|    const now = performance.now();
1299|    const target = step + lagSteps;
1300|    const pos = guestClock ? guestClockPos() : null; // old-rate read: continuous
1308|    /* Track the wire's real cadence AFTER reading the clock — a rate switch
1309|       mid-interval would teleport the extrapolation. Fast EMA while the
1310|       estimate is fresh (warmup lead cost ~0.5 step/s before this exists),
1311|       slow once settled. */
1312|    if (lastPulseAt > 0) {
1313|      const dStep = step - lastPulseStep;
1314|      const dMs = now - lastPulseAt;
1315|      if (dStep > 0.5 && dStep < 12 && dMs > 200 && dMs < 3000) {
1316|        const ms = dMs / dStep;
1317|        wireSamples += 1;
1318|        const k = wireSamples < 6 ? 0.5 : 0.15;
1319|        wireStepMs = wireStepMs ? wireStepMs + (ms - wireStepMs) * k : ms;
1320|      }
1321|    }
1322|    lastPulseStep = step;
1323|    lastPulseAt = now;
1324|    if (reliable || pos == null) guestClock = { base: target, at: now };
1325|    else guestClock = { base: pos + (target - pos) * 0.25, at: now };
1326|    applyPulseStep(guestClockPos(), running, 0, 0, true);
1327|    ensureGuestDrive();
1328|  });
```

`syncGuestTransport` (1167-1176) clears `lastWireStep` on stop — a
transport stop resets the host's absolute step to 0; keeping the old guard
would freeze the guest clock on resume.

Pong handler (1332-1342): median of last 5 RTTs, halved → `oneWayMs`
clamped 0..300; `socket.lagProvider = () => oneWayMs`; ping on join +
`setInterval(3200)`.

## Server relay (server.js:80-272)

- `perMessageDeflate: false`, `sock.setNoDelay(true)` — compression/Nagle
  cost more than the tiny payloads save (80-89).
- `volatileTails` + `emitVolatile` (118-150): while a transport is busy the
  *newest* payload per `socketId:event:sender:slot` is kept and flushed on
  `'drain'` — engine.io's `volatile` drops packets outright, which left the
  host with a stale value after a finger stopped moving; the tail re-send
  lands the drag's final frame.
- `controller:touch` (191-205): `move` → `emitVolatile`, else ordered emit;
  injects `peerId/name/serverTime`.
- `controller:ping` → host (233-239), `host:pong` → addressed guest
  (241-248) — RTT is measured over the true guest→server→host→server→guest
  path (same hops touches ride).
- `host:pulse` (250-272): `reliable` ticks go to the room on the ordered
  channel; volatile ticks `emitVolatile` per member.

## Touch → sound on the host (host.js:4740-4817, 5307-5313)

```js
4747|  function soundTouch(data) {
4748|    if (!audio || !state.audioReady) return;
4749|    const instrument = data.instrument ? normalizeInstrument(data.instrument) : String(data.id).startsWith('host:') ? state.instrument : 'pad';
4750|    const payload = { ...data, instrument, mode: data.mode ?? state.mode,
4754|      direction: data.direction === 'up' ? 'up' : 'down' };
4756|    let gesture = null;
4757|    if (payload.type === 'down') gesture = audio.synth.attack(payload);
4758|    else if (payload.type === 'move') gesture = audio.synth.move(payload);
4759|    else audio.synth.release(payload.id);
4760|    paintTouch(payload.id, payload.type === 'up' ? null : { x: payload.x, y: payload.y });
4761|    paintZone(payload.type !== 'up' && payload.mode === 'chords' ? payload.y : null);
4762|    if (payload.type === 'up') padFingers.delete(payload.id);
4763|    else padFingers.set(payload.id, { instrument, x: payload.x, y: payload.y });
4764|    if (sameInstrument(instrument)) {
4765|      if (gesture?.label) setLabel(gesture.label);
4766|      else if (payload.type === 'up' && !selectedFingerHeld()) setLabel('—');
4767|    }
4768|    const playerId = playerIdFromTouch(payload.id);
4769|    const wrote = recorderFor(playerId)?.capture(payload, gesture);
4770|    if (wrote === 'chord' || wrote === 'note') {
4771|      markLoopDirty(playerId);
4772|      refreshLoops(true);
4773|    }
4774|  }
```

`handleTouch` (4811-4817) prefixes guest ids (`peerId:id`) and calls
`soundTouch` — guest `lagMs` rides inside `data` and reaches
`capture(payload)` → `#lagSteps(event.lagMs)` (file 03:1403). Host pad
moves throttle to `48 ms` under `coarseTouch` (4779); guest pad moves stay
at `THROTTLE_MS = 22` (touch-pad.js:11).

`socket.on(EVENTS.ping, …)` (5312-5314): `socket.pong(peerId, t0)` —
the host's half of the guest RTT probe.

## TouchPad internals (touch-pad.js)

- `THROTTLE_MS = 22` (~45 Hz cap), `MIN_DELTA = 0.002` (11-14).
- Pointer handlers (142-232): `#onDown` captures the pointer, fresh
  `#rect` read per gesture start (157 — cached rect skews zones if a
  sibling bar inserts above), `setPointerCapture` in try/catch (a
  non-active pointer would throw and drop the note).
- `#onMove` (167-204): zone-edge bypass outranks throttle (174-186), else
  emits at throttle window or parks the freshest point for the trailing
  flush (195-203).
- `#onUp`/`#forget`/`releaseHeld` (221-257): `up` fires on `pointerup`,
  `pointercancel`, `lostpointercapture` — the three exits that cover a
  finger leaving the surface; `releaseHeld` sweeps `is-locked`/mode flips.
- Renderer (340-866): `TouchPadRenderer` — baked `#grid` layer (544-572),
  `#buildMarksLayer` note dots (704-726), `setLite` paint cap
  (`wait = this.#lite ? 30 - (now - lastPaint) : 0` at 736 — ~30 fps),
  flat-dot `lite` finger paint vs. gradient sprite (848-863).

## Cue — the local-only sound path (cue-synth.js)

A second, *local* AudioContext for a guest's private practice — never on
the wire. `latencyHint: 'interactive'` context (68), 12-voice pool (11),
per-instrument profiles (32-36). `attack` writes envelope on a pooled
voice (237-249), `release` only touches voices with `releaseAt: Infinity`
(258-270 — scheduled loop notes end on their own clock), `click` is the
lane-preview blip (299-322), `silence` fast-releases held voices
(277-290). Guest pad routing: `state.cue.on` diverts `pad.onStart/Move/End`
to `cueStart/cueMove/cueEnd` instead of `socket.sendTouch`
(controller.js:1943-1944, 1960-1961, 1975-1978).

## Guest pad tuning (controller.js:1563-1580)

```js
1563|  function applyPadTuning(mode) {
1564|    const tier = state.lite ? 'soft' : 'full';
1565|    const throttle = mode === 'fx'
1566|      ? { full: 12, soft: 16 }[tier]
1567|      : mode === 'sampler'
1568|        ? { full: 33, soft: 40 }[tier]
1569|        : { full: 16, soft: 24 }[tier];
1570|    pad.setThrottleMs(throttle);
1571|    pad.setZoneBypassCount( mode === 'fx' ? (grit?0 : dub?FX_DUB_DIVISIONS.length : FX_PAD_DIVISIONS.length) : 0 );
1580|  }
```

## Latency accounting for symptom 1 (guest path)

Press→sound on a guest note ≈ pointer→`sendTouch` (≤22 ms throttle on
`move`, ~0 on `down`) + one-way wire (`oneWayMs`, RTT/2 median-of-5,
volatile move vs reliable down/up) + host `soundTouch`→`synth.attack` +
the audio path in file 02. The *stamp* the host writes is compensated by
`lagMs` — but the *sound* still waits the wire hop + audio latency. So the
felt press latency is dominated by `oneWayMs + audibleDelayMs`, not the
throttle.

## Follow-up findings (clarifying questions)

**Guest disconnect cleanup is comprehensive — host-side.** `peerLeave`
(5323-5349) calls `clearPeer(peerId)` (5147-5174), which covers every
resource a dropped finger owned:

```js
5147|  function clearPeer(peerId) {
5148|    const prefix = `${peerId}:`;
5149|    for (const id of [...state.activeTouches]) {
5150|      if (id.startsWith(prefix)) paintTouch(id, null);
5151|    }
5152|    audio?.synth.releaseMatching(prefix);                    // live finger voices
5153|    // A leaving peer can't hold SOLO or keep a live pad voice ringing.
5154|    setSampleSolo(peerId, false);
5155|    audio?.sampler.releaseMatching(`smp:${peerId}:`);        // live pad hits
5156|    // A finger still down when the peer vanished leaves an open take — close
5157|    // it with a synthetic note-off at the last known position.
5158|    const recorder = audio?.loops.get(peerId);
5159|    for (const [id, finger] of [...padFingers]) {
5160|      if (!id.startsWith(prefix)) continue;
5161|      padFingers.delete(id);
5162|      recorder?.capture({ id, type: 'up', direction: 'up',
5163|        instrument: finger.instrument, mode: 'single',
5169|        x: finger.x, y: finger.y });
5171|    }
```

plus, in `peerLeave` itself: `releaseMatching(`preview:${peerId}`)`
(preview voices, 5327), `loops.get(peerId).stop()` → `#closeOpenTakes()`
for recorded takes (5330, synth.js:1586-1589), and `masterHolder`/
`filterHolder` reset (5333-5348). **server.js tracks no gesture state** —
its disconnect handler (280-295) only drops `volatileTails` and emits
`peer:leave`; all cleanup rides the host's handler. A departed guest's
*loop* gate voice is released per-voice by `captureRelease`
(synth.js:1708), so the `smp:`/live prefixes above are sufficient.

**Strip repaint frequency during a held finger.** `refreshLoops` fires
ONLY on event paths — `soundTouch` (4772, on a `'note'`/`'chord'` write),
the `captureRelease` path (1940), `fireSample` (1841), edits/undo/
transport/peer ops — never from `highlightStep` (929-955) or
`drivePlayheads` (1015-1026); the rAF loop only ticks the carrier. So a
**static** held finger produces zero `notes()` re-reads → the strip's
open-take bar freezes at the last move-paint (and once it does paint in
cycle ≥ 2 the absolute `endStep` makes it full-width — the file-01
defect). A **moving** hold writes `'note'` per moved step
(≤~45/s, lite ~21/s) → `refreshLoops(true)` → eager `syncStrip()`→
`setData` (full cluster DOM rebuild) + `queueHostRoll` (180 ms) +
`queueLoopPush` (80 ms coalesce). DOM churn during a hold is therefore
per-capture-move, not per-frame — and `notes()` itself is uncached while
any take is open (synth.js:2360-2361).
