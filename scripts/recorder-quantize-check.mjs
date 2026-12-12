/**
 * Pure checks for PerformanceRecorder: the 0.35 anticipation capture window,
 * nudge/snapEighths shifts, and the 'last take' scope. Mock transport and a
 * silent synth — no browser, no audio context.
 */
import assert from 'node:assert/strict';

import { PerformanceRecorder, LOOP_STEPS, SAMPLER_INSTRUMENT } from '../src/audio/synth.js';

const TICKS_PER_STEP = 48; // PPQ 192 / 4
/** 120 bpm → 2 beats/s → 384 ticks/s; one 16th-step is 0.125 s = 48 ticks. */
const TICKS_PER_SECOND = 384;
const SECONDS_PER_STEP = 0.125;

const clock = { ticks: 0 };
let nowSec = 0;
const engine = {
  audibleTime: () => nowSec,
  tone: {
    immediate: () => nowSec,
    getTransport: () => ({
      PPQ: 192,
      ticks: clock.ticks,
      bpm: { value: 120 },
      getTicksAtTime: (t) => t * TICKS_PER_SECOND,
      scheduleRepeat: () => 1,
      clear: () => {},
    }),
  },
};
const synth = {
  release() {},
  releaseMatching() {},
  choke() {},
  attack() {},
  move() {},
  ensureLoaded() {},
};
const sampler = { release() {}, releaseMatching() {}, ensureLoaded() {} };

function fresh(hooks = {}) {
  const recorder = new PerformanceRecorder(engine, synth, {
    playerId: 't',
    sampler,
    onTake: hooks.onTake,
  });
  recorder.start();
  return recorder;
}

const at = (pos) => {
  clock.ticks = pos * TICKS_PER_STEP;
  nowSec = pos * SECONDS_PER_STEP;
};

const tap = (recorder, id, pos, extra = {}) => {
  at(pos);
  const event = {
    type: 'down',
    id,
    x: 0.5,
    y: 0.5,
    mode: 'single',
    instrument: 'pad',
    degree: 0,
    ...extra,
  };
  recorder.capture(event, { degree: event.degree, mode: event.mode, instrument: event.instrument, extension: event.extension });
};

const drag = (recorder, id, pos, extra = {}) => {
  at(pos);
  const event = {
    type: 'move',
    id,
    x: 0.5,
    y: 0.5,
    mode: 'single',
    instrument: 'pad',
    degree: 0,
    ...extra,
  };
  recorder.capture(event, { degree: event.degree, mode: event.mode, instrument: event.instrument, extension: event.extension });
};

const lift = (recorder, id, pos, extra = {}) => {
  at(pos);
  const event = {
    type: 'up',
    id,
    x: 0.5,
    y: 0.5,
    mode: 'single',
    instrument: 'pad',
    degree: 0,
    ...extra,
  };
  recorder.capture(event, { degree: event.degree, mode: event.mode, instrument: event.instrument });
};

const eventsOf = (recorder, voiceId, type) =>
  recorder.exportEvents().filter((event) => event.voiceId === voiceId && (!type || event.type === type));

const noteAt = (recorder, step) => recorder.notes().find((note) => note.step === step);

// ---------- capture(): the 0.35 anticipation window ----------
{
  const rec = fresh();
  tap(rec, 'a', 4.64); // below the window — stays on 4
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 4), 'down 4.64 lands on 4');
  lift(rec, 'a', 5.2);
  assert.equal(noteAt(rec, 4)?.endStep, 5, 'up 5.2 rounds to 5');

  tap(rec, 'a', 4.65); // inside the window — pulls forward to 5
  assert.ok(eventsOf(rec, 'a#2', 'on').some((e) => e.step === 5), 'down 4.65 lands on 5');
  lift(rec, 'a', 5.4); // round(5.4)=5 == attack → pushed to 6
  assert.equal(noteAt(rec, 5)?.endStep, 6, 'up on the attack step still yields a 1-step note');

  // Short tap fully inside the window: down 4.66 → 5, up 4.8 → 5 → 5→6.
  tap(rec, 'a', 4.66);
  lift(rec, 'a', 4.8);
  const note = noteAt(rec, 5);
  assert.ok(note, 'short tap writes a note on 5');
  assert.equal(note.endStep, 6, 'short tap is exactly one step, never zero-length');
}

