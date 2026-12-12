# 03 — Synth voices & the PerformanceRecorder

Scope: `src/audio/synth.js` (2976 lines). All code verbatim at
`main @ 8cfa408`. This file holds both symptom-3 (stuck notes) and
symptom-4 (super-long open take) evidence.

## Voice pools & polyphony caps

`createPooledVoice` (640-778): a takeFree→stealSlot→stagger pool. Polyphony
per instrument at ~805-807; `setLite` re-caps live (1220-1233):

```js
1220|  /**
1221|   * Dynamic lite: caps the active voices (pad 8, organ 8, kalimba 5, synth 6)
1222|   * and shortens the pad tail to 1.4 s. The pools stay built — a cap above
1223|   * the pool size just clamps, so Full restores by lifting the caps back.
1224|   */
1225|  setLite(on) {
1226|    const lite = Boolean(on);
1227|    const caps = lite
1228|      ? { pad: 8, organ: 8, kalimba: 5, synth: 6 }
1229|      : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
1230|    for (const [instrument, n] of Object.entries(caps)) this.#voices[instrument]?.setPolyphony?.(n);
1231|    this.#voices.pad?.setRelease?.(lite ? 1.4 : 2.2);
1232|    return lite;
1233|  }
```

Touch handlers: `attack` (1059), `move` (1115 — pitch slide on the same
voice, quantised to semitone steps), `choke` (1150), `release` (1163),
`releaseMatching(prefix)` (1183 — kills a whole `loop:player:` family),
`silence()` (1211-1218 — clears `#active`, `#bassNotes`, `#chopped`, calls
`voice.silence?.()` on every pool).

## The recorder's clock (synth.js:1381-1410)

```js
1381|  /**
1382|   * The loop position on the clock the playhead and the player's ears
1383|   * share. transport.ticks reads now() = currentTime + lookAhead, which
1384|   * stamps every onset ~0.2–0.4 of a step (Lite) ahead of the aimed grid.
1385|   * audibleTime() goes one layer further than immediate(): the speaker
1386|   * plays samples rendered baseLatency+outputLatency ago, so the heard
1387|   * beat sits behind the render clock — stamps and the playhead both live
1388|   * on what is heard, not what is being mixed.
1389|   */
1390|  #posNow() {
1391|    const transport = this.#tone.getTransport();
1392|    const ticksPerStep = (transport.PPQ || 192) / 4;
1393|    const at = this.#engine?.audibleTime ? this.#engine.audibleTime() : this.#tone.immediate();
1394|    return transport.getTicksAtTime(at) / ticksPerStep;
1395|  }
1396|
1397|  /**
1398|   * A guest's touch lands one network hop late. The packet carries their
1399|   * measured RTT/2 (ms); shifting the stamp position back by that many
1400|   * steps lands the note where their playhead was when they tapped.
1401|   * Read as a ticks delta so a mid-ramp tempo can't misprice the span.
1402|   */
1403|  #lagSteps(lagMs) {
1404|    const ms = Math.min(600, Math.max(0, Number(lagMs) || 0));
1405|    if (!ms) return 0;
1406|    const transport = this.#tone.getTransport();
1407|    const ticksPerStep = (transport.PPQ || 192) / 4;
1408|    const now = this.#tone.immediate();
1409|    return (transport.getTicksAtTime(now) - transport.getTicksAtTime(now - ms / 1000)) / ticksPerStep;
1410|  }
```

**`#posNow()` is absolute** — no `% loopSteps`. Every consumer except
`notes()` (see file 01/04) mods it before use.

## capture() — the write path (synth.js:1713-1806)

```js
1718|  capture(event, gesture) {
1719|    if (!this.#recording) return false;
1720|    // Same <0 clamp as captureHit: a pre-step-0 press must quantize to
1721|    // step 0, not wrap to the strip's far end.
1722|    const pos = Math.max(0, this.#posNow() - this.#lagSteps(event.lagMs));
1723|    // Anticipation window: a press up to 35% early lands on the coming
1724|    // step — floor(pos + 0.35) for 'down' AND 'move' so a quick tap-drag
1725|    // can't write a false back-slide off the 'down'. The release keeps
1726|    // round(): pos is monotonic inside a gesture, so 'up' never precedes
1727|    // the 'on' that opened the take. Onsets quantize onto the player's
1728|    // snap grid (1=1/16, 2=1/8, 4=1/4); the release stays unquantized.
1729|    const s = this.#snapSteps;
1730|    const attackAbs = event.type === 'up' ? null : Math.floor(pos / s + 0.35 + 1e-6) * s;
1731|    let step = (event.type === 'up' ? Math.round(pos + 1e-6) : attackAbs) % this.#loopSteps;
1732|    if (step < 0) step += this.#loopSteps;
```

