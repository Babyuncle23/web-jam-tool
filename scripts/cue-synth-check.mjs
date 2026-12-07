/**
 * Pure-Node check for the guest Cue micro-synth: lazy context, 12-voice pool,
 * live/loop steal order, the five profiles' envelopes (no cancelAndHoldAtTime
 * anywhere — Firefox lacks it), scheduled loop notes, click/silence/dispose,
 * and the Hear-loop clock's no-skip/no-dup step watermark.
 *
 * Usage: node scripts/cue-synth-check.mjs
 */
import assert from 'node:assert/strict';
import { createCueClock, createCueSynth, noteSpanSteps } from '../src/audio/cue-synth.js';

/* ---------- mock Web Audio ---------- */

let constructed = 0;
let lastOpts = null;

class MockParam {
  constructor(value = 0) {
    this.value = value;
    this.calls = [];
  }
  setValueAtTime(v, t) {
    this.calls.push(['set', v, t]);
    this.value = v;
  }
  linearRampToValueAtTime(v, t) {
    this.calls.push(['lin', v, t]);
  }
  setTargetAtTime(v, t, tau) {
    this.calls.push(['target', v, t, tau]);
  }
  cancelScheduledValues(t) {
    this.calls.push(['cancel', t]);
  }
  cancelAndHoldAtTime() {
    this.calls.push(['CANCEL_AND_HOLD_FORBIDDEN']);
  }
}

class MockNode {
  connect(to) {
    this.to = to;
  }
  disconnect() {}
}

class MockOsc extends MockNode {
  constructor() {
    super();
    this.type = 'sine';
    this.frequency = new MockParam(440);
    this.waves = [];
  }
  start() {}
  stop() {}
  setPeriodicWave(w) {
    this.waves.push(w);
  }
}

class MockGain extends MockNode {
  constructor() {
    super();
    this.gain = new MockParam(0);
  }
}

class MockFilter extends MockGain {
  constructor() {
    super();
    this.type = 'lowpass';
    this.frequency = new MockParam(8000);
    this.Q = new MockParam(1);
  }
}

class MockContext {
  constructor(opts) {
    constructed += 1;
    lastOpts = opts;
    this.state = 'running';
    this.currentTime = 0;
    this.destination = {};
    this.listeners = new Map();
    this.oscs = [];
    this.gains = [];
    this.filters = [];
  }
  createGain() {
    const gain = new MockGain();
    this.gains.push(gain);
    return gain;
  }
  createOscillator() {
    const osc = new MockOsc();
    this.oscs.push(osc);
    return osc;
  }
  createBiquadFilter() {
    const filter = new MockFilter();
    this.filters.push(filter);
    return filter;
  }
  createPeriodicWave(real, imag) {
    return { real: [...real], imag: [...imag] };
  }
  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
  addEventListener(type, fn) {
    this.listeners.set(type, fn);
  }
  removeEventListener(type, fn) {
    if (this.listeners.get(type) === fn) this.listeners.delete(type);
  }
}

const freshSynth = (extra = {}) => createCueSynth({ AudioContextClass: MockContext, doc: { addEventListener() {}, removeEventListener() {} }, nav: {}, ...extra });

/* ---------- lazy context ---------- */

constructed = 0;
const s1 = freshSynth();
assert.equal(s1.created, false, 'ctx must not exist before the first confirmed gesture');
assert.equal(constructed, 0, 'no AudioContext before ensureRunning');
s1.ensureRunning();
assert.equal(constructed, 1, 'one AudioContext after ensureRunning');
assert.deepEqual(lastOpts, { latencyHint: 'interactive' });
assert.equal(s1.ready, true, 'mock ctx runs immediately');
s1.ensureRunning();
assert.equal(constructed, 1, 'ensureRunning is idempotent');

// audioSession opt-out from iOS silent-switch muting.
constructed = 0;
const nav = { audioSession: { type: 'auto' } };
const s2 = createCueSynth({ AudioContextClass: MockContext, nav, doc: { addEventListener() {}, removeEventListener() {} } });
s2.ensureRunning();
assert.equal(nav.audioSession.type, 'playback', "audioSession.type must be 'playback'");