// ---------- 'move' shares the window — no false back-slide ----------
{
  const rec = fresh();
  tap(rec, 'a', 4.66); // on@5
  drag(rec, 'a', 5.66, { degree: 2 }); // 5.66+0.35=6.01 → slide segment at 6
  assert.ok(eventsOf(rec, 'a#1~n6', 'on').length === 1, 'move 5.66 opens a ~n6 segment');
  assert.ok(eventsOf(rec, 'a#1', 'up').some((e) => e.step === 6), 'base up lands at 6');
  lift(rec, 'a', 6.4); // round=6 == segment attack → pushed to 7
  assert.ok(eventsOf(rec, 'a#1~n6', 'up').some((e) => e.step === 7), '~n6 up at 7');
}

// ---------- captureHit: anticipation + gate span off the real press ----------
{
  const rec = fresh();
  at(4.7);
  rec.captureHit('brah'); // one-shot: on@5, up@6
  assert.ok(eventsOf(rec, 'hit:t:0', 'on').some((e) => e.step === 5), 'hit 4.7 lands on 5');
  assert.ok(eventsOf(rec, 'hit:t:0', 'up').some((e) => e.step === 6), 'one-shot up at 6');

  at(4.7);
  rec.captureHit('omg'); // gate: onAbs=5 (quantized), onPos=4.7 (raw)
  at(4.9);
  rec.captureRelease('omg'); // real span 0.2 → up@5 frac .2 — never a wrap
  const gateUp = eventsOf(rec, 'hit:t:1', 'up')[0];
  assert.equal(gateUp.step, 5, 'gate up stays on the attack step');
  assert.ok(Math.abs(gateUp.frac - 0.2) < 1e-9, 'gate up keeps the real 0.2-step span');

  // Release BEFORE the anticipated step would invert on/up if the span were
  // measured from the raw floor — min 0.02 keeps it positive instead.
  at(4.7);
  rec.captureHit('scratch105');
  at(4.72);
  rec.captureRelease('scratch105');
  const early = eventsOf(rec, 'hit:t:2', 'up')[0];
  assert.equal(early.step, 5, 'early release still lands after the on');
  assert.ok(early.frac <= 0.05, 'early release span clamps to ~0.02');

  // Seam: hit at 31.9 quantizes to 32 → step 0; release 0.3 steps later.
  at(31.9);
  rec.captureHit('omg');
  at(32.2);
  rec.captureRelease('omg');
  const seam = eventsOf(rec, 'hit:t:3', 'up')[0];
  assert.equal(seam.step, 0, 'seam hit up lands at 0');
  assert.ok(Math.abs(seam.frac - 0.3) < 1e-9, 'seam hit keeps its real span');
}

// ---------- nudge: reversible, wraps the seam, chords move whole ----------
{
  const rec = fresh();
  tap(rec, 'a', 4.66); // on@5
  lift(rec, 'a', 6.2); // up@6
  assert.equal(rec.nudge(1), 1, 'one voice moved');
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 6), 'nudge +1 → on 6');
  assert.ok(eventsOf(rec, 'a#1', 'up').some((e) => e.step === 7), 'nudge +1 → up 7');
  rec.nudge(-1);
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 5), 'nudge −1 restores');
  assert.ok(eventsOf(rec, 'a#1', 'up').some((e) => e.step === 6), 'up restores too');

  // Wrap: on@31 up@1 (2-step wrap) — +1 must land on@0 up@2, span intact.
  const seam = fresh();
  tap(seam, 'a', 30.7); // 30.7+0.35=31.05 → on@31
  lift(seam, 'a', 33.2); // round(33.2)=33 % 32 = 1 → up@1
  assert.equal(noteAt(seam, 31)?.endStep, 1, 'wrap note 31→1');
  seam.nudge(1);
  assert.ok(eventsOf(seam, 'a#1', 'on').some((e) => e.step === 0), 'seam nudge → on 0');
  assert.ok(eventsOf(seam, 'a#1', 'up').some((e) => e.step === 2), 'seam nudge → up 2');

  // A chord take is one group — every member slides together.
  const chord = fresh();
  tap(chord, 'c', 4.66, { mode: 'chords', extension: 'triad' });
  lift(chord, 'c', 8.2);
  const members = chord.exportEvents().filter((e) => e.voiceId.startsWith('c#1@'));
  assert.equal(members.filter((e) => e.type === 'on').length, 3, 'triad wrote 3 members');
  assert.ok(members.every((e) => e.group === 'c#1@1'), 'members share the group id');
  chord.nudge(-1);
  assert.ok(
    members.every((e) => chord.exportEvents().find((live) => live.voiceId === e.voiceId && live.type === e.type).step === (e.step + 31) % 32),
    'whole chord moved −1 as a block',
  );

  // A slide take moves base + ~n segments as one voice chain.
  const slide = fresh();
  tap(slide, 'a', 4.66); // on@5
  drag(slide, 'a', 6.0, { degree: 2 }); // base up@6, ~n6 on@6
  lift(slide, 'a', 8.4); // ~n6 up@8
  slide.nudge(1);
  assert.ok(eventsOf(slide, 'a#1', 'on').some((e) => e.step === 6), 'slide base on 5→6');
  assert.ok(eventsOf(slide, 'a#1', 'up').some((e) => e.step === 7), 'slide base up 6→7');
  assert.ok(eventsOf(slide, 'a#1~n6', 'on').some((e) => e.step === 7), 'slide ~n6 on 6→7');
  assert.ok(eventsOf(slide, 'a#1~n6', 'up').some((e) => e.step === 9), 'slide ~n6 up 8→9');
}