Down-path bookkeeping and stale-take safety (1734-1754):

```js
1734|    if (event.type === 'down') {
1735|      this.#takes.set(event.id, (this.#takes.get(event.id) ?? 0) + 1);
1736|    }
1737|    const take = this.#takes.get(event.id) ?? 1;
1738|    const voiceId = `${event.id}#${take}`;
...
1749|    // A re-press whose previous note-off never arrived must not orphan it.
1750|    if (event.type === 'down' && take > 1) {
1751|      const stale = `${event.id}#${take - 1}`;
1752|      if (this.#chordTakes.has(stale) && this.#closeChordTake(stale, step, pitched)) this.#commitTake(stale);
1753|      if (this.#line.has(stale) && this.#closeSingleTake(stale, step, pitched)) this.#commitTake(stale);
1754|    }
```

The 'up' path (1756-1777) — staccato guard pins a sub-anticipation tap to a
one-step note off its own attack instead of writing `up < on`:

```js
1758|    if (event.type === 'up') {
1759|      // Staccato guard: with a coarse snap the take's attack may sit up to
1760|      // ~1.4 steps ahead of the raw press. A release landing behind that
1761|      // quantized attack would write 'up' before 'on' — a full-loop drone.
1762|      // Pin those taps to a one-step note off the attack instead. Held
1763|      // spans (a real wrap-around sustain) keep the raw rounded step.
1764|      const takeAbs = this.#takeAttack.get(voiceId);
1765|      if (takeAbs !== undefined && pos <= takeAbs + 0.15) {
1766|        const attack = ((Math.floor(takeAbs) % this.#loopSteps) + this.#loopSteps) % this.#loopSteps;
1767|        step = (attack + 1) % this.#loopSteps;
1768|      }
1769|      const closed = this.#chordTakes.has(voiceId)
1770|        ? this.#closeChordTake(voiceId, step, pitched)
1771|        : this.#closeSingleTake(voiceId, step, pitched);
1772|      if (closed) this.#commitTake(voiceId);
1773|      // A restore wiped this take's events: nothing to close and the finger
1774|      // is gone, so its stashed undo target is dead weight.
1775|      else this.#takePre.delete(voiceId);
1776|      return closed;
1777|    }
```

Slide segments (1786-1800): a move to a *different* pitch on a *different*
step writes `up` for the last segment and opens `~n{step}` — a split-slide
chain under one take base.

## Sampler hits (synth.js:1633-1711)

`captureHit` writes on+up (one-shots) or on+open-gate (gate pads):

```js
1633|  captureHit(sample, lagMs) {
1634|    if (!this.#recording || !sample) return false;
1635|    // pos can sit below 0 while the transport counts in (or when the
1636|    // audible clock trails the render clock): a negative quantize wraps
1637|    // the tap to step loopSteps-1 instead of 0 — clamp before the floor.
1638|    const pos = Math.max(0, this.#posNow() - this.#lagSteps(lagMs));
...
1668|      let opens = this.#openHits.get(String(sample));
1669|      if (!opens) this.#openHits.set(String(sample), (opens = []));
1670|      opens.push({ voiceId, onAbs: Math.floor(pos / s + 0.35 + 1e-6) * s, onPos: pos, on: event });
1671|    } else {
1672|      this.#put({ ...event, step: (step + 1) % this.#loopSteps, type: 'up' });
```

`captureRelease` (1687-1711) hangs the `up` off the **quantized** attack
(`hit.onAbs`) with the **real** held span measured from the raw press —
so `up` can never precede `on`:

```js
1696|      const held = pos - (hit.onPos ?? hit.onAbs);
1700|      const span = Math.min(Math.max(0.02, held), this.#loopSteps - 0.02);
1701|      const absUp = hit.onAbs + span;
1702|      const upStep = ((Math.floor(absUp) % this.#loopSteps) + this.#loopSteps) % this.#loopSteps;
1703|      const frac = absUp - Math.floor(absUp);
1704|      this.#put({ ...hit.on, step: upStep, type: 'up', frac });
1705|      // The take's loop voice dies with the finger — same rule as
1706|      // #silenceTake for notes; waiting for the recorded 'up' step would
1707|      // leave a gate pad ringing (and lit) almost a whole extra cycle.
1708|      this.#sampler?.release(`loop:${this.#playerId}:${hit.voiceId}`);
```

`frac` (0..1 of a step) is what lets `notes()` paint a gate hit ending
mid-step (`up.step + frac`, line 2376).

## #closeOpenTakes — stop() drains open fingers (1595-1625)

```js
1595|  #closeOpenTakes() {
1596|    const pos = this.#posNow();
1597|    let step = Math.round(pos + 1e-6) % this.#loopSteps;
1598|    if (step < 0) step += this.#loopSteps;
1599|    // Same staccato guard as capture()'s 'up': a take whose attack snapped
1600|    // ahead of the finger gets a one-step close, never a wrap drone.
1601|    const closeStep = (voiceId) => {
1602|      const takeAbs = this.#takeAttack.get(voiceId);
1603|      if (takeAbs === undefined || pos > takeAbs + 0.15) return step;
1604|      const attack = ((Math.floor(takeAbs) % this.#loopSteps) + this.#loopSteps) % this.#loopSteps;
1605|      return (attack + 1) % this.#loopSteps;
1606|    };
1607|    for (const voiceId of [...this.#line.keys()]) {
1608|      const segment = this.#line.get(voiceId) ?? voiceId;
1609|      const last = this.#byVoice.get(segment)?.ons.at(-1);
1610|      if (last && this.#closeSingleTake(voiceId, closeStep(voiceId), last)) this.#commitTake(voiceId);
1611|      else this.#takePre.delete(voiceId);
1612|    }
1613|    this.#line.clear();
1614|    for (const voiceId of [...this.#chordTakes.keys()]) { ... }
1623|    this.#chordTakes.clear();
1624|    for (const sample of [...this.#openHits.keys()]) this.captureRelease(sample);
1625|  }
```

`stop()` (1586-1589) calls it, so Record-off can never strand an 'on'
without its 'up'. `clear()` (2954-2975) additionally
`releaseMatching('loop:{playerId}:')` on synth+sampler.

## The loop tick — one scheduleRepeat for everything (2053-2059, 2232-2249)

```js
2053|  /** Cut the single grid tick — the timeline keeps nothing for an empty loop. */
2054|  #disarmLoop() {
2055|    this.#tickCount = null;
2056|    if (!this.#scheduled.length) return;
2057|    this.#tone.getTransport().clear(this.#scheduled[0]);
2058|    this.#scheduled = [];
2059|  }
```

```js
2232|  #armLoop() {
2233|    if (this.#scheduled.length) return;
2234|    const eventId = this.#tone.getTransport().scheduleRepeat((time) => this.#tick(time), '16n', 0);
2235|    this.#scheduled.push(eventId);
2236|  }
2238|  /** Armed iff the loop holds events: scheduledCount is 0 or 1, never 2×events. */
2239|  #syncTick() {
2240|    if (!this.#events.length) this.#disarmLoop(); else this.#armLoop();
```

`#tick` counts callbacks rather than re-deriving the step
(2244-2249 comment): *"getTicksAtTime(time) under a mid-ramp tempo change
can project a step ahead and jump over an 'up', leaving its loop voice
ringing forever"* — the count reseeds only on a real backward jump
(`#realTicks` watch, 1280-1283). This is the loop-voice anti-stuck-note
mechanism: an 'up' event can only be skipped by a transport discontinuity,
not by projection error.

## notes() — the paint model (2353-2408) ← symptom 4 site

```js
2357|  notes() {
2358|    // A held take's endStep moves with the clock — the cache may only
2359|    // serve a fully closed map or the live bar would freeze mid-grow.
2360|    const openTake = this.#line.size > 0 || this.#chordTakes.size > 0 || this.#openHits.size > 0;
2361|    if (this.#notesCache && !openTake) return this.#notesCache.slice();
2362|    const rows = [];
2363|    for (const [voiceId, group] of this.#byVoice) {
2364|      const segments = [];
2365|      for (const on of group.ons) {
2366|        const key = storedPitchKey(on);
2367|        const previous = segments[segments.length - 1];
2368|        if (previous?.key === key) continue;
2369|        if (previous) previous.end = on.step;
2370|        segments.push({ on, key, end: null });
2371|      }
2372|      if (!segments.length) continue;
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
2387|        rows.push({
2388|          voiceId: split ? `${voiceId}@@${step}` : voiceId,
...
2397|          step,
2398|          endStep,
```

Line 2376 is the defect: `#posNow()` returns *absolute* steps while
`segment.on.step` is mod-`loopSteps`. The 2385 guard fixes only the
`endStep < step` anticipation case. Once `posNow ≥ loopSteps`, every open
take's `endStep` overshoots → `noteDuration` clamps to full width → the
"super-long note". Full trace in file 01. The `if (!openTake)` cache bypass
(2360-2361) is *because* endStep moves — the cache intentionally never
serves while a take is open, so the bug re-renders continuously.

## Stuck-note safety net inventory (symptom 3)

- `capture()` `take>1` stale close (1750-1754) — re-press of a finger whose
  note-off was lost.
- `#closeOpenTakes` on `stop()` (1595-1625).
- `#chopChords` (2030-2051) — a same-instrument chord on the same step
  chokes earlier chord voices.
- `#setReleaseStep` (2061-2089) — writes a missing 'up' when chopping a
  sounding voice.
- `restoreEvents` (2419-2476) — re-disarms and releases voices whose
  signature changed, keeping untouched ones ringing.
- `release`/`releaseMatching` on every structural mutation
  (`setLoopSteps` 1528-1529, `#applyStepShifts` 2803-2811, `removeNote`
  2692-2693, `clear` 2972-2973).
- `silence()` (1212-1218) — drops every oscillator incl. ones the finger
  map forgot.
- Volatile *moves* can drop (safe); down/up/control are reliable — so a
  lost `up` should only come from a *process* gap (page hidden mid-gesture,
  `pointercancel` path, guest disconnect) — see file 06 for wire coverage.

## Follow-up findings (clarifying questions)

**`setPolyphony(n)` is a soft cap, not a choke.** The setter (763-765)
only writes `cap`:

```js
763|    setPolyphony(next) {
764|      cap = Math.max(1, Math.min(pool.length, Math.round(Number(next)) || pool.length));
765|      return cap;
766|    },
```

Already-sounding slots with indices ≥ the new cap keep ringing until
released naturally — the cap only affects *new* attacks via `overCap`
at 728 (`pool.length - free.length >= cap` → `stealSlot`). A live
Full→Lite flip is graceful: no audible cut, polyphony thins as fingers
lift. (Comment at 649: *"lite shrinks polyphony without a rebuild"*;
at 726-727: *"a new note steals instead of growing the active set"*.)

**`#tick` performs events in bucket insertion order — no up-first sort.**
`#byStep` buckets are appended in `#put` order (2220-2222), and `#tick`
runs `for (const event of events) this.#perform(event, time)` (2270).
Same-voice `up`+`on` on one step keep their written order because
`capture()`'s slide path `#put`s the `up` before the `on` (1793-1799).
Across voices the order is whatever arrived first; per-voice the
`releaseAt`/`slot.at` guards (`+0.0005`/`+0.0001` nudges at 654/606/734)
keep the envelope ordering sane regardless.

**Do release paths cancel a *future* attack inside the lookAhead window?**
Partially. `release`/`releaseMatching`/`silence` →
`slot.synth.triggerRelease(max(when, slot.at + 0.0005))` — Tone's
`Envelope.triggerRelease` internally `cancelScheduledValues(at)` on the
gain param, so a pending `triggerAttack` envelope event ≥ `at` is
cancelled (the note cannot re-fire). But `oscillator.start(at)` on the
source node is not an AudioParam event — it is *not* cancelled: a pending
attack inside `[currentTime, currentTime+lookAhead]` leaves a **silent
free-running oscillator** (CPU waste, no audible artifact) until the slot
is reused via `keepAlive`/`oscillator.restart` (661). So releases are
audibly safe in-window but leak oscillator CPU — on a 60 ms lite window
that waste is bounded by the pool size.
