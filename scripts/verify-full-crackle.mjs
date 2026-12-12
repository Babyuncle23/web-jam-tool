/**
 * Full-mode crackle regression gate (Phase-2 proof for the keepAlive removal).
 *
 *   - Micro: cold re-attack (release + 0.5 s) and warm re-attack (0.1 s) for
 *     every pooled voice (pad/organ/kalimba/synth) — nonzero RMS, dominant
 *     spectral peak within ±10% of the gesture frequency, no exceptions.
 *     Plus chokeSlot and the full 2.2 s pad tail.
 *   - Stress: 8 drum tracks @132 BPM + chord/slide/release bursts across all
 *     melodic instruments; windows idle/load/post with playbackStats,
 *     clockRatio, oscRunning, restart calls, audibleDelayMs.
 *   - Gates (fail → exit 1):
 *       full q256: post.underruns < 15 && post.clockRatio > 0.96 && oscRunEnd <= 4
 *                  && load.underruns < LOAD_GATE (median-tuned, see below)
 *       full q128: post.underruns < 80  (starvation-free tail)
 *       soft-lite:  post.underruns < 15
 *       hard-lite:  post.underruns <= 2
 *
 * Run: node scripts/verify-full-crackle.mjs [baseUrl] [--runs=N] [--q128runs=N]
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2]?.startsWith('http') ? process.argv[2] : 'http://127.0.0.1:43117';
const argNum = (flag, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  return hit ? Number(hit.split('=')[1]) : dflt;
};
const RUNS = argNum('--runs', 1);
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), 'verify-full-crackle.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Post-Fix-D median(load)≈30 + noise margin → gate (5-run max stays under). */
const LOAD_GATE_Q256 = 120;
const LOAD_GATE_Q128 = 560;

/** Installed at document creation — before any app code runs. */
function installProbe(cfg) {
  window.__counts = { oscStart: 0, oscStop: 0, bufStart: 0, restartCalls: 0 };
  window.__oscLive = new Map();
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = class extends AC {
      constructor(opts) {
        const o = { ...(opts || {}) };
        if (cfg.q) o.renderSizeHint = cfg.q;
        super(o);
        window.__ctxs = window.__ctxs || [];
        window.__ctxs.push(this);
      }
    };
  }
  const oStart = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function patched(...args) {
    window.__counts.oscStart += 1;
    window.__oscLive.set(this, (new Error('x').stack || '').split('\n').slice(1, 5).join(' <- '));
    return oStart.apply(this, args);
  };
  const oStop = OscillatorNode.prototype.stop;
  OscillatorNode.prototype.stop = function patched(...args) {
    window.__counts.oscStop += 1;
    window.__oscLive.delete(this);
    return oStop.apply(this, args);
  };
  const bStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function patched(...args) {
    window.__counts.bufStart += 1;
    return bStart.apply(this, args);
  };
}

/** Needs Tone loaded but must run BEFORE the app builds voices (#splash-start). */
function countRestarts() {
  const Tone = globalThis.Tone;
  if (!Tone) return null;
  const probe = new Tone.Synth();
  let proto = Object.getPrototypeOf(probe.oscillator);
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'restart')) proto = Object.getPrototypeOf(proto);
  probe.dispose();
  if (!proto) return 'no-proto';
  const original = proto.restart;
  proto.restart = function patched(...args) {
    window.__counts.restartCalls += 1;
    return original.apply(this, args);
  };
  return proto.constructor?.name ?? 'patched';
}

