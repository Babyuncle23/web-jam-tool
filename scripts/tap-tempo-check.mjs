/**
 * Pure checks for the TAP TEMPO state machine (src/ui/tap-tempo.js).
 * Timing is injected through now() — the only real clock is the 350ms
 * trailing commit, which these tests simply sleep past.
 */
import assert from 'node:assert/strict';

import { createTapTempo, clampTempo } from '../src/ui/tap-tempo.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rig() {
  let t = 0;
  const calls = { preview: [], apply: [], commit: [], cancel: 0 };
  const tempo = createTapTempo({
    now: () => t,
    onPreview: (b) => calls.preview.push(b),
    onApply: (b) => calls.apply.push(b),
    onCommit: (b) => calls.commit.push(b),
    onCancel: () => calls.cancel++,
  });
  return {
    calls,
    tempo,
    /** Advance the fake clock by `ms` and register a tap. */
    tap(ms) {
      t += ms;
      return tempo.tap(t);
    },
  };
}

/* ---------- steady tapping estimates ---------- */
{
  const { calls, tap } = rig();
  tap(0); tap(500); tap(500); tap(500);
  // 500ms between taps → 120 BPM; tap 2 previews, taps 3-4 apply.
  assert.deepEqual(calls.preview, [120]);
  assert.deepEqual(calls.apply, [120, 120]);
  await sleep(420); // trailing commit, 350ms after the last tap
  assert.deepEqual(calls.commit, [120]);
  assert.equal(calls.cancel, 0);
}

/* ---------- debounce: <250ms gaps are ignored ---------- */
{
  const { calls, tempo, tap } = rig();
  tap(0);
  tap(500);           // recorded → IOI [500]
  tap(100);           // 100ms after the last tap — bounced, ignored
  assert.equal(tempo.tapCount, 2);
  tap(600);           // t=1200 — IOIs [500, 700] from the RECORDED taps only
  assert.equal(tempo.tapCount, 3);
  assert.equal(calls.apply.at(-1), Math.round(60000 / 600));
}

/* ---------- reset: a >2000ms gap ends the series ---------- */
{
  const { calls, tempo, tap } = rig();
  tap(0);
  tap(500);           // preview shown
  assert.deepEqual(calls.preview, [120]);
  tap(2100);          // gap too long → series reset, this tap starts fresh
  assert.equal(tempo.tapCount, 1);
  assert.equal(calls.cancel, 1, 'the stale preview is reverted');
  tap(500);           // second tap of the NEW series → previews again
  assert.equal(tempo.tapCount, 2);
  assert.deepEqual(calls.preview, [120, 120]);
}

/* ---------- window: only the last 6 inter-onset intervals count ---------- */
{
  const { calls, tap } = rig();
  tap(0);
  tap(1000);          // IOI 1000
  for (let i = 0; i < 6; i++) tap(500); // six 500ms IOIs push the 1000ms out
  // 7 IOIs recorded; the window keeps the last 6 → pure 500s → 120.
  assert.equal(calls.apply.at(-1), 120);
}

/* ---------- trimmed mean: 5+ intervals drop min and max ---------- */
{
  const { calls, tap } = rig();
  tap(0);
  tap(500); tap(500); tap(500); tap(500);
  tap(1200);          // outlier gap — trimmed away with the min
  // IOIs [500,500,500,500,1200] → trim → [500,500,500] → 120 (mean 640 → 94 without it).
  assert.equal(calls.apply.at(-1), 120);
}

/* ---------- clamp: 40 and 200 are the rails ---------- */
{
  const a = rig();
  a.tap(0); a.tap(1600); // 60000/1600 = 37.5 → clamps to 40
  assert.deepEqual(a.calls.preview, [40]);
  const b = rig();
  b.tap(0); b.tap(250); // 60000/250 = 240 → clamps to 200
  assert.deepEqual(b.calls.preview, [200]);
  assert.equal(clampTempo(39), 40);
  assert.equal(clampTempo(201), 200);
  assert.equal(clampTempo(120.6), 121);
}

/* ---------- 2nd tap: preview only, engine untouched ---------- */
{
  const { calls, tap } = rig();
  tap(0); tap(500);
  assert.equal(calls.apply.length, 0);
  assert.equal(calls.commit.length, 0);
  await sleep(400);
  assert.equal(calls.apply.length, 0);
  assert.equal(calls.commit.length, 0, 'a 2-tap series never commits');
}

/* ---------- flush: sheet close commits an applied preview immediately ---------- */
{
  const { calls, tempo, tap } = rig();
  tap(0); tap(500); tap(500);
  tempo.flush();
  assert.deepEqual(calls.commit, [120], 'flush commits without waiting 350ms');
  await sleep(400);
  assert.equal(calls.commit.length, 1, 'no double commit from the timer');
  assert.equal(tempo.applied, false);
}

/* ---------- flush on a preview-only series: revert, no commit ---------- */
{
  const { calls, tempo, tap } = rig();
  tap(0); tap(500);
  tempo.flush();
  assert.equal(calls.cancel, 1);
  assert.equal(calls.commit.length, 0);
}

/* ---------- cancel: drops everything, reverts display ---------- */
{
  const { calls, tempo, tap } = rig();
  tap(0); tap(500);
  tempo.cancel();
  assert.equal(calls.cancel, 1);
  assert.equal(tempo.tapCount, 0);
  // A cancel before any preview also stays silent.
  tempo.cancel();
  assert.equal(calls.cancel, 1);
}

console.log('tap-tempo: all checks passed');