// ---------- #lastTake: commit, undo/redo restore, partial delete, clear ----------
{
  let lastPre = null;
  const rec = fresh({ onTake: (events) => { lastPre = events; } });
  assert.equal(rec.hasLastTake, false, 'empty loop has no last take');
  assert.equal(rec.takeSeq, 0);

  const before = rec.exportEvents();
  tap(rec, 'a', 4.66);
  lift(rec, 'a', 6.2);
  assert.equal(rec.hasLastTake, true, 'committed take arms last');
  assert.equal(rec.takeSeq, 1, 'takeSeq bumps on commit');
  assert.equal(rec.nudge(1), 1, 'last scope nudges the take');
  assert.ok(lastPre.length === 0, 'pre-take snapshot was empty');

  // undo removes the voices → last disarms; redo restores ids → re-arms.
  const nudged = rec.exportEvents();
  rec.restoreEvents(before);
  assert.equal(rec.hasLastTake, false, 'undo disarms last');
  rec.restoreEvents(nudged);
  assert.equal(rec.hasLastTake, true, 'redo re-arms last');
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 6), 'restore kept the nudge');

  // Partial chord delete leaves the survivors under 'last'.
  const chord = fresh();
  tap(chord, 'c', 4.66, { mode: 'chords', extension: 'triad' });
  lift(chord, 'c', 8.2);
  chord.removeNote('c#1@1~0');
  assert.equal(chord.hasLastTake, true, 'surviving members keep last armed');
  chord.removeNote('c#1@1~1');
  chord.removeNote('c#1@1~2');
  assert.equal(chord.hasLastTake, false, 'deleting the last member disarms');
  assert.equal(chord.takeSeq, 1, 'takeSeq is not history state');

  // placed: roll-tap notes are not a take — scope falls back to layer.
  const placed = fresh();
  placed.addNote({ step: 3, x: 0.5, instrument: 'pad', degree: 0 });
  assert.equal(placed.hasLastTake, false, 'addNote never arms last');
  assert.equal(placed.takeSeq, 0, 'addNote does not bump takeSeq');
  assert.equal(placed.nudge(1, { scope: 'layer', instrument: 'pad' }), 1, 'layer scope moves it');

  rec.clear();
  assert.equal(rec.hasLastTake, false, 'clear disarms last');
  assert.equal(rec.takeSeq, 0, 'clear resets takeSeq');
}

// ---------- layer scope: instrument filter + sampler separation ----------
{
  const rec = fresh();
  tap(rec, 'a', 4.66, { instrument: 'bass' });
  lift(rec, 'a', 6.2, { instrument: 'bass' });
  tap(rec, 'b', 8.66, { instrument: 'pad' });
  lift(rec, 'b', 10.2, { instrument: 'pad' });
  at(12.7);
  rec.captureHit('brah'); // sampler hit — NOT part of the pad layer

  assert.equal(rec.hasNotesFor('pad'), true);
  assert.equal(rec.hasNotesFor('bass'), true);
  assert.equal(rec.hasNotesFor('organ'), false);
  assert.equal(rec.hasNotesFor(SAMPLER_INSTRUMENT), true);

  const moved = rec.nudge(1, { scope: 'layer', instrument: 'pad' });
  assert.equal(moved, 1, 'layer scope moves only the pad voice');
  assert.ok(eventsOf(rec, 'b#1', 'on').some((e) => e.step === 10), 'pad note moved 9→10');
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 5), 'bass untouched');
  assert.ok(eventsOf(rec, 'hit:t:0', 'on').some((e) => e.step === 13), 'sampler hit is its own layer');
  rec.nudge(1, { scope: 'layer', instrument: SAMPLER_INSTRUMENT });
  assert.ok(eventsOf(rec, 'hit:t:0', 'on').some((e) => e.step === 14), 'sampler layer moves hits');
}