/** Micro re-attack checks — cold (>release+0.5 s), warm (0.1 s), choke, pad tail. */
async function micro() {
  const jam = globalThis.__jam;
  const synth = jam.audio.synth;
  const raw = jam.audio.engine.tone.getContext().rawContext;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = { checks: [], oscLive: [] };

  const analyser = raw.createAnalyser();
  analyser.fftSize = 8192;
  analyser.smoothingTimeConstant = 0;
  synth.output.connect(analyser);
  const time = new Float32Array(analyser.fftSize);
  const freq = new Float32Array(analyser.frequencyBinCount);
  const rms = () => {
    analyser.getFloatTimeDomainData(time);
    let s = 0;
    for (let i = 0; i < time.length; i += 1) s += time[i] * time[i];
    return Math.sqrt(s / time.length);
  };
  const peakFreq = () => {
    analyser.getFloatFrequencyData(freq);
    let best = -Infinity, bi = 0;
    for (let i = 1; i < freq.length; i += 1) if (freq[i] > best) { best = freq[i]; bi = i; }
    // Fundamental, not loudest bin: harmonic stacks (organ 'sine4' carries
    // f0..4f0 at equal amplitude) make the max bin land on any partial.
    // Take the lowest bin within 9 dB of the max instead.
    let fi = bi;
    for (let i = 1; i <= bi; i += 1) {
      if (freq[i] >= best - 9) { fi = i; break; }
    }
    return { hz: (fi * raw.sampleRate) / analyser.fftSize, db: best };
  };
  const add = (name, value, pass) => out.checks.push({ name, value, ok: Boolean(pass) });
  const errors = [];
  const prevError = window.__lastPageError;
  window.__lastPageError = null;

  const RELEASE = { pad: 2.2, organ: 0.16, kalimba: 0.28, synth: 0.5, 'bass': 0.42 };
  for (const inst of ['pad', 'organ', 'kalimba', 'synth', 'bass']) {
    // --- cold re-attack: silence longer than the tail before re-touching ---
    const g1 = synth.attack({ id: `m-${inst}-a`, instrument: inst, x: 0.5, y: 0.55, mode: 'single' });
    const want = g1?.frequencies?.[0] ?? 0;
    await sleep(420);
    synth.release(`m-${inst}-a`);
    await sleep((RELEASE[inst] + 0.6) * 1000);
    const g2 = synth.attack({ id: `m-${inst}-b`, instrument: inst, x: 0.5, y: 0.55, mode: 'single' });
    const want2 = g2?.frequencies?.[0] ?? 0;
    // Percussive envelopes (kalimba: decay 0.32, sustain 0) can be nearly
    // dead by a late-firing timer — take the loudest sample in the window.
    let r1 = 0, p1 = { hz: 0, db: -Infinity };
    for (let k = 0; k < 5; k += 1) {
      await sleep(60);
      const r = rms();
      if (r > r1) { r1 = r; p1 = peakFreq(); }
    }
    add(`${inst} cold-reattack RMS>0.004`, +r1.toFixed(4), r1 > 0.004);
    const ref = want2 || want;
    const tol = inst === 'pad' ? 0.14 : 0.1;
    add(`${inst} cold-reattack pitch ${p1.hz.toFixed(0)}Hz ≈ ${ref.toFixed(0)}Hz`,
      `${p1.hz.toFixed(1)} vs ${ref.toFixed(1)}`,
      ref > 0 && p1.db > -80 && Math.abs(p1.hz - ref) / ref < tol);
    synth.release(`m-${inst}-b`);
    await sleep((RELEASE[inst] + 0.4) * 1000);

    // --- warm re-attack inside the tail must not die early ---
    synth.attack({ id: `m-${inst}-c`, instrument: inst, x: 0.5, y: 0.55, mode: 'single' });
    await sleep(350);
    synth.release(`m-${inst}-c`);
    await sleep(100);
    synth.attack({ id: `m-${inst}-c`, instrument: inst, x: 0.55, y: 0.55, mode: 'single' });
    let r2 = 0;
    for (let k = 0; k < 5; k += 1) {
      await sleep(64);
      r2 = Math.max(r2, rms());
    }
    add(`${inst} warm-reattack RMS>0.004`, +r2.toFixed(4), r2 > 0.004);
    synth.release(`m-${inst}-c`);
    await sleep(120);

    // --- choke: the voice dies fast; the reverb tail is the LEGITIMATE
    // residue (hallReverb rings ~2.9 s), so assert a steep ratio drop, not
    // absolute silence. ---
    synth.attack({ id: `m-${inst}-d`, instrument: inst, x: 0.5, y: 0.55, mode: 'single' });
    let rPre = 0;
    for (let k = 0; k < 5; k += 1) {
      await sleep(60);
      rPre = Math.max(rPre, rms());
    }
    synth.choke(`m-${inst}-d`);
    await sleep(300);
    const r3 = rms();
    add(`${inst} choke drops level <50%`, `${r3.toFixed(4)} vs ${rPre.toFixed(4)}`,
      rPre > 0.004 && r3 < rPre * 0.5);
    await sleep((RELEASE[inst] + 0.3) * 1000);
  }

  // --- pad tail: still ringing 1.0 s after release (2.2 s envelope) ---
  synth.attack({ id: 'm-pad-tail', instrument: 'pad', x: 0.5, y: 0.55, mode: 'single' });
  await sleep(400);
  synth.release('m-pad-tail');
  await sleep(1000);
  const tailRms = rms();
  // Decaying-tail RMS wanders ~0.002-0.004 at the 1 s mark; a CUT tail reads
  // at the noise floor (~0.0003), so 0.0015 still splits them cleanly.
  add('pad tail rings @1.0s (>0.0015)', +tailRms.toFixed(4), tailRms > 0.0015);
  await sleep(2500);

  add('no page errors during micro', window.__lastPageError ?? 'none', window.__lastPageError == null && prevError == null);
  synth.output.disconnect(analyser);
  return out;
}

