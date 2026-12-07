/**
 * Locked-roll probe — offline-renders the PRODUCTION createMasterFx through
 * OfflineAudioContext (Tone.setContext swap on a same-origin page) and gates
 * on the dual-bank invariants:
 *
 *   - Roll period == slice exactly (±1 sample) for every division at
 *     120 & 200 BPM, 48 kHz and 24 kHz (quantum-compensated tap).
 *   - Click ratios: engage ≤ 1.5, loop seam ≤ 1.5, division switch ≤ 2.0,
 *     release (12 ms) ≤ 1.5.
 *   - Rapid-switch storm + 10 s hold: bounded peak, zero NaN/Inf.
 *   - Cold-buffer engage (200 ms fill into a 500 ms slice): solid roll.
 *   - Master dynamics: compressor + soft-clip group delay ≤ 7 ms (was 12 ms
 *     with the lookahead limiter), RMS parity ±0.2 dB, peak hard-cap < 1.0.
 *
 * Usage: node scripts/locked-roll-probe.mjs [base-url]
 * Output: %TEMP%/locked-roll-probe.json
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), 'locked-roll-probe.json');

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
];

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'shell', protocolTimeout: 300000, args: ARGS });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
// Same origin as the app so /src/audio/*.js module imports resolve — guest
// role never injects Tone; the probe adds it itself below.
await page.goto(`${BASE}/?role=join`, { waitUntil: 'domcontentloaded' });
await page.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js' });
await page.waitForFunction(() => Boolean(globalThis.Tone), { timeout: 30000 });

const report = { base: BASE, chrome: await browser.version(), runs: [] };

/**
 * Runs one offline scenario in the page. `script` is a list of
 * [timeSec, action] pairs executed inside suspend() callbacks so every
 * masterFx call lands at an exact render time. Returns channel 0 samples.
 */
async function render({ sr, dur, bpm, division, script, coldSource = false, sourceRate = null }) {
  return page.evaluate(async ({ sr, dur, bpm, division, script, coldSource }) => {
    const { createMasterFx } = await import('/src/audio/effects.js');
    const Tone = globalThis.Tone;
    const off = new OfflineAudioContext(2, Math.ceil(sr * dur), sr);
    const prevCtx = Tone.getContext();
    Tone.setContext(new Tone.Context(off));
    try {
      const fx = createMasterFx(Tone, bpm, null);
      // Program content: a 16th-note decaying-sine pulse train + a faint
      // square bed — periodic enough to autocorrelate, rich enough that a
      // one-sample click stands out of the slew baseline.
      const bar = (60 / bpm) * 4;
      const srcLen = Math.ceil(bar * sr);
      const srcBuf = off.createBuffer(1, srcLen, sr);
      const ch = srcBuf.getChannelData(0);
      for (let i = 0; i < srcLen; i += 1) {
        const t = i / sr;
        const step = (t / (bar / 16)) % 1;
        const env = Math.exp(-step * 18);
        ch[i] = Math.sin(2 * Math.PI * 110 * t) * env * 0.5
          + Math.sin(2 * Math.PI * 220 * t) * env * 0.2
          + (Math.sign(Math.sin(2 * Math.PI * 440 * t)) * 0.06);
      }
      const src = off.createBufferSource();
      src.buffer = srcBuf;
      src.loop = true;
      // fx.input is a Tone.Gain — its .input is the native GainNode.
      src.connect(fx.input.input ?? fx.input);
      fx.output.connect(off.destination);
      const actions = {
        engage: () => { fx.setHold(true); },
        release: () => { fx.setHold(false); },
      };
      for (const name of ['4n', '8n', '16n', '32n']) actions[`div:${name}`] = () => { fx.setDivision(name); };
      actions.bpm = (arg) => { fx.setBpm(arg); };
      // Headless Chrome never auto-resumes a suspended offline render —
      // every suspend callback must call resume() itself.
      for (const [t, name, arg] of script) {
        off.suspend(t).then(() => {
          (actions[name] ?? (() => {}))(arg);
          off.resume();
        });
      }
      fx.setDivision(division);
      src.start(0);
      const rendered = await off.startRendering();
      fx.dispose();
      return { ch: Array.from(rendered.getChannelData(0)), sr: rendered.sampleRate };
    } finally {
      Tone.setContext(prevCtx);
    }
  }, { sr, dur, bpm, division, script, coldSource });
}

