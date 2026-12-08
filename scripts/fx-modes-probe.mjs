/**
 * FX-modes probe — offline-renders the PRODUCTION createMasterFx through
 * OfflineAudioContext and gates on the dual-axis FX spec:
 *
 *   - Warm-bank re-engage: release → re-engage within one slice must roll a
 *     FULL slice period (±1 sample) — the pre-fix bug played a ~50 ms cold
 *     stub (the "трещалка" buzz).
 *   - Rapid re-tap storm: bounded peak, zero NaN.
 *   - Dub delay: '8n' send echoes at the tempo-synced period; releasing the
 *     send lets the feedback tail decay (not cut); 10 s hold stable, no
 *     self-oscillation (feedback < 0.68 cap); peak < 1.2, no NaN.
 *   - Grit: crush+wah sweep audibly shapes the bus; mode switch back to roll
 *     clears momentaries and re-arms stutter.
 *   - Lite (liteFx): dub/wah nodes absent — setDub/setWahSweep are no-ops.
 *
 * Usage: node scripts/fx-modes-probe.mjs [base-url]
 * Output: %TEMP%/fx-modes-probe.json
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), 'fx-modes-probe.json');

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  protocolTimeout: 300000,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(`${BASE}/?role=join`, { waitUntil: 'domcontentloaded' });
await page.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js' });
await page.waitForFunction(() => Boolean(globalThis.Tone), { timeout: 30000 });

const report = { base: BASE, chrome: await browser.version(), runs: [] };

/** Same render harness as locked-roll-probe: suspend() lands every call at
 * an exact render time; `lite` builds the liteFx master bus. */
async function render({ sr, dur, bpm, script, lite = false }) {
  return page.evaluate(async ({ sr, dur, bpm, script, lite }) => {
    const { createMasterFx } = await import('/src/audio/effects.js');
    const Tone = globalThis.Tone;
    const off = new OfflineAudioContext(2, Math.ceil(sr * dur), sr);
    const prevCtx = Tone.getContext();
    Tone.setContext(new Tone.Context(off));
    try {
      const fx = createMasterFx(Tone, bpm, lite ? { reducedFx: true } : null);
      // A decaying 110 Hz pulse per 16th + a faint square bed — periodic
      // enough to autocorrelate, rich enough that artifacts stand out.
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
      src.connect(fx.input.input ?? fx.input);
      fx.output.connect(off.destination);
      const actions = {
        engage: () => fx.setHold(true),
        release: () => fx.setHold(false),
        stopSrc: () => src.stop(),
        mode: (m) => fx.setMode(m),
        crush: (v) => fx.setCrush(v),
        wahSweep: (v) => fx.setWahSweep(v),
        dub: (v) => fx.setDub(v),
        dubDiv: (d) => fx.setDubDivision(d),
        cutoff: (v) => fx.setCutoff(v),
        hipass: (v) => fx.setHipass(v),
      };
      for (const name of ['4n', '8n', '16n', '32n']) actions[`div:${name}`] = () => fx.setDivision(name);
      const probe = { holding: null, dubRet: null };
      // OfflineAudioContext allows ONE suspend per frame — batch actions that
      // share a timestamp into a single suspend.
      const byTime = new Map();
      for (const [t, name, arg] of script) {
        if (!byTime.has(t)) byTime.set(t, []);
        byTime.get(t).push([name, arg]);
      }
      for (const [t, batch] of byTime) {
        off.suspend(t).then(() => {
          for (const [name, arg] of batch) {
            if (name === 'probe:holding') probe.holding = fx.holding();
            else if (name === 'probe:dub') probe.dubRet = fx.setDub(1);
            else actions[name]?.(arg);
          }
          off.resume();
        });
      }
      src.start(0);
      const rendered = await off.startRendering();
      fx.dispose();
      return { ch: Array.from(rendered.getChannelData(0)), sr: rendered.sampleRate, probe };
    } finally {
      Tone.setContext(prevCtx);
    }
  }, { sr, dur, bpm, script, lite });
}