// ---------- open takes never shift; stashes rebase ----------
{
  let lastPre = null;
  const rec = fresh({ onTake: (events) => { lastPre = events; } });
  tap(rec, 'b', 4.66);
  lift(rec, 'b', 6.2); // committed take B
  tap(rec, 'a', 8.66); // take A still open — finger held
  const moved = rec.nudge(1, { scope: 'layer', instrument: 'pad' });
  assert.equal(moved, 1, 'only the closed take moved');
  assert.ok(eventsOf(rec, 'b#1', 'on').some((e) => e.step === 6), 'B moved +1');
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 9), 'open take A untouched');

  lift(rec, 'a', 10.2); // commit A — its undo target must hold the NUDGED B
  assert.ok(lastPre.some((e) => e.voiceId === 'b#1' && e.type === 'on' && e.step === 6),
    'rebased stash keeps the nudge, not the pre-shift position');
  assert.equal(rec.hasLastTake, true);
}

// ---------- snapEighths: odd attacks forward, clusters stay whole ----------
{
  const rec = fresh();
  tap(rec, 'a', 2.66, { degree: 0 }); // on@3 (odd)
  lift(rec, 'a', 5.4); // up@5
  assert.equal(rec.snapEighths({ scope: 'last' }), 1, 'odd take snaps');
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 4), '3 → 4 forward');
  assert.ok(eventsOf(rec, 'a#1', 'up').some((e) => e.step === 6), 'up keeps the span (5→6)');
  assert.equal(rec.snapEighths({ scope: 'last' }), 0, 'even attack is already snapped — no move');

  // Collision: a@2 stays, b@3 slides to 4 — indexes stay coherent.
  const coll = fresh();
  tap(coll, 'a', 1.8); // on@2 (even)
  lift(coll, 'a', 3.2);
  tap(coll, 'b', 2.8); // on@3 (odd)
  lift(coll, 'b', 4.2);
  coll.snapEighths({ scope: 'layer', instrument: 'pad' });
  assert.ok(eventsOf(coll, 'a#1', 'on').some((e) => e.step === 2), 'even note stays');
  assert.ok(eventsOf(coll, 'b#1', 'on').some((e) => e.step === 4), 'odd note → 4');
  assert.equal(coll.notes().length, 2, 'no index corruption');

  // A slide is one cluster: every segment moves by the BASE attack's delta.
  const slide = fresh();
  tap(slide, 'a', 2.66); // on@3 (odd anchor)
  drag(slide, 'a', 5.0, { degree: 2 }); // ~n5
  drag(slide, 'a', 8.0, { degree: 4 }); // ~n8
  lift(slide, 'a', 10.4);
  const before = slide.exportEvents();
  slide.snapEighths({ scope: 'last' });
  const after = slide.exportEvents();
  assert.equal(after.length, before.length, 'shift keeps the event count');
  before.forEach((old, i) => {
    const live = after[i]; // #events order is preserved by the shift
    assert.equal(live.voiceId, old.voiceId);
    assert.equal(live.type, old.type);
    assert.equal(live.step, (old.step + 1) % 32, `${old.voiceId}:${old.type} moved +1 with the cluster`);
  });

  // An odd-anchored chord snaps as one group.
  const chord = fresh();
  tap(chord, 'c', 2.66, { mode: 'chords', extension: 'triad' });
  lift(chord, 'c', 8.2);
  chord.snapEighths({ scope: 'last' });
  for (const e of chord.exportEvents()) {
    assert.ok(e.voiceId.startsWith('c#1@'), 'chord take');
    const orig = e.type === 'on' ? 3 : 8;
    assert.equal(e.step, (orig + 1) % 32, 'chord member moved +1');
  }

  // frac rides along untouched.
  const frac = fresh();
  at(2.7);
  frac.captureHit('omg'); // on@3 (odd)
  at(2.95);
  frac.captureRelease('omg'); // up@3.25
  frac.snapEighths({ scope: 'last' });
  const up = eventsOf(frac, 'hit:t:0', 'up')[0];
  assert.equal(up.step, 4, 'frac up moved with the hit');
  assert.ok(Math.abs(up.frac - 0.25) < 1e-9, 'frac survived the shift');
}