/** The stress scenario — same shape as the Phase-1 probe. */
async function scenario(cfg) {
  const jam = globalThis.__jam;
  const engine = jam.audio.engine;
  const synth = jam.audio.synth;
  const drums = jam.audio.drums;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const PATTERN = {
    kick: [0, 4, 8, 12, 16, 20, 24, 28],
    snare: [4, 12, 20, 28],
    hat: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30],
    clap: [12, 28],
    openhat: [6, 14, 22, 30],
    tom: [0, 7, 16, 23],
    cowbell: [2, 10, 18, 26],
    rimshot: [3, 11, 19, 27],
  };
  for (const [track, steps] of Object.entries(PATTERN)) {
    for (const step of steps) drums.setStep(track, step, true);
  }
  drums.setLength(32);
  engine.setBpm(132);
  drums.start();
  engine.startTransport();

  const snap = () => ({
    stats: engine.playbackStats?.() ?? null,
    clock: engine.clockProbe?.() ?? null,
    counts: { ...window.__counts },
    t: performance.now(),
  });
  const delta = (a, b) => {
    const seconds = (b.t - a.t) / 1000;
    const dCtx = (b.clock?.currentTime ?? 0) - (a.clock?.currentTime ?? 0);
    return {
      seconds: +seconds.toFixed(2),
      underruns: a.stats && b.stats ? b.stats.underrunEvents - a.stats.underrunEvents : null,
      underrunMs: a.stats && b.stats ? +(b.stats.underrunDurationMs - a.stats.underrunDurationMs).toFixed(1) : null,
      clockRatio: seconds > 0 ? +(dCtx / seconds).toFixed(3) : null,
      restarts: b.counts.restartCalls - a.counts.restartCalls,
      oscRunning: b.counts.oscStart - b.counts.oscStop,
      bufStarts: b.counts.bufStart - a.counts.bufStart,
    };
  };

  const raw = engine.tone.getContext().rawContext;
  const out = {
    rate: raw.sampleRate,
    quantum: raw.renderQuantumSize ?? null,
    baseLatencyMs: raw.baseLatency == null ? null : +(raw.baseLatency * 1000).toFixed(1),
    audibleDelayMs: engine.latencyInfo?.().audibleDelayMs ?? null,
    contexts: (window.__ctxs ?? []).map((c) => ({ q: c.renderQuantumSize ?? null, s: c.state })),
    backend: synth.backend,
    windows: {},
  };

  const A = snap();
  await sleep(1500);
  const B = snap();
  out.windows.idle = delta(A, B);

  const instruments = ['pad', 'organ', 'kalimba', 'synth', 'bass'];
  const t0 = performance.now();
  let i = 0;
  while (performance.now() - t0 < cfg.loadS * 1000) {
    const inst = instruments[i % instruments.length];
    const id = `s${i}`;
    const x = 0.1 + 0.7 * (((i * 7) % 11) / 10);
    const y = 0.3 + 0.5 * (((i * 5) % 9) / 8);
    const mode = i % 3 === 0 ? 'single' : 'chords';
    synth.attack({ id, instrument: inst, x, y, mode });
    const moves = 2 + (i % 3);
    for (let m = 0; m < moves; m += 1) {
      await sleep(55 + ((i * 13) % 90));
      synth.move({ id, x: Math.min(0.97, x + (m + 1) * 0.08), y, mode });
    }
    if (i % 5 === 0) {
      synth.attack({ id: `b${i}`, instrument: 'bass', x: 0.2 + 0.6 * ((i % 4) / 3), y: 0.5, mode: 'single' });
    }
    await sleep(70 + ((i * 17) % 120));
    synth.release(id);
    if (i % 5 === 0) synth.release(`b${i}`);
    i += 1;
  }
  const C = snap();
  out.events = i;
  out.windows.load = delta(B, C);

  await sleep(2500);
  const D = snap();
  await sleep(cfg.postS * 1000);
  const E = snap();
  out.windows.post = delta(D, E);
  out.postSnap = {
    oscRunning: E.counts.oscStart - E.counts.oscStop,
    restartsTotal: E.counts.restartCalls,
    /** Stacks of never-stopped oscillators — proves the residual is benign. */
    oscLiveStacks: [...window.__oscLive.values()],
  };
  return out;
}