/* ---------- analysis helpers (node side) ---------- */
const sub = (x, a, b) => x.slice(Math.max(0, a), Math.min(x.length, b));

function slewRatio(x, sr, center, halfWin, baseA, baseB) {
  /** Peak |Δ| inside the event window over the PEAK |Δ| of the live-content
   * reference — a true click is a slew spike above anything the program
   * material itself produces, not a percentile stat (the bed's flat tails
   * make p95 meaningless). */
  let ref = 1e-9;
  for (let i = Math.max(1, baseA); i < baseB; i += 1) ref = Math.max(ref, Math.abs(x[i] - x[i - 1]));
  const a = Math.max(1, Math.round(center * sr - halfWin * sr));
  const b = Math.min(x.length, Math.round(center * sr + halfWin * sr));
  let pk = 0;
  for (let i = a; i < b; i += 1) pk = Math.max(pk, Math.abs(x[i] - x[i - 1]));
  return +(pk / ref).toFixed(2);
}

function periodDriftSamples(x, sr, a, b, expectSec) {
  /** Autocorrelation argmax within ±5% of the expected period over ~2.5
   * periods — the locked roll is exact, so a narrow window is enough and
   * keeps the search O(n·small). */
  const exp = expectSec * sr;
  const seg = sub(x, a, Math.min(b, a + Math.round(exp * 2.6)));
  const lo = Math.round(exp * 0.95), hi = Math.min(Math.round(exp * 1.05), seg.length - 2);
  let mean = 0;
  for (const v of seg) mean += v;
  mean /= seg.length || 1;
  let best = { k: -1, r: -Infinity };
  for (let k = lo; k <= hi; k += 1) {
    let r = 0;
    for (let i = 0; i + k < seg.length; i += 1) r += (seg[i] - mean) * (seg[i + k] - mean);
    if (r > best.r) best = { k, r };
  }
  return { periodSamples: best.k, expected: exp, drift: best.k < 0 ? null : Math.abs(best.k - exp) };
}

