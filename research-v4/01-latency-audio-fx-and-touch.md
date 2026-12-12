# 01 — Latency: audio context, touch path, and the FX pad

> Everything a finger goes through before sound comes out, measured live with
> Puppeteer on `?role=host` (Full) and `?role=host&lite=1` (Lite) at
> `http://127.0.0.1:43117`, Chrome 158 headless. The answer in one line: the
> whole app schedules live touches at `tone.immediate()`/`currentTime+1 ms`
> — *below* Tone's `lookAhead` window — so a touch lands on the audio thread
> effectively instantly; the audible latency is dominated by the context's
> ~40 ms `outputLatency`, not by JS scheduling.

## 1. Context options: what the engine asks for

`src/audio/engine.js:17-33`

```js
const LITE_SAMPLE_RATE = 24000;
```

```js
const LITE_CONTEXT_OPTIONS = [
  { sampleRate: LITE_SAMPLE_RATE, latencyHint: 'balanced', renderSizeHint: 256 },
  { sampleRate: LITE_SAMPLE_RATE, latencyHint: 'balanced' },
  { sampleRate: LITE_SAMPLE_RATE },
];
/** The full rig gets the same renderSizeHint win on its device-rate context —
 * 256-frame quanta doubled the callback budget with no latency change
 * (probe: 30 → 0 underruns per 5 s idle at 44.1 kHz). */
const FULL_CONTEXT_OPTIONS = [
  { latencyHint: 'balanced', renderSizeHint: 256 },
  { latencyHint: 'balanced' },
  {},
];
```

The cascade sheds `renderSizeHint` first, then `latencyHint`, for engines that
throw on unknown options. Chrome 158 honors `renderSizeHint: 256` — measured
`renderQuantumSize` came back 256 in both modes (see §5).

## 2. The scheduling floor: `tone.immediate()`, not `tone.now()`

Live touches must not pay the look-ahead tax. Every live entry point floors
against the *context* clock, not the transport clock.

`src/audio/synth.js:558-567`

```js
function floorTime(tone, time, node) {
  const raw = node?.context?.rawContext ?? tone.getContext().rawContext;
  // Offline renders tick the transport in coarse chunks, so the context clock
  // can be way ahead of the event time — there is no "past" to guard against.
  const now = typeof OfflineAudioContext !== 'undefined' && raw instanceof OfflineAudioContext
    ? 0
    : (raw?.currentTime ?? 0);
  const floor = now + 0.001;
  return Number.isFinite(time) ? Math.max(time, floor) : tone.immediate();
}
```

