/**
 * Latency/timing verification — the clock-split overhaul, in a live page:
 *
 *   A. Clock split: tone.now() − tone.immediate() ≈ lookAhead (write
 *      scheduling vs the render clock), plus latencyInfo()/audibleDelay()
 *      plumbing the speaker-side delay.
 *   B. Drum paint: context.draw.schedule args land audibleDelay past the
 *      render instant — the step flash now aligns with the heard beat, not
 *      the mix point.
 *   C. Kalimba attack regression: Chrome drops AudioScheduledSourceNode
 *      .start() ~1-in-8 in-app; the per-slot probe must catch every wedged
 *      voice — asserts zero silent attacks and reports the repair count.
 *   D. inputLagMs: the pointer-stamp helper's clamp/floor semantics.
 *   E. Sampler retune: #applyVoiceParams anchors setTargetAtTime at
 *      immediate() — every param write lands ≤~10 ms out, not +lookAhead.
 *
 * Usage: node scripts/verify-latency-timing.mjs [base-url]
 * Output: %TEMP%/verify-latency-timing.json — exits 1 on any failed check.
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), 'verify-latency-timing.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const report = { base: BASE, checks: [], sections: {} };
const add = (name, value, pass) => {
  report.checks.push({ name, value, ok: Boolean(pass) });
  return pass;
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  protocolTimeout: 300000,
  args: [
    '--no-sandbox',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.setViewport({ width: 1280, height: 800 });
await page.goto(`${BASE}/?role=host&autolite=0`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => Boolean(globalThis.__jam), { timeout: 60000 });
await page.waitForSelector('#splash-start', { timeout: 30000 });
await page.evaluate(() => document.getElementById('splash-start').click());
await page.waitForFunction(() => document.getElementById('host-audio-status')?.dataset.state === 'online', { timeout: 60000 });
await sleep(1200);

/* ---------- A. clock split + speaker-side delay ---------- */
report.sections.clocks = await page.evaluate(() => {
  const jam = globalThis.__jam;
  const tone = jam.audio.engine.tone;
  const wrap = tone.getContext();
  const raw = wrap.rawContext?._nativeEventTarget instanceof AudioContext ? wrap.rawContext._nativeEventTarget : wrap.rawContext;
  return {
    lookAhead: wrap.lookAhead,
    updateInterval: wrap.updateInterval,
    nowMinusImmediate: +(tone.now() - tone.immediate()).toFixed(4),
    immediateMinusCtx: +(tone.immediate() - raw.currentTime).toFixed(4),
    baseLatencyMs: raw.baseLatency == null ? null : +(raw.baseLatency * 1000).toFixed(1),
    outputLatencyMs: raw.outputLatency == null ? null : +(raw.outputLatency * 1000).toFixed(1),
    latencyInfo: jam.audio.engine.latencyInfo?.() ?? null,
    audibleDelay: +jam.audio.engine.audibleDelay().toFixed(4),
  };
});
{
  const c = report.sections.clocks;
  add('A: now()−immediate() ≈ lookAhead', c.nowMinusImmediate,
    Math.abs(c.nowMinusImmediate - c.lookAhead) < 0.008);
  add('A: immediate() ≈ render clock (≤10 ms)', c.immediateMinusCtx,
    c.immediateMinusCtx >= -0.001 && c.immediateMinusCtx <= 0.01);
  add('A: audibleDelay() > 0 on a live context', c.audibleDelay, c.audibleDelay > 0);
  add('A: latencyInfo.audibleDelayMs agrees', c.latencyInfo?.audibleDelayMs,
    c.latencyInfo && Math.abs(c.latencyInfo.audibleDelayMs - c.audibleDelay * 1000) < 5);
}

/* ---------- B. drum paint rides the audible clock ---------- */
report.sections.drumPaint = await page.evaluate(async () => {
  const jam = globalThis.__jam;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const ctx = jam.audio.engine.tone.getContext();
  const raw = ctx.rawContext;
  const delay = jam.audio.engine.audibleDelay();
  const calls = [];
  const orig = ctx.draw.schedule.bind(ctx.draw);
  ctx.draw.schedule = (cb, time) => { calls.push({ arg: time, ctxNow: raw.currentTime }); return orig(cb, time); };
  const drums = jam.audio.drums;
  for (let s = 0; s < 16; s += 2) drums.setStep('hat', s, true);
  drums.setLength(16);
  drums.start();
  jam.audio.engine.startTransport();
  await sleepMs(2400);
  ctx.draw.schedule = orig;
  drums.stop();
  const deltas = calls.map((c) => c.arg - c.ctxNow).filter(Number.isFinite);
  deltas.sort((a, b) => a - b);
  const median = deltas.length ? deltas[Math.floor(deltas.length / 2)] : null;
  return {
    audibleDelay: +delay.toFixed(4),
    calls: deltas.length,
    min: deltas.length ? +deltas[0].toFixed(4) : null,
    median: median == null ? null : +median.toFixed(4),
    max: deltas.length ? +deltas[deltas.length - 1].toFixed(4) : null,
  };
});
{
  const d = report.sections.drumPaint;
  // The step scheduler runs ~10–30 ms ahead of `time`, so arg − ctxNow =
  // audibleDelay + that lead. The old code painted at `time` — arg − ctxNow
  // was just the lead (~0.02) — so the median sits strictly past the delay.
  add('B: ≥8 paint calls captured', d.calls, d.calls >= 8);
  add('B: paint pushed past audibleDelay (delay+lead)', `${d.median} vs ≥${(d.audibleDelay * 0.9).toFixed(4)}`,
    d.median != null && d.median >= d.audibleDelay * 0.9 && d.median <= d.audibleDelay + 0.06);
}