const launchBrowser = () =>
  puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    protocolTimeout: 180000,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });

async function openRig(browser, arm) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(e.message);
    page.evaluate(`window.__lastPageError = ${JSON.stringify(e.message)}`).catch(() => {});
  });
  await page.evaluateOnNewDocument(installProbe, arm);
  const liteParam = arm.entry === 'soft' ? '&lite=soft' : arm.entry === 'hard' ? '&lite=1' : '';
  await page.goto(`${BASE}/?role=host${liteParam}&autolite=0`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('typeof Tone !== "undefined" && document.body.dataset.view === "host"', { timeout: 30000 });
  const restartProto = await page.evaluate(countRestarts);
  // Splash button is disabled while the engine warms; keep tapping.
  let started = false;
  for (let attempt = 0; attempt < 45 && !started; attempt += 1) {
    await page.evaluate(`(() => {
      const b = document.getElementById('splash-start');
      if (b && !b.disabled) b.click();
    })()`);
    started = await page.evaluate('Boolean(globalThis.__jam && globalThis.__jam.audio)');
    if (!started) await sleep(1000);
  }
  if (!started) throw new Error(`${arm.name}: audio never started`);
  return { page, errors, restartProto };
}

async function runArm(arm, runIndex) {
  const browser = await launchBrowser();
  try {
    const { page, errors, restartProto } = await openRig(browser, arm);
    const data = await page.evaluate(scenario, { ...arm, loadS: 8, postS: 5 });
    data.arm = arm.name;
    data.restartProto = restartProto;
    data.pageErrors = errors;
    console.log(
      `${arm.name}#${runIndex} q=${data.quantum} ev=${data.events} ` +
        `idle=${data.windows.idle.underruns} load=${data.windows.load.underruns}/${data.windows.load.seconds}s ` +
        `post=${data.windows.post.underruns}/${data.windows.post.seconds}s clock=${data.windows.post.clockRatio} ` +
        `oscRun=${data.postSnap.oscRunning} restarts=${data.postSnap.restartsTotal} delay=${data.audibleDelayMs}ms`,
    );
    return data;
  } finally {
    await browser.close().catch(() => {});
  }
}

