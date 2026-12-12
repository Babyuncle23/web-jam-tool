# 04 — Rhythm strip, note-roll paint & the playhead

Scope: `src/ui/rhythm-strip.js` (874), `src/ui/note-roll.js` (485),
`src/views/host.js` playhead code, `style.css` strip rules.
`main @ 8cfa408`. This file owns the symptom-4 *render* half — the data
side is in file 03.

## Gesture grammar (rhythm-strip.js:1-35 header)

```js
 1|/** ... gesture grammar (header) ...
26| *   hold ≥ 320 ms             pulse + vibrate; then horizontal = duration
...
39|import { wrapSegments, noteDuration } from './note-roll.js';
```

## Cluster build — notes → strip clusters (rhythm-strip.js:~390-478)

`setData(notes, {steps, expanded})` groups same-step attacks into clusters;
each cluster's duration is the **max `noteDuration` of its members**
(line 434):

```js
434|          const duration = Math.max(...at.map((n) => noteDuration(n, steps)));
438|          duration,
```

So one member with a bogus `endStep` inflates the whole cluster's painted
span — relevant to symptom 4 (a held take drags its cluster to full width).

`paintCluster` (322-346) lays each cluster's `rowPieces`/`wrapSegments`
pieces as positioned `.cluster__seg` divs:

```js
322|  function paintCluster(c, step = c.step, duration = c.duration) {
334|    const pieces = rowPieces(step, duration, view.steps, expanded)
335|      ?? wrapSegments({ step }, duration, view.steps).map((s) => ({ ...s, row: 0 }));
346|        el.style.setProperty('--strip-z', String(10 + Math.max(0, 64 - c.duration)));
377|        seg.className = `cluster__seg cluster__seg--${piece.part}`;
378|        seg.style.left = `${piece.start * px + 1}px`;
379|        seg.style.width = `${Math.max(6, piece.len * px - 2)}px`;
```

`rowPieces` (87-120) splits a (possibly wrapping) span into per-row runs in
expanded mode; `wrapSegments` is the collapsed-mode fallback.

## note-roll.js — duration & wrap math (the symptom-4 clamp)

```js
234|export function wrapSegments(note, duration, steps) {
235|  const head = Math.max(1, Math.min(duration, steps - note.step));
236|  if (head >= duration) return [{ start: note.step, len: duration, part: 'main' }];
237|  return [
238|    { start: note.step, len: head, part: 'head' },
239|    { start: 0, len: duration - head, part: 'tail' },
240|  ];
241|}
```

```js
479|export function noteDuration(note, steps) {
480|  let duration = (note.endStep ?? note.step + 1) - note.step;
481|  if (duration <= 0) duration += steps;
482|  return Math.max(1, Math.min(steps, duration));
483|}
```

`noteDuration` is the funnel: `endStep` (absolute, from `#posNow()`) minus
`step` (mod) → once `endStep ≥ loopSteps`, `duration` clamps to `steps` →
`wrapSegments` emits `head` covering steps step..steps-1 **plus** `tail`
covering 0..(duration-head) — i.e. the *entire strip*. That is the
"super-long note" the user sees: not a `≤0` wrap but an over-large
positive span.

`patchRollNotes` (367-412) re-paints strips in place keyed by
`voice@midi@part`; `stripSignature` (260-263) includes `duration`, so the
bogus endStep also *re-renders the element* every open-take frame.

## The playhead — host side (host.js:929-1056)

`highlightStep` is the Draw-callback entry (drums `#onStep`):

```js
929|  function highlightStep(step, atTime) {
930|    litStep = step;
931|    if (!el.drumsSheet.hidden) drumGrid.setLit(step);
932|    const running = Boolean(audio?.engine.transportRunning);
933|    const shown = running && step >= 0 ? step % Math.max(1, state.noteSteps) : parkedLoopStep();
934|    paintNotePlayhead(step);
...
940|    const stepDur = beatSeconds() / 4;
941|    let frac = 0;
942|    if (running && Number.isFinite(atTime) && stepDur > 0) {
943|      const ctxNow = audio?.engine?.tone?.getContext?.().rawContext?.currentTime;
944|      if (Number.isFinite(ctxNow)) frac = Math.min(8, Math.max(-1, (ctxNow - atTime) / stepDur));
945|    }
946|    /* While the rAF drive loop owns the playheads, per-step retune calls
947|       would fight it — the frame writes the true clock position itself. */
948|    if (!driveRaf) {
949|      strip?.tick({ step: shown ?? 0, running, beatSeconds: beatSeconds(), steps: state.noteSteps, frac });
950|      tickFxPlayhead({ step: shown ?? 0, running, beatSeconds: beatSeconds(), steps: state.noteSteps, frac });
951|    }
952|    if (running) ensurePlayheadDrive();
953|    syncPadPulse(running, step);
954|    renderer.setLitStep(running && step >= 0 ? step % Math.max(1, state.noteSteps) : -1);
```

`posNowSteps` — the shared clock basis (997-1003):

```js
997|  function posNowSteps() {
998|    const transport = audio?.engine?.tone?.getTransport?.();
999|    if (!transport) return null;
1000|    const ticksPerStep = (transport.PPQ || 192) / 4;
1001|    const at = audio.engine.audibleTime ? audio.engine.audibleTime() : audio.engine.tone.immediate();
1002|    return transport.getTicksAtTime(at) / ticksPerStep;
1003|  }
```

rAF drive (1010-1026) — writes `drivePos` every frame so the carrier never
free-runs between Draw callbacks:

```js
1010|  let driveRaf = 0;
1011|  function ensurePlayheadDrive() {
1012|    if (driveRaf || !audio?.engine?.transportRunning) return;
1013|    driveRaf = requestAnimationFrame(drivePlayheads);
1014|  }
1015|  function drivePlayheads() {
1016|    driveRaf = 0;
1017|    if (!audio?.engine?.transportRunning) return;
1018|    const pos = posNowSteps();
1019|    if (pos == null || !Number.isFinite(pos)) return;
1020|    const n = Math.max(1, state.noteSteps);
1021|    const beat = beatSeconds();
1022|    const local = ((pos % n) + n) % n;
1023|    strip?.tick({ step: Math.floor(local), running: true, beatSeconds: beat, steps: n, drivePos: local });
1024|    tickFxPlayhead({ step: Math.floor(local), running: true, beatSeconds: beat, steps: n, drivePos: local });
1025|    driveRaf = requestAnimationFrame(drivePlayheads);
1026|  }
```

`paintNotePlayhead` (1042-1055) — the wire position is the **fractional
audio-clock step** (same domain as guest lag and recorded stamps); live
volatile pulses fire only on quarter-note boundaries
(`floor(absolute) % 4 === 0`), boundary pulses ride `pulseNow(reliable)`.

`parkedLoopStep` (1028-1032) is the stopped-state parked position.

## rhythm-strip tick — driven vs. seeked carrier (773-850)

```js
773|  function tick({ step, running, beatSeconds, steps, frac = 0, slackMs = DRIFT_MS, drivePos = null }) {
774|    const n = Math.max(1, steps || view.steps);
775|    const loopS = Math.max(0.25, (n * beatSeconds) / 4);
776|    if (running) {
777|      const stepMs = (loopS / n) * 1000;
778|      const now = performance.now();
784|      const at = step + frac;
785|      let implied = carrier.anchorStep + (now - carrier.anchorAt) / stepMs;
786|      /* animation-delay on a RUNNING animation is relative to its fixed
787|         startTime, not to now: the rendered phase is (currentTime + |delay|)
788|         mod duration. Writing delay = −pos·loopS/n double-counts the elapsed
789|         sweep (render ≈ pos + ct·rate — it literally ran 2× fast). The
790|         honest seek subtracts the animation's own currentTime so the phase
791|         lands on the intended position at this instant. */
792|      const writeSeek = (posSteps) => {
793|        const anim = carrierEl.getAnimations?.()[0];
794|        const ctSec = anim?.currentTime != null ? (anim.currentTime / 1000) : 0;
795|        const pSec = (((posSteps % n) + n) % n) * loopS / n;
796|        const off = (((pSec - ctSec) % loopS) + loopS) % loopS;
797|        strip.style.setProperty('--loop-seconds', `${loopS}s`);
798|        strip.style.setProperty('--loop-delay', `${-off}s`);
799|        strip.classList.add('is-running');
800|      };
801|      if (drivePos != null) {
802|        /* Driven mode: the caller's rAF loop owns the phase — the carrier
803|           is parked off its @keyframes sweep (is-driven kills the CSS
804|           animation) and lands on the true clock position by direct
805|           transform every frame. No delay-write seeks — a running
806|           animation's delay double-counts elapsed time and mobile
807|           compositors resync visibly on mid-flight rewrites. */
808|        carrier = { running: true, seconds: loopS, steps: n, anchorStep: drivePos, anchorAt: now, parked: -1 };
809|        strip.classList.add('is-running', 'is-driven');
810|        positionCarriers(((drivePos % n) + n) % n);
811|        implied = drivePos;
812|      } else {
813|        const drift = Math.abs(implied - at) * stepMs;
814|        if (!carrier.running || carrier.seconds !== loopS || carrier.steps !== n || drift > slackMs) {
815|          carrier = { running: true, seconds: loopS, steps: n, anchorStep: at, anchorAt: now, parked: -1 };
816|          strip.classList.remove('is-driven');
817|          carrierEl.style.transform = '';
818|          carrierEl2.style.transform = '';
819|          writeSeek(at);
820|        }
821|      }
822|      if (!opts.hardLite()) {
823|        const local = step % n;
824|        const hit = clusters.find((c) => c.step === local) ?? null;
825|        if (hit !== lastLitCluster) { … is-playing toggle … }
830|        if (local % 16 === 0) { … is-bar-on toggle … }
840|      }
841|      return implied - step;
```

Two carrier modes: **seeked** (CSS `@keyframes strip-loop` + retuned
`--loop-delay` only on >`slackMs` drift — the pre-HEAD mechanism) and
**driven** (rAF `translateX` under `.is-driven`, HEAD). The `--abuts`
separator was deleted in HEAD; `.is-driven` kills the keyframe animation
in CSS.

`positionCarriers` (~245-253): `translateX(((local % span)/span − 1)·100%)`
— carriers sit one loop-width to the left and sweep right.

`tick` returns `implied − step` (the carrier's phase gap in steps) — the
guest sync layer consumes it for latency estimation (file 06); `null` when
not running.

## CSS (style.css:2867-3106)

```css
2986|.is-driven …      /* kills the @keyframes strip-loop animation — rAF writes transform */
3003|@keyframes strip-loop { … carrier sweep }
```

`.is-driven` parks the compositor animation so the inline
`translateX` owns the phase (otherwise the running animation beats the
inline transform). `strip-expand`/`strip-row2` rules handle the expanded
second row; `cluster__seg--head/--tail/--main` carry the piece styling.

## How symptom 4 surfaces here

A held take → `notes()` returns `endStep = absolute pos` → `setData` →
`noteDuration` clamps to `steps` → `paintCluster` paints head+tail across
the whole strip (and both rows when expanded). Meanwhile the *playhead*
is correct (driven off `posNowSteps` which is properly modded at line
1022). So the anomaly is a *strip paint* artifact, not a transport error —
the fix belongs in `synth.js:2376`/`noteDuration`, not here.