`src/audio/sampler.js:604-608` (same floor, on the node's own context)

```js
  #when(time) {
    const context = this.#output.context;
    const floor = context.isOffline ? 0 : (context.rawContext?.currentTime ?? 0) + 0.001;
    return Math.max(floor, Number.isFinite(time) ? time : this.#tone.immediate());
  }
```

`src/audio/synth.js:1054-1057` — `attack()` defaults `time` to `immediate()`:

```js
  attack(touch = {}) {
    const id = touch.id ?? 'default';
    const when = touch.time ?? this.#tone.immediate();
    const gesture = this.#resolve(touch);
```

Measured on the live host context (§5): `tone.now() - ctx.currentTime = +30 ms`
(Full) / `+60 ms` (Lite); `tone.immediate() - ctx.currentTime = 0 ms`. So the
`time` argument arriving at `voice.trigger(...)`/`source.start(when)` is ≤1 ms
ahead of the render clock for local touches.

## 3. Touch path, local finger (host pad)

`src/ui/touch-pad.js:11-14` — move events coalesce to ~45 Hz:

```js
const THROTTLE_MS = 22;

/** Finger slides under ~0.5 %/frame are coalesced — the host only retriggers on real travel. */
const MIN_DELTA = 0.002;
```

`src/ui/touch-pad.js:120-163` — down fires immediately; moves throttle with a
trailing flush so a stopped finger still lands on its real note:

```js
  #onDown(event) {
    event.preventDefault();
    if (this.#locked) return;
    // A pointer that is not active (synthetic events, already released) throws
    // and would drop the note. Capture is an optimisation, not the gesture.
    try {
      this.#element.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
    // One honest read per gesture start — the moves then run off the cache.
    this.#rect = this.#element.getBoundingClientRect();
    const point = { ...this.toNormalised(event), direction: 'down' };
    this.#pointers.set(event.pointerId, point);
    this.#lastSent.set(event.pointerId, performance.now());
    this.#lastPoint.set(event.pointerId, point);
    this.#lastDirection.set(event.pointerId, 'down');
    this.#handlers.onStart?.({ id: String(event.pointerId), ...point, type: 'down' });
  }

  #onMove(event) {
    if (!this.#pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = this.toNormalised(event);
    this.#pointers.set(event.pointerId, point);
    if (!this.#hasMoved(event.pointerId, point)) return;

    const waited = performance.now() - (this.#lastSent.get(event.pointerId) ?? 0);
    if (waited >= this.#throttleMs) {
      this.#emitMove(event.pointerId, point);
      return;
    }
    // Keep the freshest position and release it when the window closes, so a
    // finger that stops mid-gesture still lands on its real note.
    this.#pendingPoint.set(event.pointerId, point);
    if (this.#pendingTimer.has(event.pointerId)) return;
    const timer = setTimeout(() => {
      this.#pendingTimer.delete(event.pointerId);
      const pending = this.#pendingPoint.get(event.pointerId);
      this.#pendingPoint.delete(event.pointerId);
      if (pending && this.#pointers.has(event.pointerId)) this.#emitMove(event.pointerId, pending);
    }, this.#throttleMs - waited);
    this.#pendingTimer.set(event.pointerId, timer);
  }
```

`src/views/host.js:4189-4222` — host pad wiring; Lite coarsens to ~21 Hz:

```js
  const hostPad = new TouchPad(el.pad, {
    locked: true,
    // Lite moves at ~21 Hz: fewer retriggers, captures and repaints per slide.
    throttleMs: lite?.coarseTouch ? 48 : undefined,
    onStart: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadDown(point);
        return;
      }
      markHintSeen();
      soundTouch({ ...point, id: `host:${point.id}`, name: 'host', instrument: state.instrument, mode: state.mode });
    },
    onMove: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadMove(point);
        return;
      }
      // A finger keeps the instrument it came down on — an instrument switch
      // mid-hold must not re-voice it or write chord notes under the new pick.
      const held = padFingers.get(`host:${point.id}`);
      soundTouch({ ...point, id: `host:${point.id}`, name: 'host', instrument: held?.instrument ?? state.instrument, mode: state.mode });
    },
    onEnd: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadUp(point);
        return;
      }
      const held = padFingers.get(`host:${point.id}`);
      soundTouch({ ...point, id: `host:${point.id}`, name: 'host', instrument: held?.instrument ?? state.instrument, mode: state.mode });
    },
  });
```

`src/views/host.js:4160-4187` — the shared local/remote audio entry:

```js
  function soundTouch(data) {
    if (!audio || !state.audioReady) return;
    const instrument = data.instrument ? normalizeInstrument(data.instrument) : String(data.id).startsWith('host:') ? state.instrument : 'pad';
    const payload = {
      ...data,
      instrument,
      mode: data.mode ?? state.mode,
      direction: data.direction === 'up' ? 'up' : 'down',
    };
    let gesture = null;
    if (payload.type === 'down') gesture = audio.synth.attack(payload);
    else if (payload.type === 'move') gesture = audio.synth.move(payload);
    else audio.synth.release(payload.id);
    paintTouch(payload.id, payload.type === 'up' ? null : { x: payload.x, y: payload.y });
    paintZone(payload.type !== 'up' && payload.mode === 'chords' ? payload.y : null);
    if (payload.type === 'up') padFingers.delete(payload.id);
    else padFingers.set(payload.id, { instrument, x: payload.x, y: payload.y });
    if (sameInstrument(instrument)) {
      if (gesture?.label) setLabel(gesture.label);
      else if (payload.type === 'up' && !selectedFingerHeld()) setLabel('—');
    }
    const playerId = playerIdFromTouch(payload.id);
    const wrote = recorderFor(playerId)?.capture(payload, gesture);
    if (wrote === 'chord' || wrote === 'note') {
      markLoopDirty(playerId);
      refreshLoops(true);
    }
  }
```

## 4. FX pad: finger → stutter capture

`src/views/host.js:1591-1609` — pad events collapse into one driver:

```js
  function fxPadDown(point) {
    markHintSeen();
    fxFingers.set(point.id, { x: point.x, y: point.y });
    paintTouch(`host:${point.id}`, { x: point.x, y: point.y });
    driveFxPad();
  }

  function fxPadMove(point) {
    if (!fxFingers.has(point.id)) return;
    fxFingers.set(point.id, { x: point.x, y: point.y });
    paintTouch(`host:${point.id}`, { x: point.x, y: point.y });
    driveFxPad();
  }

  function fxPadUp(point) {
    fxFingers.delete(point.id);
    paintTouch(`host:${point.id}`, null);
    driveFxPad();
  }
```

`src/views/host.js:1514-1544` (top of `driveFxPad` — release path) and
`1546-1577` (hold path: `setDivision` + `setHold(true)`):

```js
  /** One finger on the FX pad: X = stutter division (held), Y = master cutoff. */
  function driveFxPad() {
    const point = [...fxFingers.values()].pop();
    if (!point) {
      // The engine may have released on its own (a thrown capture call) —
      // mirror that here so the state can't claim a hold that isn't real.
      if (!audio?.engine.masterFx?.holding?.() && state.masterFx.hold) {
        state.masterFx.hold = false;
        if (masterHolder) masterHolder = null;
      }
      // A guest mid-hold keeps both: don't open the filter under their finger.
      const owned = masterHolder === 'host';
      if (owned) {
        masterHolder = null;
        state.masterFx.hold = false;
        audio?.engine.masterFx?.setHold(false);
      }
      if (owned || !masterHolder) {
        if (state.masterFx.cutoff !== 0) {
          state.masterFx.cutoff = 0;
          audio?.engine.masterFx?.setCutoff(0);
        }
        if (state.masterFx.hipass !== 0) {
          state.masterFx.hipass = 0;
          audio?.engine.masterFx?.setHipass(0);
        }
        if (filterHolder === 'host') filterHolder = null;
      }
      setLabel('—');
      queuePatch({ masterFx: { cutoff: state.masterFx.cutoff, hipass: state.masterFx.hipass, hold: state.masterFx.hold } });
      return;
    }
    const { division } = fxZone(point);
    const { cutoff, hipass } = fxFilter(point);
    filterHolder = 'host';
    // The left lane is filter-only: sliding into it releases the stutter
    // without lifting the finger, sliding back out re-grabs the slice.
    const wantsHold = Boolean(division);
    // Trust the engine's own held flag, not the mirrored state: if a capture
    // threw mid-schedule the engine released while state.masterFx.hold stayed
    // true, and a stale `wasHeld` would skip re-grabbing — the pad then moved
    // the filter but the beat never stuttered.
    const wasHeld = Boolean(audio?.engine.masterFx?.holding?.()) && masterHolder === 'host';
    state.masterFx.cutoff = cutoff;
    state.masterFx.hipass = hipass;
    if (wantsHold) {
      const divisionChanged = state.masterFx.division !== division;
      state.masterFx.division = division;
      state.masterFx.hold = true;
      if (!wasHeld) {
        masterHolder = 'host';
        audio?.engine.masterFx?.setDivision(division);
        audio?.engine.masterFx?.setHold(true);
      } else if (divisionChanged) {
        // A held stutter re-grabs the slice on a zone crossing.
        audio?.engine.masterFx?.setDivision(division);
      }
      if (!wasHeld || divisionChanged) {
        setLabel(fxCaption(point));
        audio?.engine.masterFx?.setCutoff(cutoff);
        audio?.engine.masterFx?.setHipass(hipass);
        queuePatch({ masterFx: { division, hold: true, cutoff, hipass } });
        return;
      }
```

The stutter itself is a delay-line grab in
`src/audio/effects.js:755-776` — `capture()` at `tone.immediate()`:

```js
  const capture = () => {
    const now = tone.immediate();
    const length = sliceLength();
    const fade = Math.min(0.004, length * 0.12);
    try {
      held = true;
      captureEnd = now + length;
      delay.delayTime.cancelScheduledValues(now);
      delay.delayTime.setValueAtTime(length, now);
      delay.feedback.cancelScheduledValues(now);
      delay.feedback.setValueAtTime(0, now);
      delay.feedback.setValueAtTime(1, now + length);
      grab.gain.cancelScheduledValues(now);
      grab.gain.setValueAtTime(1, now);
      grab.gain.setValueAtTime(1, now + Math.max(0, length - fade));
      grab.gain.linearRampToValueAtTime(0, now + length);
      scheduleMix(now);
    } catch (error) {
      console.error(error);
      release();
    }
  };
```

and the release, `src/audio/effects.js:778-799`:

```js
  const release = () => {
    const now = tone.immediate();
    held = false;
    grab.gain.cancelScheduledValues(now);
    grab.gain.setValueAtTime(0, now);
    delay.feedback.cancelScheduledValues(now);
    delay.feedback.setValueAtTime(0, now);
    /** Releasing mid-crossfade anchors to the value the param truly reached;
     * a `.value` read here would be a stale main-thread guess. */
    const hold = (param) => {
      if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now);
      } else {
        param.cancelScheduledValues(now);
        param.setValueAtTime(param.value, now);
      }
    };
    hold(live.gain);
    hold(repeat.gain);
    live.gain.linearRampToValueAtTime(1, now + 0.01);
    repeat.gain.linearRampToValueAtTime(0, now + 0.01);
  };
```

The zone map, `src/audio/effects.js:594-598`:

```js
const REPEAT_BEATS = { '4n': 1, '8n': 0.5, '16n': 0.25, '32n': 0.125 };
/** Stutter divisions, coarse → dense. The FX pad maps these to X zones. */
export const REPEAT_ORDER = ['4n', '8n', '16n', '32n'];
/** FX pad X zones, left → right: a filter-only lane, then the stutter divisions. */
export const FX_PAD_DIVISIONS = [null, ...REPEAT_ORDER];
```

## 5. Measured: context + touch → audio-node call

`node scripts/latency-probe.mjs` (Full) and `... lite` (Lite). Host ctx of the
real engine (`__jam.audio.engine.tone.getContext()`):

| field | Full | Lite |
|---|---|---|
| `sampleRate` | 48000 | 24000 |
| `baseLatency` | 10.0 ms | 10.67 ms |
| `outputLatency` | 40 ms | 40 ms |
| `renderQuantumSize` | 256 | 256 |
| Tone `lookAhead` | 0.03 s | 0.06 s |
| Tone `updateInterval` | 0.012 s | 0.025 s |
| `tone.now() − ctx.currentTime` | +30 ms | +60 ms |
| `tone.immediate() − ctx.currentTime` | 0 ms | 0 ms |

Option matrix (blank page): `outputLatency` is 40–48 ms regardless of
`latencyHint`; `baseLatency` ≈10 ms (10.67 at renderSizeHint 512, 21.3 at
24 kHz + rs512). So `latencyHint:'balanced'` buys nothing measurable on this
box — `renderSizeHint:256` doubles the render budget for free.

Touch → audio-node call (`source.start(when) − ctx.currentTime` at call time;
negative = "in the past", i.e. plays on the next quantum):

| gesture | Full | Lite |
|---|---|---|
| XY pad down → first `start` | −5.3 ms … 0 ms | +1 ms |
| event → first `start()` (main-thread) | −12 ms* | −4.2 ms* |
| event → paint (rAF) | 8.2 ms | 8.3 ms |
| sampler pad tap → `buf.start` | −4.3 ms | +1 ms |
| FX down → capture params | 0 … +62–74 ms | 0 … +62–74 ms |
| FX up → release ramps | +10 ms | +10 ms |
| move burst | 30 moves → 36 retriggers | 32 moves → 4 retriggers |

\* the probe's trailing listener fires after the app's own handler, so the
negative number means the audio call already ran when the tracer saw the event.

FX numbers decoded: the probe tapped at x=0.8 → `FX_PAD_DIVISIONS[4]` = `32n`;
at 120 BPM a 32n slice is 62.5 ms. The `0`/`+58.5`/`+62.5`/`+74.5` params are
`capture()`'s gates: `delayTime`/`feedback`/`grab.gain` set at `now` (+0),
`feedback→1` and `grab.gain` hold at `now+length` (+62.5, `58.5` = `length−fade`
with `fade=4`), the `linearRamp` ends at `+74.5` (`62.5+12` — `scheduleMix`'s
12 ms crossfade). Everything lands on the slice boundary, not the touch —
by design. Release anchors with `cancelAndHoldAtTime` then ramps 10 ms.

Mixed-clock collision test (pending transport-style events +30–75 ms + live
immediate touches on mono bass & pool): **0 errors, 0 stuck notes** in both
modes. Cold sampler tap inside the decode window: hit queued, fired after load
(`bufStarts ≥ 2`).

## 6. Guest → server → host leg

Guest pad handlers route touches to the socket — `onStart`/`onMove`/`onEnd`
call `socket.sendTouch(touchPayload(point))`
(`src/views/controller.js:1740,1757,1774`; `touchPayload` at L1720-1726 adds
`mode` + per-finger `instrument`).

`src/network/socket.js:284-289` — `move` flies `volatile`, down/up reliable:

```js
  sendTouch(touch) {
    if (!this.#socket) return;
    const payload = { ...touch, clientTime: Date.now() };
    if (touch.type === 'move') this.#socket.volatile.emit(EVENTS.touch, payload);
    else this.#socket.emit(EVENTS.touch, payload);
  }
```

`server/server.js:153-167` — server stamps `serverTime`, relays volatile for
moves only:

```js
  socket.on('controller:touch', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'controller') return;
    const session = sessions.get(code);
    if (!session) return;
    const outgoing = {
      ...payload,
      peerId: socket.id,
      name: socket.data.name,
      serverTime: Date.now(),
    };
    // Only 'move' is loss-tolerant — a dropped down/up would desync a take.
    if (payload?.type === 'move') emitVolatile(session.hostId, 'controller:touch', outgoing, socket.id);
    else io.to(session.hostId).emit('controller:touch', outgoing);
  });
```

Measured loopback (guest and host tabs on the same machine; `clientTime`
Date.now → host ws receive): **2–4 ms transit** per packet (down 2 ms, move
3–4 ms, up 2–3 ms). Host-side attack params landed at −4.3 ms (Full) / +1 ms
(Lite) ahead — i.e. the network leg adds only socket transit; scheduling on
arrival is identical to a local touch. `CONTROL_THROTTLE_MS = 25`
(`src/network/socket.js:37`) coalesces slider-type controls; pad `move`s are
throttled 22 ms at the TouchPad instead.

## 7. Where the remaining latency lives

- `outputLatency` 40 ms — OS mixer + device path; untouchable from JS.
- Transport-locked things deliberately stay at `tone.now()` (+30/+60 ms):
  recorder note-ons scheduled on the grid, `previewBpm` ramps, drum scheduler.
- Lite trades +30 ms look-ahead and half sample rate for the 24 kHz render
  thread — the right call on weak CPUs; live touch scheduling is unaffected.
- Underruns in headless shell: 180 events during the probe (muted, occluded);
  lite run: 1 event. Real-GPU numbers will differ.
