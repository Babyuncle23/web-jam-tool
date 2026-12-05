/**
 * Undo-immutability check (pure Node — same stub style as verify-dup-grow):
 * exportEvents() must hand out the recorder's own event objects (structural
 * sharing, not per-call copies), and every edit path must REPLACE them
 * instead of mutating in place — a snapshot taken before an edit must still
 * describe the pre-edit loop afterwards, or undo states would leak.
 *   node scripts/verify-immutable-events.mjs
 */
import { PerformanceRecorder } from '../src/audio/synth.js';

const fails = [];
const ok = (cond, name) => {
  console.log(cond ? `ok   ${name}` : `FAIL ${name}`);
  if (!cond) fails.push(name);
};

const transport = {
  bpm: { value: 120 },
  PPQ: 192,
  ticks: 0,
  clear() {},
  scheduleRepeat: () => 1,
  getTicksAtTime() {
    return transport.ticks;
  },
};
const tone = { now: () => 0, getTransport: () => transport };
const synth = { describe: () => null, attack() {}, release() {}, releaseMatching() {}, choke() {} };
const makeRec = (loopSteps) => new PerformanceRecorder({ tone }, synth, { playerId: 'host', loopSteps });

const frozen = (events) => JSON.stringify(events);
// Frozen snapshots turn any hidden in-place mutation into a loud throw
// (modules are strict) instead of a quietly stale undo state.
const freeze = (events) => events.forEach((event) => Object.freeze(event));

/* ── exportEvents shares the live objects between calls ─────────────── */
{
  const rec = makeRec(32);
  rec.addNote({ step: 4, duration: 4, x: 0.5, y: 0.5, instrument: 'pad', degree: 0 });
  const a = rec.exportEvents();
  const b = rec.exportEvents();
  ok(a.length === 2 && a[0] === b[0] && a[1] === b[1], 'exportEvents shares event objects (structural sharing)');
}

/* ── moveNote must not mutate a previously exported snapshot ────────── */
{
  const rec = makeRec(32);
  const voiceId = rec.addNote({ step: 4, duration: 4, x: 0.5, y: 0.5, instrument: 'pad', degree: 0 });
  const snap = rec.exportEvents();
  const before = frozen(snap);
  freeze(snap);
  rec.moveNote(voiceId, { step: 9, degree: 2 });
  ok(frozen(snap) === before, 'moveNote leaves the old snapshot untouched');
  const moved = rec.exportEvents().find((e) => e.voiceId === voiceId && e.type === 'on');
  ok(moved && moved !== snap.find((e) => e.voiceId === voiceId && e.type === 'on') && moved.step === 9,
    'moveNote installs a replacement object, not a mutated one');
}

/* ── setLoopSteps wrap + grow paths must not mutate the snapshot ────── */
{
  const rec = makeRec(32);
  rec.addNote({ step: 8, duration: 12, x: 0.5, y: 0.5, instrument: 'pad', degree: 0 }); // up@20 wraps on shrink
  rec.addNote({ step: 24, duration: 16, x: 0.5, y: 0.5, instrument: 'pad', degree: 2 }); // wrapped strip, grows
  const snap = rec.exportEvents();
  const before = frozen(snap);
  freeze(snap);
  rec.setLoopSteps(16);
  rec.setLoopSteps(64);
  rec.setLoopSteps(32);
  ok(frozen(snap) === before, 'setLoopSteps shrink/regrow leaves the old snapshot untouched');
  rec.restoreEvents(snap);
  const rows = rec.notes().map((n) => `${n.step}>${n.endStep}`).sort().join(',');
  ok(rows === '24>8,8>20', `snapshot restores verbatim after edits (${rows})`);
}

/* ── #put dedup (same-key overwrite) must replace, not mutate ────────── */
{
  const rec = makeRec(32);
  rec.start();
  transport.ticks = 0;
  rec.capture({ id: 'f1', type: 'down', x: 0.5, y: 0.5, instrument: 'pad', mode: 'single', direction: 'down', degree: 0 });
  const snap = rec.exportEvents();
  const before = frozen(snap);
  freeze(snap);
  // Same take, same step, different x — the second 'on' lands on the same key.
  rec.capture({ id: 'f1', type: 'move', x: 0.7, y: 0.5, instrument: 'pad', mode: 'single', direction: 'down', degree: 0 });
  ok(frozen(snap) === before, 'same-key re-put leaves the old snapshot untouched');
  const on = rec.exportEvents().find((e) => e.voiceId === 'f1#1' && e.type === 'on');
  ok(on && on.x === 0.7, 'dedup still updates the live event fields');
}

/* ── #moveSegment / #moveEventStep via an @@ voice id ────────────────── */
{
  const rec = makeRec(32);
  rec.start();
  transport.ticks = 0;
  rec.capture({ id: 'f2', type: 'down', x: 0.5, y: 0.5, instrument: 'pad', mode: 'single', direction: 'down', degree: 0 });
  transport.ticks = 4 * 48; // slide to step 4 → a ~n4 segment is born
  rec.capture({ id: 'f2', type: 'move', x: 0.7, y: 0.5, instrument: 'pad', mode: 'single', direction: 'down', degree: 2 });
  const snap = rec.exportEvents();
  const before = frozen(snap);
  freeze(snap);
  const moved = rec.moveNote('f2#1~n4@@4', { step: 6, x: 0.9 });
  ok(moved === true, 'segment move by @@ voice id applies');
  ok(frozen(snap) === before, 'segment move/step retarget leaves the old snapshot untouched');
}

if (fails.length) {
  console.log(`\n${fails.length} FAIL: ${fails.join(', ')}`);
  process.exit(1);
}
console.log('\nIMMUTABLE EVENTS OK');