// ---------- snapToGrid: 1/8 and 1/4 grids, 1/16 is a no-op ----------
{
  const rec = fresh();
  tap(rec, 'a', 2.66); // on@3
  lift(rec, 'a', 5.4);
  tap(rec, 'b', 8.66); // on@9
  lift(rec, 'b', 10.4);
  assert.equal(rec.snapToGrid(4, { scope: 'layer', instrument: 'pad' }), 2, 'both anchors off the 1/4 grid');
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 4), '3 → 4 forward');
  assert.ok(eventsOf(rec, 'b#1', 'on').some((e) => e.step === 12), '9 → 12 forward');
  assert.equal(rec.snapToGrid(4, { scope: 'layer', instrument: 'pad' }), 0, 'already on-grid — no move');
  assert.equal(rec.snapToGrid(1, { scope: 'layer', instrument: 'pad' }), 0, '1/16 is always on-grid');
  assert.equal(rec.snapToGrid(3, { scope: 'layer', instrument: 'pad' }), 0, 'non-grid size rejected');

  // Quarter snap on a 16-step loop: anchors can only land 0/4/8/12.
  const q = fresh();
  tap(q, 'a', 13.66); // on@14
  lift(q, 'a', 15.2);
  q.setLoopSteps(16);
  q.snapToGrid(4, { scope: 'layer', instrument: 'pad' });
  assert.ok(eventsOf(q, 'a#1', 'on').some((e) => e.step === 0), '14 wraps forward to 0');
}

// ---------- setSnapSteps: live onset quantize, releases untouched ----------
{
  const rec = fresh();
  assert.equal(rec.getSnapSteps(), 1, 'default grid is 1/16');
  rec.setSnapSteps(2);
  assert.equal(rec.getSnapSteps(), 2);
  tap(rec, 'a', 4.66); // 4.66/2 + .35 = 2.68 → floor 2 → on@4 (coarse window)
  lift(rec, 'a', 5.2); // releases stay 1/16-precise: round(5.2) = 5
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 4), '1/8 snap: 4.66 lands on 4');
  assert.equal(noteAt(rec, 4)?.endStep, 5, 'up is NOT snapped — 1/16 release');
  tap(rec, 'b', 5.7); // 5.7/2 + .35 = 3.2 → floor 3 → on@6 (anticipation inside the coarse step)
  lift(rec, 'b', 6.4);
  assert.ok(eventsOf(rec, 'b#1', 'on').some((e) => e.step === 6), 'late press anticipates the next 1/8');

  rec.setSnapSteps(4);
  tap(rec, 'c', 4.66); // 4.66/4 + .35 = 1.5 → floor 1 → on@4
  lift(rec, 'c', 5.4);
  assert.ok(eventsOf(rec, 'c#1', 'on').some((e) => e.step === 4), '1/4 snap: 4.66 lands on 4');
  tap(rec, 'd', 6.9); // 6.9/4 + .35 = 2.07 → floor 2 → on@8 — early press rides forward
  lift(rec, 'd', 8.4);
  assert.ok(eventsOf(rec, 'd#1', 'on').some((e) => e.step === 8), '1/4 anticipation pulls to 8');

  rec.setSnapSteps(99); // invalid → back to 1/16
  assert.equal(rec.getSnapSteps(), 1, 'invalid grid resets to 1/16');

  // Staccato guard: with a coarse grid the attack can sit ~2 steps ahead of
  // the press — a release before it must pin 'up' after 'on', not wrap.
  const stac = fresh();
  stac.setSnapSteps(4);
  tap(stac, 'a', 3.0); // 3/4 + .35 = 1.1 → floor 1 → on@4 — attack 1 step ahead
  lift(stac, 'a', 3.3); // release BEFORE the quantized attack position
  const on = eventsOf(stac, 'a#1', 'on')[0];
  const up = eventsOf(stac, 'a#1', 'up')[0];
  assert.equal(on.step, 4, 'coarse anticipation landed on 4');
  assert.equal(up.step, 5, 'pre-attack release pinned to a 1-step note — no drone wrap');

  // A real hold past the attack keeps the raw rounded release step.
  const held = fresh();
  held.setSnapSteps(4);
  tap(held, 'a', 3.0); // on@4
  lift(held, 'a', 9.4); // long hold → round(9.4) = 9
  assert.equal(eventsOf(held, 'a#1', 'up')[0].step, 9, 'held span keeps raw release');
}