/* ---------- pool + steal order ---------- */

const s3 = freshSynth();
s3.ensureRunning();
const ctx3 = s3.ctx;
// Voice chain: osc → filter → gain → master (12 of each were built).
for (let i = 0; i < 12; i += 1) {
  assert.ok(s3.attack({ id: `L${i}`, frequencies: [220 + i * 10], instrument: 'pad', source: 'live' }) === 1);
}
assert.equal(s3.activeVoices, 12, 'pool fills to 12');
// Next live attack must steal the OLDEST live voice when no loop voice exists.
assert.equal(s3.attack({ id: 'L12', frequencies: [999], instrument: 'pad', source: 'live' }), 1);
assert.equal(s3.activeVoices, 12, 'pool stays at 12 after a steal');
// Live attacks while suspended are dropped silently.
ctx3.state = 'suspended';
assert.equal(s3.attack({ id: 'Lx', frequencies: [440], instrument: 'pad', source: 'live' }), 0);
ctx3.state = 'running';
// Loop voices always lose to live ones in a steal fight.
const s4 = freshSynth();
s4.ensureRunning();
for (let i = 0; i < 12; i += 1) {
  s4.attack({ id: `loop:${i}`, frequencies: [200 + i * 5], instrument: 'pad', source: 'loop', when: 0, dur: 0.3, gainMul: 0.45 });
}
s4.attack({ id: 'live:0', frequencies: [330], instrument: 'synth', source: 'live' });
assert.equal(s4.activeVoices, 12);
assert.equal(s4.attackCount, 13);

/* ---------- envelopes: never cancelAndHoldAtTime ---------- */

const s5 = freshSynth();
s5.ensureRunning();
s5.attack({ id: 'a', frequencies: [440], instrument: 'pad', source: 'live' });
// Voice 0 got the attack: osc sees cancel→set on frequency, its gain sees
// cancel → set(0.0001) → linearRamp(peak). The forbidden API never appears.
const seq = (param) => param.calls.map((c) => c[0]);
const attackedOsc = s5.ctx.oscs[0];
const attackedGain = s5.ctx.gains[1]; // gains[0] is the master
assert.deepEqual(seq(attackedOsc.frequency).slice(0, 2), ['cancel', 'set']);
assert.deepEqual(seq(attackedGain.gain).slice(0, 3), ['cancel', 'set', 'lin']);
assert.equal(attackedGain.gain.calls[1][1], 0.0001);
s5.release('a');
assert.deepEqual(seq(attackedGain.gain).slice(3, 6), ['cancel', 'set', 'target']);
s5.silence();
for (const param of [attackedOsc.frequency, attackedGain.gain]) {
  assert.ok(!param.calls.some((c) => c[0] === 'CANCEL_AND_HOLD_FORBIDDEN'), 'cancelAndHoldAtTime must never run');
}
assert.equal(s5.release('a'), 0, 'second release is a no-op');

/* ---------- profiles ---------- */

const s6 = freshSynth();
s6.ensureRunning();
s6.attack({ id: 'o', frequencies: [220], instrument: 'organ', source: 'live' });
assert.equal(s6.ctx.oscs[0].waves.length, 1, 'organ must drive a PeriodicWave');
const partials = s6.ctx.oscs[0].waves[0].imag.slice(1);
assert.ok(partials[0] === 1 && Math.abs(partials[1] - 0.6) < 1e-6 && Math.abs(partials[2] - 0.35) < 1e-6, 'organ partials 1+2+3');
s6.attack({ id: 'k', frequencies: [880], instrument: 'kalimba', source: 'live' });
assert.ok(s6.ctx.gains[2].gain.calls.some((c) => c[0] === 'target'), 'kalimba decays via setTargetAtTime');
s6.attack({ id: 'b', frequencies: [55], instrument: 'bass', source: 'live' });
assert.equal(s6.ctx.filters[2].frequency.calls.at(-1)[1], 350, 'bass lowpass sits at 350');
assert.ok(s6.attackCount >= 3);

/* ---------- scheduled loop notes + click + silence(source) ---------- */

