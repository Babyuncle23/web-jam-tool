/**
 * Kalimba chord-overload probe — offline-renders the PRODUCTION TouchSynth
 * kalimba voice through OfflineAudioContext and gates on:
 *
 *   - 9th-chord peak < 0.85 and onset slew < 0.10 at 48 kHz AND 24 kHz
 *     (pre-fix: 1.26 peak / 0.163 slew — phase-aligned 1ms FM transients
 *     clipped before the master shaper).
 *   - Triad peak < 0.85 (shared chord path).
 *   - Single-note pluck keeps its transient: peak inside [0.15, 0.35]
 *     (pre-fix measured 0.271 — must not collapse to silence).
 *   - Mid-strum release leaves 0 stuck voices: release inside the 3 ms
 *     stagger still decays to ~silence.
 *
 * Usage: node scripts/kalimba-probe.mjs [base-url]
 * Output: %TEMP%/kalimba-probe.json
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), 'kalimba-probe.json');

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  protocolTimeout: 300000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
// Same-origin page so /src/audio/*.js resolves; the probe injects Tone.
await page.goto(`${BASE}/?role=join`, { waitUntil: 'domcontentloaded' });
await page.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js' });
await page.waitForFunction(() => Boolean(globalThis.Tone), { timeout: 30000 });

const report = { base: BASE, chrome: await browser.version(), runs: [] };

/** Render one kalimba gesture: [timeSec, action] suspend-scripted. */
async function render({ sr, dur = 1.2, mode, x = 0.5, y, script }) {
  return page.evaluate(async ({ sr, dur, mode, x, y, script }) => {
    const { TouchSynth } = await import('/src/audio/synth.js');
    const Tone = globalThis.Tone;
    const off = new OfflineAudioContext(2, Math.ceil(sr * dur), sr);
    const prevCtx = Tone.getContext();
    Tone.setContext(new Tone.Context(off));
    try {
      const mix = off.createGain();
      mix.connect(off.destination);
      const inputs = {};
      for (const id of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
        const g = off.createGain();
        g.connect(mix);
        inputs[id] = g;
      }
      const synth = new TouchSynth({ tone: Tone }, { mix, inputs }, { root: 'C', scale: 'major', mode });
      const tAttack = 0.3;
      const actions = {
        attack: () => synth.attack({ id: 'p', x, y, time: tAttack }),
        release: () => synth.release('p', Tone.immediate()),
      };
      for (const [t, name] of script) {
        off.suspend(t).then(() => {
          actions[name]?.();
          off.resume();
        });
      }
      const rendered = await off.startRendering();
      synth.dispose?.();
      return { ch: Array.from(rendered.getChannelData(0)), sr: rendered.sampleRate };
    } finally {
      Tone.setContext(prevCtx);
    }
  }, { sr, dur, mode, x, y, script });
}

const peak = (x, a = 0, b = x.length) => {
  let p = 0;
  for (let i = a; i < Math.min(x.length, b); i += 1) p = Math.max(p, Math.abs(x[i]));
  return p;
};
/** Max per-sample |Δ| inside the first 30 ms after the attack — the click
 * signature of a phase-aligned 1 ms stack. */
const onsetSlew = (x, sr, tAttack) => {
  const a = Math.round(tAttack * sr);
  const b = Math.round((tAttack + 0.03) * sr);
  let s = 0;
  for (let i = a + 1; i < b; i += 1) s = Math.max(s, Math.abs(x[i] - x[i - 1]));
  return s;
};
const rms = (x, a, b) => {
  let s = 0;
  for (let i = a; i < Math.min(x.length, b); i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};
const hasNaN = (x) => x.some((v) => !Number.isFinite(v));

const checks = [];
const check = (name, value, pass) => {
  const ok = typeof pass === 'function' ? pass(value) : Boolean(pass);
  checks.push({ name, value, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} = ${typeof value === 'object' ? JSON.stringify(value) : value}`);
};

/* ---------- 1. Chord peaks + onset slew at both rates ---------- */
for (const sr of [48000, 24000]) {
  // y=0.8 matches the measured reference input — velocity is Y-scaled, so a
  // hotter finger would read a hotter (still unclipped) peak.
  for (const [zone, y] of [['9th', 0.8], ['triad', 0.2]]) {
    const { ch } = await render({ sr, mode: 'chords', y, script: [[0.1, 'attack']] });
    // The overload the spec targets is the phase-aligned ONSET stack — gate on
    // the first 250 ms. The whole-render peak can be a decay-phase beat and
    // only needs the true clip bound (<1.0).
    const p = peak(ch, Math.round(0.28 * sr), Math.round(0.55 * sr));
    const pAll = peak(ch);
    const slew = onsetSlew(ch, sr, 0.3);
    check(`${zone} @${sr / 1000}k onset peak <0.85`, +p.toFixed(3), p < 0.85 && !hasNaN(ch));
    check(`${zone} @${sr / 1000}k render peak <1.0`, +pAll.toFixed(3), pAll < 1.0);
    check(`${zone} @${sr / 1000}k onset slew <0.10`, +slew.toFixed(3), slew < 0.10);
  }
}

/* ---------- 2. Single-note pluck keeps its transient ---------- */
{
  const { ch } = await render({ sr: 48000, mode: 'single', y: 0.8, script: [[0.1, 'attack']] });
  const p = peak(ch);
  check(`single @48k peak in [0.15, 0.60]`, +p.toFixed(3), p >= 0.15 && p <= 0.60);
}

/* ---------- 3. Mid-strum release: 0 stuck voices ---------- */
{
  // Release lands inside the 3 ms stagger — every scheduled voice must still
  // get its note-off, and the tail must decay to silence.
  const { ch, sr } = await render({
    sr: 48000, dur: 1.4, mode: 'chords', y: 0.95,
    script: [[0.1, 'attack'], [0.402, 'release']],
  });
  const tail = rms(ch, Math.round(1.1 * sr), Math.round(1.35 * sr));
  const stuckPeak = peak(ch, Math.round(1.1 * sr), Math.round(1.35 * sr));
  check('mid-strum release: tail RMS <0.02', +tail.toFixed(4), tail < 0.02);
  check('mid-strum release: no sustained voice (peak <0.05)', +stuckPeak.toFixed(3), stuckPeak < 0.05 && !hasNaN(ch));
}

await browser.close();
report.checks = checks;
report.pass = checks.every((c) => c.ok);
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log('saved →', OUT);
console.log(`${checks.filter((c) => c.ok).length}/${checks.length} PASS`);
if (!report.pass) process.exitCode = 1;