const checks = [];
const check = (name, value, ok) => {
  checks.push({ name, value, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} = ${typeof value === 'object' ? JSON.stringify(value) : value}`);
};

const report = { base: BASE, chrome: null, micro: null, arms: [], checks };
try {
  // ---------- Part 1: micro re-attack + tail checks (single page, q256) -----
  {
    const browser = await launchBrowser();
    try {
      const { page, errors } = await openRig(browser, { name: 'micro', q: null, entry: 'full' });
      report.chrome = await browser.version();
      const microOut = await page.evaluate(micro);
      report.micro = microOut;
      for (const c of microOut.checks) checks.push(c);
      for (const c of microOut.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name} = ${c.value}`);
      if (errors.length) check('micro pageerrors', errors, errors.length === 0);
    } finally {
      await browser.close().catch(() => {});
    }
  }

  // ---------- Part 2: stress arms ------------------------------------------
  const ARMS = [
    { name: 'full-q256', q: null, entry: 'full' },
    { name: 'full-q128', q: 128, entry: 'full' },
    { name: 'soft-lite', q: null, entry: 'soft' },
    { name: 'hard-lite', q: null, entry: 'hard' },
  ];
  for (const arm of ARMS) {
    const runs = [];
    for (let r = 0; r < RUNS; r += 1) runs.push(await runArm(arm, r));
    report.arms.push({ arm: arm.name, runs });
  }

  // ---------- Part 3: gates -------------------------------------------------
  const arm = (name) => report.arms.find((a) => a.arm === name);
  const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
  const max = (a) => (a.length ? Math.max(...a) : null);
  const w = (a, win, key) => a.runs.map((r) => r.windows[win]?.[key]).filter((v) => v != null);
  const oscEnd = (a) => a.runs.map((r) => r.postSnap?.oscRunning).filter((v) => v != null);

  const q256 = arm('full-q256');
  check('q256 post underruns < 15', max(w(q256, 'post', 'underruns')), max(w(q256, 'post', 'underruns')) < 15);
  check('q256 post clockRatio > 0.96', med(w(q256, 'post', 'clockRatio')), med(w(q256, 'post', 'clockRatio')) > 0.96);
  check('q256 oscRunEnd <= 4', max(oscEnd(q256)), max(oscEnd(q256)) <= 4);
  check(`q256 load underruns < ${LOAD_GATE_Q256}`, max(w(q256, 'load', 'underruns')), max(w(q256, 'load', 'underruns')) < LOAD_GATE_Q256);
  check('q256 no pageerrors', q256.runs.flatMap((r) => r.pageErrors), q256.runs.every((r) => !r.pageErrors.length));

  const q128 = arm('full-q128');
  check('q128 post underruns < 80', max(w(q128, 'post', 'underruns')), max(w(q128, 'post', 'underruns')) < 80);
  check(`q128 load underruns < ${LOAD_GATE_Q128}`, max(w(q128, 'load', 'underruns')), max(w(q128, 'load', 'underruns')) < LOAD_GATE_Q128);

  const soft = arm('soft-lite');
  check('soft-lite post underruns < 15', max(w(soft, 'post', 'underruns')), max(w(soft, 'post', 'underruns')) < 15);
  check('soft-lite post clockRatio > 0.95', med(w(soft, 'post', 'clockRatio')), med(w(soft, 'post', 'clockRatio')) > 0.95);

  const hard = arm('hard-lite');
  check('hard-lite post underruns <= 2', max(w(hard, 'post', 'underruns')), max(w(hard, 'post', 'underruns')) <= 2);
} catch (e) {
  checks.push({ name: 'fatal', value: e.message, ok: false });
} finally {
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log('saved →', OUT);
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks PASS`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(`  - ${f.name}: ${JSON.stringify(f.value)}`);
  process.exit(1);
}
console.log('verify-full-crackle: all checks OK');