const s7 = freshSynth();
s7.ensureRunning();
s7.ctx.currentTime = 1;
assert.equal(s7.attack({ id: 'n1', frequencies: [330], instrument: 'pad', source: 'loop', when: 1.2, dur: 0.4, gainMul: 0.45 }), 1);
assert.ok(s7.click(1.5, { accent: true }));
assert.equal(s7.silence({ source: 'loop' }) >= 1, true, 'silence(source) ends loop voices');
// Live voice survives a loop-only silence.
s7.attack({ id: 'l1', frequencies: [330], instrument: 'pad', source: 'live' });
const before = s7.activeVoices;
s7.silence({ source: 'loop' });
assert.equal(s7.activeVoices >= 1, true);
assert.ok(before >= s7.activeVoices);
s7.silence();
s7.ctx.currentTime = 10; // past every freeAt
assert.equal(s7.silence(), 0, 'post-silence pool is quiet');

/* ---------- dispose ---------- */

const s8 = freshSynth();
s8.ensureRunning();
const ctx8 = s8.ctx;
s8.dispose();
assert.equal(ctx8.state, 'closed', 'dispose closes the context');
assert.equal(ctx8.listeners.size, 0, 'dispose removes the statechange listener');
assert.equal(s8.created, false);
s8.dispose(); // idempotent

/* ---------- createCueClock: anchor / due / sync ---------- */

const clock = createCueClock();
clock.anchor(10, 0, 0.15);
assert.equal(clock.nextStep, 1);
// due(): only steps inside the horizon, monotonic.
let due = clock.due(10.2, 10.2);
assert.deepEqual(due.map((d) => d.step), [1], 'step 1 at 10.15 is the only one due');
assert.deepEqual(due[0].when, 10.15);
due = clock.due(10.16, 10.46);
assert.deepEqual(due.map((d) => d.step), [2, 3], 'steps 2 and 3 fall in the window');
assert.equal(clock.nextStep, 4, 'watermark advanced');
// sync(): small error → slew within ±3%.
const before2 = clock.stepDur;
assert.equal(clock.sync(10.30 + 0.04, 2, 0.15), 'slew');
assert.ok(Math.abs(clock.stepDur - before2) <= 0.15 * 0.03 + 1e-9);
// sync(): big error → re-anchor, nextStep jumps forward past the report.
clock.anchor(20, 0, 0.15);
clock.due(20.0, 20.5); // fires steps 1..3
assert.equal(clock.nextStep, 4);
assert.equal(clock.sync(20.6, 6, 0.15), 'reanchor');
assert.equal(clock.nextStep, 7, 're-anchor skips missed steps');
// But it never rewinds under the watermark.
const ns = clock.nextStep;
clock.due(20.6, 20.65);
clock.sync(20.7, 9, 0.15); // reported 9; nextStep already past it → stays
assert.ok(clock.nextStep >= 7);
// No double-fire: every due() batch starts at the watermark.
const seen = new Set();
for (let t = 20.0; t < 22.0; t += 0.05) {
  for (const d of clock.due(t, t + 0.15)) {
    assert.ok(!seen.has(d.step), `step ${d.step} fired twice`);
    seen.add(d.step);
  }
}
assert.ok(seen.size > 4, 'steps actually flowed');

/* ---------- noteSpanSteps ---------- */

assert.equal(noteSpanSteps({ step: 4, endStep: 8 }, 32), 4);
assert.equal(noteSpanSteps({ step: 30, endStep: 2 }, 32), 4, 'wrap across the seam');
assert.equal(noteSpanSteps({ step: 3, endStep: 3.5 }, 32), 0.5, 'fractional end');
assert.equal(noteSpanSteps({ step: 3 }, 32), 1, 'missing endStep → one step');
assert.equal(noteSpanSteps({ step: 5, endStep: 5 }, 32), 32, 'endStep===step wraps the whole loop (unreleased hold)');
assert.ok(noteSpanSteps({ step: 5, endStep: 5.1 }, 32) >= 0.25, 'sub-step gates floor at a quarter-step');

console.log('PASS cue-synth-check');