// ---------- openTakes() + notes() contract ----------
{
  const rec = fresh();
  tap(rec, 'a', 4.66); // on@5 — take still open
  assert.equal(rec.notes().length, 0, 'open take is not a committed note');
  const open = rec.openTakes();
  assert.equal(open.length, 1, 'one open take');
  assert.equal(open[0].step, 5);
  assert.equal(open[0].kind, 'note');
  assert.ok(Number.isFinite(open[0].attackAbs) && open[0].attackAbs > 4, 'absolute attackAbs');
  assert.ok(open[0].attackAbs % 1 === 0, 'quantized attackAbs');

  at(60.0); // posNow past the loop boundary — used to blow up endStep
  assert.equal(rec.notes().length, 0, 'cycle ≥2 hold still yields no committed row');

  // Slide: base segment closes at the move, ~n28 opens — base IS committed.
  drag(rec, 'a', 60.5, { degree: 2 }); // floor(60.5+.35)=60 → step 28
  const open2 = rec.openTakes();
  assert.equal(open2.length, 1, 'slide still one live take');
  assert.equal(rec.notes().length, 1, 'closed base segment is committed');
  assert.equal(rec.notes()[0].step, 5);
  assert.equal(rec.notes()[0].endStep, 28);
  lift(rec, 'a', 62.4);
  assert.equal(rec.openTakes().length, 0, 'up ends the open take');
  assert.ok(rec.notes().length >= 2, 'all segments committed after up');

  // Chord take aggregates to ONE overlay row.
  const chord = fresh();
  tap(chord, 'c', 4.66, { mode: 'chords', extension: 'triad' });
  const chordOpen = chord.openTakes();
  assert.equal(chordOpen.length, 1, 'chord take → one aggregated overlay row');
  assert.equal(chordOpen[0].kind, 'chord');
  lift(chord, 'c', 8.2);
  assert.equal(chord.openTakes().length, 0);

  // Gate hit shows as a live take.
  const gate = fresh();
  at(4.7);
  gate.captureHit('omg');
  const hitOpen = gate.openTakes();
  assert.equal(hitOpen.length, 1, 'held gate pad is a live take');
  assert.equal(hitOpen[0].kind, 'hit');
  assert.equal(hitOpen[0].step, 5, 'anticipated hit lands on 5');
  gate.captureRelease('omg');
  assert.equal(gate.openTakes().length, 0);
}

// ---------- unified close: dead zone, anticipation, saturation ----------
{
  // Dead zone: release in (takeAbs+0.15, takeAbs+0.5) → strictly-positive up.
  const rec = fresh();
  tap(rec, 'a', 4.1); // floor(4.1+.35)=4 → attackAbs=4, takeAbs=4
  lift(rec, 'a', 4.4); // pos 4.4 ∈ (4.15, 4.5) — the old dead zone
  const up = eventsOf(rec, 'a#1', 'up')[0];
  assert.equal(up.step, 5, 'dead-zone release lands attack+1, never zero-gap');

  // Anticipated attack + release before it → still strictly positive.
  const stac = fresh();
  stac.setSnapSteps(4);
  tap(stac, 'a', 3.0); // attackAbs=4
  lift(stac, 'a', 3.3); // before the quantized attack
  assert.equal(eventsOf(stac, 'a#1', 'up')[0].step, 5, 'pre-attack release pins attack+1');

  // Upper clamp: hold ≥ loopSteps saturates at loopSteps-1 after attack —
  // upStep can NEVER equal attackStep (the old wrap-drone collision).
  const longHold = fresh();
  tap(longHold, 'a', 4.1); // attackAbs=4
  lift(longHold, 'a', 40.0); // held 36 steps ≥ 32
  const longUp = eventsOf(longHold, 'a#1', 'up')[0];
  const longOn = eventsOf(longHold, 'a#1', 'on')[0];
  assert.notEqual(longUp.step, longOn.step, 'saturated hold keeps upStep ≠ attackStep');
  assert.equal(longUp.step, (4 + 31) % 32, 'clamps to attack+loopSteps-1');

  // Boundary release after the wrap: takeAbs=30, release at 62.4 → round=62%32=30
  // would collide with attackStep 30 → clamped to 31.
  const seam = fresh();
  tap(seam, 'a', 30.2); // floor(30.55)=30 → attackAbs=30
  lift(seam, 'a', 62.4); // pos 62.4 → round 62 ≡ 30 mod 32 — collides with attack
  const seamUp = eventsOf(seam, 'a#1', 'up')[0];
  assert.notEqual(seamUp.step, 30, 'wrap-length hold never collides with attack');

  // stop() closes open takes strictly-positive too.
  const st = fresh();
  tap(st, 'a', 4.1);
  st.stop();
  const stUp = eventsOf(st, 'a#1', 'up')[0];
  assert.notEqual(stUp.step, 4, 'stop() close is strictly positive');
}

