/**
 * Pure-Node check for the guest Cue micro-synth: lazy context, 12-voice pool,
 * live/loop steal order, the five profiles' envelopes (no cancelAndHoldAtTime
 * anywhere — Firefox lacks it), scheduled notes, click/silence/dispose.
 *
 * Usage: node scripts/cue-synth-check.mjs
 */
import assert from 'node:assert/strict';
import { createCueSynth } from '../src/audio/cue-synth.js';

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
  exponentialRampToValueAtTime(v, t) {
    this.calls.push(['exp', v, t]);
    this.value = v;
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
    this.detune = new MockParam(0);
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
  createWaveShaper() {
    return new MockGain();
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

/* ---------- pools + steal ---------- */

const s3 = freshSynth();
s3.ensureRunning();
const ctx3 = s3.ctx;
// Per-instrument native pools (pad 6): held notes keep their ids even while
// the pool steals underneath.
for (let i = 0; i < 12; i += 1) {
  assert.ok(s3.attack({ id: `L${i}`, frequencies: [220 + i * 10], instrument: 'pad', source: 'live' }) === 1);
}
assert.equal(s3.activeVoices, 12, 'every held note keeps its lease');
assert.ok(s3.voiceStats.stolen > 0, 'the 6-voice pad pool stole past 6');
assert.equal(s3.attack({ id: 'L12', frequencies: [999], instrument: 'pad', source: 'live' }), 1);
// Live attacks while suspended are dropped silently.
ctx3.state = 'suspended';
assert.equal(s3.attack({ id: 'Lx', frequencies: [440], instrument: 'pad', source: 'live' }), 0);
ctx3.state = 'running';
// Scheduled loop notes + a live attack share the same counters.
const s4 = freshSynth();
s4.ensureRunning();
for (let i = 0; i < 6; i += 1) {
  s4.attack({ id: `loop:${i}`, frequencies: [200 + i * 5], instrument: 'pad', source: 'loop', when: 0, dur: 0.3, gainMul: 0.45 });
}
s4.attack({ id: 'live:0', frequencies: [330], instrument: 'synth', source: 'live' });
s4.attack({ id: 'live:1', frequencies: [340], instrument: 'pad', source: 'live' });
assert.equal(s4.attackCount, 8);
// Scheduled loop notes hand their slots back — the live pad reuses one
// instead of stealing, so stolen stays 0 here (s3 covers the steal path).
assert.equal(s4.voiceStats.stolen, 0);

/* ---------- envelopes: never cancelAndHoldAtTime ---------- */

const s5 = freshSynth();
s5.ensureRunning();
const gainsBefore = s5.ctx.gains.length;
s5.attack({ id: 'a', frequencies: [440], instrument: 'pad', source: 'live' });
// The attack builds fresh env gain(s) after the static bus gains; the pad
// envelope attacks via a linear ramp, releases via setTargetAtTime.
const envGain = s5.ctx.gains.slice(gainsBefore).find((g) => g.gain.calls.some((c) => c[0] === 'lin'));
assert.ok(envGain, 'attack ramps an env gain');
s5.release('a');
assert.ok(envGain.gain.calls.some((c) => c[0] === 'target'), 'release decays via setTargetAtTime');
s5.silence();
for (const param of [...s5.ctx.oscs.map((o) => o.frequency), ...s5.ctx.gains.map((g) => g.gain)]) {
  assert.ok(!param.calls.some((c) => c[0] === 'CANCEL_AND_HOLD_FORBIDDEN'), 'cancelAndHoldAtTime must never run');
}
assert.equal(s5.release('a'), 0, 'second release is a no-op');

/* ---------- profiles + mono stack ---------- */

const s6 = freshSynth();
s6.ensureRunning();
s6.attack({ id: 'o', frequencies: [220], instrument: 'organ', source: 'live' });
assert.ok(s6.ctx.oscs.some((o) => o.waves.length > 0), 'organ must drive a PeriodicWave');
// bass is mono: two stacked notes keep both leases, lead-lift re-sounds under.
s6.attack({ id: 'b1', frequencies: [55], instrument: 'bass', source: 'live' });
s6.attack({ id: 'b2', frequencies: [65], instrument: 'bass', source: 'live' });
assert.equal(s6.activeVoices, 3, 'organ + two stacked bass notes');
s6.release('b2');
assert.equal(s6.activeVoices, 2, 'covered bass note stays held under the lead');
// The merged bass rides the same mono path; preset/cutoff are voice params.
assert.equal(s6.attack({ id: 'e1', frequencies: [49], instrument: 'bass', source: 'live' }), 1);
s6.setPreset('bass', 0.75);
s6.setCutoff('bass', 0.3);
s6.release('e1');
s6.attack({ id: 'k', frequencies: [880], instrument: 'kalimba', source: 'live' });
const kGain = s6.ctx.gains.slice(-8).find((g) => g.gain.calls.some((c) => c[0] === 'target'));
assert.ok(kGain, 'kalimba decays via setTargetAtTime');
assert.ok(s6.attackCount >= 5);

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

console.log('PASS cue-synth-check');