const sub = (x, a, b) => x.slice(Math.max(0, a), Math.min(x.length, b));
const peak = (x, a = 0, b = x.length) => {
  let p = 0;
  for (let i = a; i < Math.min(x.length, b); i += 1) p = Math.max(p, Math.abs(x[i]));
  return p;
};
const rms = (x, a, b) => {
  let s = 0;
  for (let i = Math.max(0, a); i < Math.min(x.length, b); i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};
const hasNaN = (x) => x.some((v) => !Number.isFinite(v));

function periodDriftSamples(x, sr, a, b, expectSec) {
  const exp = expectSec * sr;
  const seg = sub(x, a, Math.min(b, a + Math.round(exp * 2.6)));
  const lo = Math.round(exp * 0.95);
  const hi = Math.min(Math.round(exp * 1.05), seg.length - 2);
  let mean = 0;
  for (const v of seg) mean += v;
  mean /= seg.length || 1;
  let best = { k: -1, r: -Infinity };
  for (let k = lo; k <= hi; k += 1) {
    let r = 0;
    for (let i = 0; i + k < seg.length; i += 1) r += (seg[i] - mean) * (seg[i + k] - mean);
    if (r > best.r) best = { k, r };
  }
  return { periodSamples: best.k, expected: Math.round(exp), drift: best.k < 0 ? null : Math.abs(best.k - exp) };
}

/** Largest autocorrelation peak position inside [lo,hi] — finds the echo
 * period wherever the send is without assuming it. */
function echoPeak(x, sr, a, b, loSec, hiSec) {
  const seg = sub(x, a, b);
  const lo = Math.round(loSec * sr);
  const hi = Math.min(Math.round(hiSec * sr), seg.length - 2);
  let mean = 0;
  for (const v of seg) mean += v;
  mean /= seg.length || 1;
  let best = { k: -1, r: -Infinity };
  for (let k = lo; k <= hi; k += 1) {
    let r = 0;
    for (let i = 0; i + k < seg.length; i += 1) r += (seg[i] - mean) * (seg[i + k] - mean);
    if (r > best.r) best = { k, r };
  }
  return { peakSamples: best.k, peakSeconds: best.k < 0 ? null : best.k / sr };
}

const checks = [];
const check = (name, value, pass) => {
  const ok = typeof pass === 'function' ? pass(value) : Boolean(pass);
  checks.push({ name, value, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} = ${typeof value === 'object' ? JSON.stringify(value) : value}`);
};

const sliceSec = (bpm, div) => (60 / bpm) * { '4n': 1, '8n': 0.5, '16n': 0.25, '32n': 0.125 }[div];

/* ---------- 1. Warm-bank re-engage (the crackle fix) ---------- */
for (const sr of [48000, 24000]) {
  const bpm = 120;
  const slice = sliceSec(bpm, '16n'); // 125 ms
  // Hold 260 ms, release, re-engage 60 ms later — the pre-fix bank pick
  // played a ~50 ms stub of post-release fill instead of the warm bank.
  const tE1 = 0.3, tR = 0.56, tE2 = 0.62, tEnd = tE2 + slice * 6 + 0.1;
  const { ch } = await render({
    sr, dur: tEnd + 0.4, bpm,
    script: [[tE1, 'engage'], [tR, 'release'], [tE2, 'engage'], [tEnd, 'release']],
  });
  const a = Math.round((tE2 + 0.03) * sr);
  const b = Math.round((tEnd - 0.03) * sr);
  const p = periodDriftSamples(ch, sr, a, b, slice);
  check(`re-engage @${sr / 1000}k rolls full slice (drift ≤1)`, p, p.drift != null && p.drift <= 1 && !hasNaN(ch));
}

/* ---------- 2. Rapid re-tap storm ---------- */
{
  const { ch } = await render({
    sr: 48000, dur: 2.4, bpm: 120,
    script: [
      [0.3, 'engage'], [0.36, 'release'], [0.42, 'engage'], [0.48, 'release'],
      [0.54, 'engage'], [0.6, 'release'], [0.66, 'engage'], [0.72, 'release'],
      [0.78, 'engage'], [1.7, 'release'],
    ],
  });
  const p = peak(ch, Math.round(0.3 * 48000));
  check('re-tap storm: peak <1.2, no NaN', +p.toFixed(3), p < 1.2 && !hasNaN(ch));
}

/* ---------- 3. Dub delay: synced echo + clean tail decay ---------- */
{
  const bpm = 120;
  const eighth = 60 / bpm / 2; // 0.25 s
  const tSend = 0.4, tSrcStop = 0.7;
  // Open the '8n' send, then stop the source: after tSrcStop ONLY the
  // recirculating delay tail remains, so period + decay are measured pure.
  const { ch } = await render({
    sr: 48000, dur: 3.6, bpm,
    script: [[tSend, 'dubDiv', '8n'], [tSend, 'dub', 1], [tSrcStop, 'stopSrc'], [1.6, 'dub', 0]],
  });
  const e = echoPeak(ch, 48000, Math.round((tSrcStop + 0.1) * 48000), Math.round(1.5 * 48000), 0.2, 0.35);
  check('dub echo period ≈ 8n (0.25 s)', e, e.peakSeconds != null && Math.abs(e.peakSeconds - eighth) < 0.02);
  // The tail must be audible but shrinking — not a hard cut on send-off.
  const tail1 = rms(ch, Math.round(0.8 * 48000), Math.round(1.0 * 48000));
  const tail2 = rms(ch, Math.round(1.2 * 48000), Math.round(1.4 * 48000));
  const tail3 = rms(ch, Math.round(1.8 * 48000), Math.round(2.0 * 48000));
  check('dub tail decays but stays audible', { t1: +tail1.toFixed(4), t2: +tail2.toFixed(4), t3: +tail3.toFixed(4) },
    (v) => v.t1 > 0.005 && v.t2 < v.t1 && v.t3 < v.t2);
  // 10 s dub hold: feedback <0.68 + HP tail must never self-oscillate.
  const { ch: chHold } = await render({
    sr: 48000, dur: 12, bpm,
    script: [[0.4, 'dubDiv', '16n'], [0.4, 'dub', 1], [11.4, 'dub', 0]],
  });
  const holdPeak = peak(chHold, Math.round(9 * 48000), Math.round(11 * 48000));
  check('dub 10 s hold stable (peak <1.2, no NaN)', +holdPeak.toFixed(3), holdPeak < 1.2 && holdPeak > 0.001 && !hasNaN(chHold));
}

/* ---------- 4. Grit: crush + bipolar wah shape the bus ---------- */
{
  const { ch } = await render({
    sr: 48000, dur: 1.6, bpm: 120,
    script: [[0.3, 'crush', 0.7], [0.3, 'wahSweep', 0.8]],
  });
  const dry = rms(ch, Math.round(0.05 * 48000), Math.round(0.28 * 48000));
  const wet = rms(ch, Math.round(0.5 * 48000), Math.round(1.4 * 48000));
  // Bit-crush + resonant bandpass reshapes the material — the wet RMS differs
  // materially from bypass and stays bounded.
  check('grit reshapes bus (|wet/dry − 1| > 0.2)', +(wet / dry).toFixed(2), (v) => Math.abs(v - 1) > 0.2 && !hasNaN(ch));
  check('grit bounded (peak <1.2)', +peak(ch).toFixed(3), (v) => v < 1.2);
}

/* ---------- 5. Mode switching clears momentaries ---------- */
{
  const bpm = 120;
  const slice = sliceSec(bpm, '16n');
  // Stutter held → setMode('grit') must release it; then dub works; then
  // roll re-arms a full slice.
  const { ch, probe } = await render({
    sr: 48000, dur: 3.4, bpm,
    script: [
      [0.3, 'engage'], [0.7, 'mode', 'grit'], [0.72, 'probe:holding'],
      [0.9, 'crush', 0.5], [1.4, 'mode', 'dub'], [1.45, 'dubDiv', '16n'], [1.45, 'dub', 1],
      [2.2, 'mode', 'roll'], [2.25, 'engage'], [3.1, 'release'],
    ],
  });
  check('mode switch releases the stutter (holding() false)', probe.holding, probe.holding === false);
  const p = periodDriftSamples(ch, 48000, Math.round(2.3 * 48000), Math.round(3.05 * 48000), slice);
  check('roll re-arms full slice after mode tour', p, p.drift != null && p.drift <= 1 && !hasNaN(ch));
}

/* ---------- 6. Lite: dub + wah nodes absent ---------- */
{
  const { ch, probe } = await render({
    sr: 48000, dur: 1.4, bpm: 120, lite: true,
    script: [[0.3, 'dubDiv', '8n'], [0.3, 'probe:dub'], [0.35, 'wahSweep', 0.9], [0.4, 'crush', 0.9]],
  });
  check('lite: setDub is a no-op (returns 0)', probe.dubRet, probe.dubRet === 0);
  const dry = rms(ch, Math.round(0.05 * 48000), Math.round(0.28 * 48000));
  const wet = rms(ch, Math.round(0.5 * 48000), Math.round(1.2 * 48000));
  check('lite: crush/wah/dub do not reshape (±10%)', +(wet / dry).toFixed(2), (v) => Math.abs(v - 1) < 0.1 && !hasNaN(ch));
}

await browser.close();
report.checks = checks;
report.pass = checks.every((c) => c.ok);
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log('saved →', OUT);
console.log(`${checks.filter((c) => c.ok).length}/${checks.length} PASS`);
if (!report.pass) process.exitCode = 1;