// ---------- notesVersion ----------
{
  const rec = fresh();
  const v0 = rec.notesVersion;
  tap(rec, 'a', 4.66);
  assert.ok(rec.notesVersion > v0, 'capture bumps notesVersion');
  const v1 = rec.notesVersion;
  rec.notes(); // cache fill must not bump
  assert.equal(rec.notesVersion, v1, 'cached read is stable');
}

// ---------- #dropped stash stays verbatim ----------
{
  const rec = fresh();
  tap(rec, 'a', 20.66); // on@21
  lift(rec, 'a', 22.4);
  rec.setLoopSteps(16); // note falls off the grid into the stash
  assert.equal(rec.notes().length, 0, 'shrunk loop is empty');
  tap(rec, 'b', 1.6);
  lift(rec, 'b', 2.4);
  rec.nudge(1, { scope: 'layer', instrument: 'pad' });
  rec.setLoopSteps(32); // regrow restores the stash at ORIGINAL steps
  assert.ok(rec.notes().some((n) => n.step === 21), 'stashed note returns unshifted');
  assert.ok(rec.notes().some((n) => n.step === 2), 'nudged note keeps its shift');
}

// ---------- #capturePos corridor: clientStep accepted only inside ±1.5 ----------
{
  const rec = fresh();

  // Inside the corridor the guest's own clock wins: fallback would stamp
  // pos 3.5→step 3, but clientStep 4.7 (Δ 1.2 < 1.5) is trusted → step 5.
  tap(rec, 'a', 3.5, { clientStep: 4.7 });
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 5), 'corridor clientStep is trusted');
  lift(rec, 'a', 4.9, { clientStep: 5.1 });

  // Just outside the corridor the fallback wins — same draw lands on 3.
  tap(rec, 'b', 3.5, { clientStep: 5.2 }); // |5.2 − 3.5| = 1.7 > 1.5
  assert.ok(eventsOf(rec, 'b#1', 'on').some((e) => e.step === 3), 'out-of-corridor falls back');
  lift(rec, 'b', 4.9);

  // A stale clock from before a transport restart sits a whole loop off —
  // the corridor rejects it outright.
  tap(rec, 'c', 3.5, { clientStep: 35.5 });
  assert.ok(eventsOf(rec, 'c#1', 'on').some((e) => e.step === 3), '+32 stale clientStep rejected');
  lift(rec, 'c', 4.9);

  // Negative and non-finite clientStep degrade to the fallback cleanly.
  tap(rec, 'd', 3.5, { clientStep: -4 });
  assert.ok(eventsOf(rec, 'd#1', 'on').some((e) => e.step === 3), 'negative clientStep falls back');
  lift(rec, 'd', 4.9);
  tap(rec, 'e', 3.5, { clientStep: NaN });
  assert.ok(eventsOf(rec, 'e#1', 'on').some((e) => e.step === 3), 'NaN clientStep falls back');
  lift(rec, 'e', 4.9);
  tap(rec, 'f', 3.5, { clientStep: undefined });
  assert.ok(eventsOf(rec, 'f#1', 'on').some((e) => e.step === 3), 'absent clientStep = old path');
  lift(rec, 'f', 4.9);

  // A small accepted clientStep below 0 still clamps at 0 — never wraps.
  tap(rec, 'g', 0.4, { clientStep: -0.4 });
  assert.ok(eventsOf(rec, 'g#1', 'on').some((e) => e.step === 0), 'clientStep<0 clamps to step 0');
  lift(rec, 'g', 1.2);
}