const rms = (x, a, b) => {
  let s = 0;
  for (let i = Math.max(0, a); i < Math.min(x.length, b); i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};

function longestSilence(x, a, b, thresh) {
  let longest = 0, run = 0;
  for (let i = Math.max(0, a); i < Math.min(x.length, b); i += 1) {
    if (Math.abs(x[i]) < thresh) { run += 1; longest = Math.max(longest, run); }
    else run = 0;
  }
  return longest;
}

const hasNaN = (x) => x.some((v) => !Number.isFinite(v));
const peak = (x, a = 0, b = x.length) => {
  let p = 0;
  for (let i = a; i < Math.min(x.length, b); i += 1) p = Math.max(p, Math.abs(x[i]));
  return p;
};

const checks = [];
const check = (name, value, pass) => {
  const ok = typeof pass === 'function' ? pass(value) : Boolean(pass);
  checks.push({ name, value, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} = ${typeof value === 'object' ? JSON.stringify(value) : value}`);
};

const SLICES = { '4n': 1, '8n': 0.5, '16n': 0.25, '32n': 0.125 };
const sliceSec = (bpm, div) => (60 / bpm) * SLICES[div];

/* ---------- 1. Period drift matrix ---------- */
for (const sr of [48000, 24000]) {
  for (const bpm of [120, 200]) {
    for (const division of ['4n', '8n', '16n', '32n']) {
      const slice = sliceSec(bpm, division);
      const tEngage = 0.6, tRelease = Math.min(0.6 + slice * 8 + 0.1, 2.4);
      const { ch, sr: outSr } = await render({
        sr, dur: tRelease + 0.4, bpm, division,
        script: [[tEngage, 'engage'], [tRelease, 'release']],
      });
      const a = Math.round((tEngage + 0.03) * outSr);
      const b = Math.round((tRelease - 0.03) * outSr);
      const p = periodDriftSamples(ch, outSr, a, b, slice);
      check(`period ${division}@${bpm}bpm ${outSr / 1000}k (drift ≤1)`, p, p.drift != null && p.drift <= 1 && !hasNaN(ch));
    }
  }
}

/* ---------- 2. Click ratios ---------- */
{
  const bpm = 120, sr = 48000, slice = sliceSec(bpm, '16n');
  const tE = 0.6, tSwitch = 1.4, tR = 2.2;
  const { ch } = await render({
    sr, dur: 3, bpm, division: '16n',
    script: [[tE, 'engage'], [tSwitch, 'div:8n'], [tR, 'release']],
  });
  // Baseline: the loudest slew the LIVE content produces before the hold.
  const refA = Math.round(0.1 * sr), refB = Math.round((tE - 0.02) * sr);
  check('engage ratio ≤1.5', slewRatio(ch, sr, tE + 0.0025, 0.012, refA, refB), (v) => v <= 1.5);
  // Loop seam: first wrap boundary after engage ≈ engage + slice.
  check('seam ratio ≤1.5', slewRatio(ch, sr, tE + slice, 0.01, refA, refB), (v) => v <= 1.5);
  check('division-switch ratio ≤2.0', slewRatio(ch, sr, tSwitch + 0.008, 0.014, refA, refB), (v) => v <= 2.0);
  check('release ratio ≤1.5', slewRatio(ch, sr, tR + 0.006, 0.016, refA, refB), (v) => v <= 1.5);
}

/* ---------- 3. Storm + sustained hold ---------- */
{
  const { ch } = await render({
    sr: 48000, dur: 3.2, bpm: 120, division: '4n',
    script: [
      [0.3, 'engage'],
      [0.5, 'div:16n'], [0.54, 'div:32n'], [0.58, 'div:16n'], [0.62, 'div:8n'], [0.66, 'div:32n'],
      [1.6, 'release'],
    ],
  });
  const p = peak(ch, Math.round(0.3 * 48000));
  check('storm peak bounded (<1.2) + no NaN', +p.toFixed(3), p < 1.2 && !hasNaN(ch));

  const { ch: chHold } = await render({
    sr: 48000, dur: 11.5, bpm: 120, division: '16n',
    script: [[0.4, 'engage'], [10.4, 'release']],
  });
  const tail = peak(chHold, Math.round(9 * 48000), Math.round(10 * 48000));
  check('10 s hold stable (peak <1.2, no NaN)', +tail.toFixed(3), tail < 1.2 && tail > 0.001 && !hasNaN(chHold));
}

/* ---------- 4. Cold-buffer fill guard ---------- */
{
  // Engage 200 ms after the source starts against a 4n slice (500 ms).
  const bpm = 120, sr = 48000, slice = sliceSec(bpm, '4n');
  const { ch } = await render({
    sr, dur: 3, bpm, division: '4n',
    script: [[0.2, 'engage'], [1.6, 'release']],
    coldSource: true,
  });
  const rollA = Math.round(0.22 * sr), rollB = Math.round(1.55 * sr);
  const liveRms = rms(ch, Math.round(0.05 * sr), Math.round(0.18 * sr));
  const rollRms = rms(ch, rollA, rollB);
  const silence = longestSilence(ch, rollA, rollB, 0.02);
  check('cold fill: roll RMS solid', +(rollRms / Math.max(liveRms, 1e-9)).toFixed(2), (v) => v > 0.3);
  check('cold fill: no gapped silence (<slice/2)', +(silence / sr).toFixed(3), silence < (slice / 2) * sr);
}

/* ---------- 5. Master dynamics: group delay + parity ---------- */
{
  const dyn = await page.evaluate(async () => {
    const { softClipCurve } = await import('/src/audio/engine.js');
    const Tone = globalThis.Tone;
    const runChain = async (shaper, sr = 48000, dur = 0.2, hot = false) => {
      const off = new OfflineAudioContext(2, Math.ceil(sr * dur), sr);
      const prev = Tone.getContext();
      Tone.setContext(new Tone.Context(off));
      try {
        const comp = new Tone.Compressor({ threshold: -16, ratio: 2.2, attack: 0.012, release: 0.22, knee: 8 });
        const tail = shaper === 'clip'
          ? new Tone.WaveShaper(softClipCurve, 2048)
          : new Tone.Limiter(-2);
        if (shaper === 'clip') tail.oversample = 'none';
        comp.connect(tail.input ?? tail);
        tail.connect(off.destination);
        const src = off.createBufferSource();
        const buf = off.createBuffer(1, Math.ceil(sr * dur), sr);
        const ch = buf.getChannelData(0);
        if (hot) {
          for (let i = 0; i < ch.length; i += 1) ch[i] = Math.sin(2 * Math.PI * 220 * (i / sr)) * 2.5;
        } else {
          ch[0] = 1; // impulse
        }
        src.buffer = buf;
        src.connect(comp.input ?? comp);
        src.start(0);
        const out = await off.startRendering();
        comp.dispose(); tail.dispose();
        return Array.from(out.getChannelData(0));
      } finally {
        Tone.setContext(prev);
      }
    };
    const rmsOf = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
    const delayOf = (x, sr) => {
      let best = 0, bv = 0;
      for (let i = 0; i < x.length; i += 1) if (Math.abs(x[i]) > bv) { bv = Math.abs(x[i]); best = i; }
      return (best / sr) * 1000;
    };
    const sr = 48000;
    const clipImp = await runChain('clip', sr, 0.2);
    const limImp = await runChain('limiter', sr, 0.2);
    // Program-level parity: 0.7 sine through both chains.
    const sine = async (shaper) => {
      const off = new OfflineAudioContext(2, Math.ceil(sr), sr);
      const prev = Tone.getContext();
      Tone.setContext(new Tone.Context(off));
      try {
        const comp = new Tone.Compressor({ threshold: -16, ratio: 2.2, attack: 0.012, release: 0.22, knee: 8 });
        const tail = shaper === 'clip' ? new Tone.WaveShaper(softClipCurve, 2048) : new Tone.Limiter(-2);
        if (shaper === 'clip') tail.oversample = 'none';
        comp.connect(tail.input ?? tail);
        tail.connect(off.destination);
        const src = off.createBufferSource();
        const buf = off.createBuffer(1, sr, sr);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < ch.length; i += 1) ch[i] = Math.sin(2 * Math.PI * 220 * (i / sr)) * 0.7;
        src.buffer = buf;
        src.connect(comp.input ?? comp);
        src.start(0);
        const out = await off.startRendering();
        comp.dispose(); tail.dispose();
        return Array.from(out.getChannelData(0)).slice(Math.floor(sr / 2));
      } finally {
        Tone.setContext(prev);
      }
    };
    const clipSine = await sine('clip');
    const limSine = await sine('limiter');
    const hotClip = await runChain('clip', sr, 0.3, true);
    return {
      clipDelayMs: +delayOf(clipImp, sr).toFixed(2),
      limDelayMs: +delayOf(limImp, sr).toFixed(2),
      clipRms: +rmsOf(clipSine).toFixed(4),
      limRms: +rmsOf(limSine).toFixed(4),
      rmsDeltaDb: +(20 * Math.log10(rmsOf(clipSine) / Math.max(rmsOf(limSine), 1e-9))).toFixed(3),
      hotPeak: +Math.max(...hotClip.map(Math.abs)).toFixed(3),
    };
  });
  report.dynamics = dyn;
  check('dynamics group delay ≤7 ms (was ~12)', dyn.clipDelayMs, dyn.clipDelayMs <= 7);
  check('dynamics RMS parity ±0.2 dB', dyn.rmsDeltaDb, Math.abs(dyn.rmsDeltaDb) <= 0.2);
  check('dynamics hard cap <1.0 on 2.5× input', dyn.hotPeak, dyn.hotPeak > 0.5 && dyn.hotPeak < 1.0);
}

await browser.close();
report.checks = checks;
report.pass = checks.every((c) => c.ok);
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log('saved →', OUT);
console.log(`${checks.filter((c) => c.ok).length}/${checks.length} PASS`);
if (!report.pass) process.exitCode = 1;