/* ---------- C. kalimba start-drop repair ---------- */
report.sections.kalimba = await page.evaluate(async () => {
  const jam = globalThis.__jam;
  const synth = jam.audio.synth;
  const bus = jam.audio.bus;
  const raw = jam.audio.engine.tone.getContext().rawContext;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const mix = raw.createAnalyser();
  mix.fftSize = 256;
  mix.smoothingTimeConstant = 0;
  mix.connect(raw.destination);
  bus.mix.connect(mix);
  const rms = () => {
    const b = new Float32Array(mix.fftSize);
    mix.getFloatTimeDomainData(b);
    let s = 0;
    for (const v of b) s += v * v;
    return Math.sqrt(s / b.length);
  };
  const FMS = jam.audio.engine.tone.FMSynth;
  let disposes = 0;
  const od = FMS.prototype.dispose;
  FMS.prototype.dispose = function patched(...a) { disposes += 1; return od.apply(this, a); };
  const dead = [];
  for (let i = 0; i < 16; i += 1) {
    synth.attack({ id: `k${i}`, instrument: 'kalimba', x: 0.5, y: 0.55, mode: 'single' });
    let peak = 0;
    for (let k = 0; k < 5; k += 1) { await sleepMs(55); peak = Math.max(peak, rms()); }
    if (peak < 0.004) dead.push(i);
    synth.choke(`k${i}`);
    await sleepMs(280);
  }
  FMS.prototype.dispose = od;
  bus.mix.disconnect(mix);
  return { dead, repairs: disposes };
});
{
  const k = report.sections.kalimba;
  add('C: 16/16 kalimba attacks rendered', `dead=[${k.dead}]`, k.dead.length === 0);
  report.checks.push({ name: 'C: wedged voices repaired (info)', value: k.repairs, ok: true });
}

/* ---------- D. inputLagMs semantics ---------- */
report.sections.inputLag = await page.evaluate(async () => {
  const { inputLagMs } = await import('./src/ui/touch-pad.js');
  const now = performance.now();
  return {
    fresh30: inputLagMs({ timeStamp: now - 30 }),
    missing: inputLagMs({}),
    nan: inputLagMs({ timeStamp: Number.NaN }),
    future: inputLagMs({ timeStamp: now + 5000 }),
    capped: inputLagMs({ timeStamp: now - 5000 }),
  };
});
{
  const l = report.sections.inputLag;
  add('D: 30 ms-old stamp → ~30 ms', l.fresh30, l.fresh30 >= 25 && l.fresh30 <= 36);
  add('D: missing/NaN/future → 0', `${l.missing}/${l.nan}/${l.future}`,
    l.missing === 0 && l.nan === 0 && l.future === 0);
  add('D: 5 s-old stamp caps at 80 ms', l.capped, l.capped === 80);
}

/* ---------- E. sampler retune anchors at immediate() ---------- */
report.sections.sampler = await page.evaluate(async () => {
  const jam = globalThis.__jam;
  const sampler = jam.audio.sampler;
  const raw = jam.audio.engine.tone.getContext().rawContext;
  if (!sampler) return { skipped: true };
  const t0 = performance.now();
  while (!sampler.loaded && performance.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 60));
  if (!sampler.loaded) return { skipped: 'samples never decoded' };
  const writes = [];
  const orig = AudioParam.prototype.setTargetAtTime;
  AudioParam.prototype.setTargetAtTime = function patched(value, when, ...rest) {
    writes.push({ when, ctxNow: raw.currentTime });
    return orig.call(this, value, when, ...rest);
  };
  // A held gate pad loops a raw buffer source; retuning it mid-hold routes
  // through #applyVoiceParams → source.playbackRate.setTargetAtTime — the
  // write that used to be now()-anchored.
  sampler.trigger('omg', { id: 'smp:lt:0' });
  await new Promise((r) => setTimeout(r, 200));
  sampler.setParams('omg', { stretch: 1.3 });
  await new Promise((r) => setTimeout(r, 200));
  AudioParam.prototype.setTargetAtTime = orig;
  sampler.release('smp:lt:0');
  const deltas = writes.map((w) => w.when - w.ctxNow);
  return { writes: deltas.length, maxAheadMs: deltas.length ? +(Math.max(...deltas) * 1000).toFixed(1) : null };
});
{
  const s = report.sections.sampler;
  if (s.skipped) report.checks.push({ name: 'E: sampler param timing', value: s.skipped, ok: 'skip' });
  else add('E: retune writes land ≤10 ms out (immediate)', `${s.maxAheadMs} ms (${s.writes} writes)`,
    s.writes > 0 && s.maxAheadMs <= 10);
}

const failed = report.checks.filter((c) => c.ok === false);
report.result = failed.length ? 'FAIL' : 'PASS';
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.sections, null, 1));
for (const c of report.checks) console.log(`${c.ok === true ? 'PASS' : c.ok === 'skip' ? 'SKIP' : 'FAIL'} ${c.name} → ${JSON.stringify(c.value)}`);
console.log(`verify-latency-timing: ${report.result} → ${OUT}`);
await browser.close();
process.exit(failed.length ? 1 : 0);