// ---------- corridor on the sampler paths (captureHit / captureRelease) ----------
{
  const rec = fresh();

  // One-shot hit: fallback stamps pos 3.5→4 (4.5+.35 floor) — clientStep
  // 4.9 inside the corridor lands on 5.
  at(3.5);
  rec.captureHit('brah', 0, 4.9);
  assert.ok(eventsOf(rec, 'hit:t:0', 'on').some((e) => e.step === 5), 'hit honors corridor clientStep');

  // Gate hit + release both honor it: attack at clientStep, span from it.
  at(6.0);
  rec.captureHit('omg', 0, 6.8); // corridor |6.8−6.0|=0.8 → onPos 6.8 → on@7
  at(7.4);
  rec.captureRelease('omg', 0, 7.5); // |7.5−7.4|=0.1 → held 7.5−6.8=0.7 → up@7+.7
  const gateUp = eventsOf(rec, 'hit:t:1', 'up')[0];
  assert.equal(gateUp.step, 7, 'gate release keeps the clientStep step');
  assert.ok(Math.abs(gateUp.frac - 0.7) < 1e-9, 'gate span measures off the accepted clientStep');

  // Out-of-corridor release falls back to the wire estimate — the take
  // still closes, never left open.
  at(10.0);
  rec.captureHit('scratch105', 0, 10.3);
  at(11.0);
  rec.captureRelease('scratch105', 0, 40.0); // rejected → pos 11.0 → held 0.7
  const fbUp = eventsOf(rec, 'hit:t:2', 'up')[0];
  assert.equal(fbUp.step, 10, 'rejected clientStep release still closes the take');
  assert.ok(Math.abs(fbUp.frac - 0.7) < 1e-9, 'fallback span stays honest');
}

// ---------- lagMs: input+wire lag back-dates the stamp ----------
{
  const rec = fresh();
  // 125 ms = one 16th at 120 bpm — a tap measured at 4.9 really landed at 3.9.
  tap(rec, 'a', 4.9, { lagMs: 125 }); // 4.9−1 → 3.9 → 3.9+0.35=4.25 → on@4
  assert.ok(eventsOf(rec, 'a#1', 'on').some((e) => e.step === 4), 'lagMs back-dates the onset a step');
  lift(rec, 'a', 6.0, { lagMs: 125 }); // pos 5.0 → up@5
  assert.equal(noteAt(rec, 4)?.endStep, 5, 'lagMs back-dates the release too');

  // Same tap without lag lands a step later — the lag is what moved it.
  tap(rec, 'b', 4.9);
  assert.ok(eventsOf(rec, 'b#1', 'on').some((e) => e.step === 5), 'no lag → raw position');

  // Non-finite / negative lag is ignored, not applied.
  tap(rec, 'c', 4.9, { lagMs: -40 });
  assert.ok(eventsOf(rec, 'c#1', 'on').some((e) => e.step === 5), 'negative lag ignored');
  tap(rec, 'd', 4.9, { lagMs: 'junk' });
  assert.ok(eventsOf(rec, 'd#1', 'on').some((e) => e.step === 5), 'non-numeric lag ignored');

  // The 600 ms cap keeps a pathological estimate from erasing the take.
  tap(rec, 'e', 10.0, { lagMs: 9000 }); // clamped 600 ms = 4.8 steps → 5.2 → on@5
  assert.ok(eventsOf(rec, 'e#1', 'on').some((e) => e.step === 5), 'lag clamps at 600 ms');

  // A lag bigger than the position clamps to 0, never negative.
  tap(rec, 'f', 1.0, { lagMs: 500 }); // 1.0−4 → clamp 0 → +0.35 → on@0
  assert.ok(eventsOf(rec, 'f#1', 'on').some((e) => e.step === 0), 'over-lag clamps to 0');

  // lagMs + clientStep compose: the corridor still arbitrates.
  tap(rec, 'g', 10.0, { lagMs: 250, clientStep: 8.9 }); // fallback 8.0, |8.9−8.0|=0.9 → pos 8.9 → on@9
  assert.ok(eventsOf(rec, 'g#1', 'on').some((e) => e.step === 9), 'clientStep wins inside corridor with lag');
  tap(rec, 'h', 10.0, { lagMs: 250, clientStep: 20 }); // |20−8|>1.5 → pos 8.0 → on@8
  assert.ok(eventsOf(rec, 'h#1', 'on').some((e) => e.step === 8), 'stale clientStep rejected under lag');

  // Hit path: captureHit(sample, lagMs) back-dates the same way.
  at(4.9);
  rec.captureHit('brah', 125); // raw 4.9 → 3.9 → on@4
  assert.ok(eventsOf(rec, 'hit:t:0', 'on').some((e) => e.step === 4), 'hit lag back-dates the onset');
  at(6.0);
  rec.captureHit('omg', 125);
  assert.ok(eventsOf(rec, 'hit:t:1', 'on').some((e) => e.step === 5), 'second hit lags the same');
}

console.log('recorder-quantize-check: all assertions passed');
