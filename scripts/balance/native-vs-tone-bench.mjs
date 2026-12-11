/**
 * Native-vs-Tone benchmark for the Hard-Lite synth swap — runs on the live
 * ?lite=1 page so both engines share the pooled lite context and bus:
 *
 *   A) Tone baseline — a second TouchSynth built in-page with
 *      {lite: {...LITE, nativeSynth:false}} (Tone pools, lite caps).
 *   B) Native — the live __jam.audio.synth (native pools).
 *
 * Metrics per arm:
 *   - spinning oscillators after saturate + releaseAll (Tone keepAlive
 *     leaves them running; native must be 0);
 *   - nodes created per attack / alive mid-storm (native factory counts);
 *   - JS µs per attack/move/release call;
 *   - engine.playbackStats() underruns during a ~10 s chord+slide storm;
 *   - lease parity: identical attack program → identical lease rows.
 *
 * Usage: node scripts/balance/native-vs-tone-bench.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  protocolTimeout: 120000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto(`${BASE}/?role=host&lite=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('document.body.dataset.view === "host" && Boolean(globalThis.__jam)', { timeout: 20000 });
  await page.click('#splash-start');
  await page.waitForFunction('globalThis.__jam.audio?.engine?.tone?.getContext?.().rawContext?.state === "running"', { timeout: 20000 });
  await sleep(600);

  const out = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { LITE } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');
    const jam = globalThis.__jam;
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const engine = { tone: Tone };
    const bus = jam.audio.bus;

    // ---- Instrumentation: per-osc registry + native factory counters ----
    const oscReg = new Map(); // osc → {stopped}
    const fCount = { osc: 0, gain: 0, biquad: 0, wave: 0, bufSrc: 0 };
    const oStart = OscillatorNode.prototype.start;
    const oStop = OscillatorNode.prototype.stop;
    OscillatorNode.prototype.start = function (...a) {
      const rec = { stopped: false };
      oscReg.set(this, rec);
      this.addEventListener('ended', () => { rec.stopped = true; });
      return oStart.apply(this, a);
    };
    OscillatorNode.prototype.stop = function (...a) {
      const rec = oscReg.get(this);
      if (rec) rec.stopped = true;
      return oStop.apply(this, a);
    };
    const raw = Tone.getContext().rawContext;
    const cOsc = raw.createOscillator.bind(raw);
    const cGain = raw.createGain.bind(raw);
    const cBiq = raw.createBiquadFilter?.bind(raw);
    const cWave = raw.createPeriodicWave?.bind(raw);
    const cBuf = raw.createBufferSource.bind(raw);
    raw.createOscillator = (...a) => { fCount.osc += 1; return cOsc(...a); };
    raw.createGain = (...a) => { fCount.gain += 1; return cGain(...a); };
    if (cBiq) raw.createBiquadFilter = (...a) => { fCount.biquad += 1; return cBiq(...a); };
    if (cWave) raw.createPeriodicWave = (...a) => { fCount.wave += 1; return cWave(...a); };
    raw.createBufferSource = (...a) => { fCount.bufSrc += 1; return cBuf(...a); };

    const spinning = () => [...oscReg.values()].filter((r) => !r.stopped).length;
    const factoryDelta = (f0) => Object.fromEntries(Object.entries(fCount).map(([k, v]) => [k, v - f0[k]]));
    const fSnap = () => ({ ...fCount });

    /** Shared attack program — identical touches on both engines. */
    const program = (synth) => {
      synth.attack({ id: 'b1', instrument: 'pad', mode: 'chords', x: 0.35, y: 0.5 });
      synth.attack({ id: 'b2', instrument: 'organ', mode: 'chords', x: 0.6, y: 0.5 });
      synth.attack({ id: 'b3', instrument: 'bass', mode: 'single', x: 0.2, y: 0.7 });
      synth.attack({ id: 'b4', instrument: 'kalimba', mode: 'single', x: 0.5, y: 0.6 });
      synth.attack({ id: 'b5', instrument: 'synth', mode: 'single', x: 0.7, y: 0.6 });
      synth.move({ id: 'b1', instrument: 'pad', mode: 'chords', x: 0.45, y: 0.5 });
      synth.move({ id: 'b3', instrument: 'bass', mode: 'single', x: 0.25, y: 0.7 });
    };
    const saturate = (synth) => {
      // Over-fill pad+organ pools, then release everything.
      for (let i = 0; i < 10; i += 1) synth.attack({ id: `sat:${i}`, instrument: 'pad', mode: 'single', x: 0.1 + i * 0.08, y: 0.5 });
      for (let i = 0; i < 10; i += 1) synth.attack({ id: `sato:${i}`, instrument: 'organ', mode: 'single', x: 0.1 + i * 0.08, y: 0.5 });
    };

    const results = {};

    // ================= Arm A: Tone pools on the lite rig =================
    const toneBaseline = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite: { ...LITE, nativeSynth: false } });
    {
      const f0 = fSnap();
      const spin0 = spinning();
      program(toneBaseline);
      const midNodes = factoryDelta(f0);
      const spinMid = spinning();
      toneBaseline.silence();
      toneBaseline.releaseAll();
      saturate(toneBaseline);
      toneBaseline.silence();
      await sleepMs(2600); // pad tail 1.4 s must fully elapse
      const spinEnd = spinning();
      results.toneLite = { nodesPerProgram: midNodes, spinMid: spinMid - spin0, spinAfterRelease: spinEnd - spin0 };
    }

    // µs/op on the Tone baseline
    {
      const t0 = performance.now();
      for (let i = 0; i < 200; i += 1) {
        toneBaseline.attack({ id: `p:${i % 8}`, instrument: 'pad', mode: 'single', x: 0.3 + (i % 5) * 0.1, y: 0.5 });
      }
      const t1 = performance.now();
      for (let i = 0; i < 200; i += 1) {
        toneBaseline.move({ id: `p:${i % 8}`, instrument: 'pad', mode: 'single', x: 0.3 + (i % 7) * 0.08, y: 0.5 });
      }
      const t2 = performance.now();
      for (let i = 0; i < 200; i += 1) toneBaseline.release(`p:${i % 8}`);
      const t3 = performance.now();
      results.toneLite.usOp = {
        attack: +(((t1 - t0) / 200) * 1000).toFixed(1),
        move: +(((t2 - t1) / 200) * 1000).toFixed(1),
        release: +(((t3 - t2) / 200) * 1000).toFixed(1),
      };
      toneBaseline.silence();
      await sleepMs(200);
    }

    // Lease snapshot of the Tone baseline mid-program (before silence)
    const leasesTone = (() => {
      const s = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite: { ...LITE, nativeSynth: false } });
      program(s);
      const rows = s.leases().map((l) => ({ id: l.leaseId, kind: l.kind, stale: l.stale }));
      s.silence();
      s.dispose();
      return rows;
    })();

    // ================= Arm B: live native synth =================
    const nativeSynth = jam.audio.synth;
    {
      const f0 = fSnap();
      const spin0 = spinning();
      program(nativeSynth);
      const midNodes = factoryDelta(f0);
      const spinMid = spinning();
      nativeSynth.silence();
      nativeSynth.releaseAll();
      saturate(nativeSynth);
      nativeSynth.silence();
      await sleepMs(2600);
      const spinEnd = spinning();
      results.native = { nodesPerProgram: midNodes, spinMid: spinMid - spin0, spinAfterRelease: spinEnd - spin0 };
    }
    {
      const t0 = performance.now();
      for (let i = 0; i < 200; i += 1) {
        nativeSynth.attack({ id: `p:${i % 8}`, instrument: 'pad', mode: 'single', x: 0.3 + (i % 5) * 0.1, y: 0.5 });
      }
      const t1 = performance.now();
      for (let i = 0; i < 200; i += 1) {
        nativeSynth.move({ id: `p:${i % 8}`, instrument: 'pad', mode: 'single', x: 0.3 + (i % 7) * 0.08, y: 0.5 });
      }
      const t2 = performance.now();
      for (let i = 0; i < 200; i += 1) nativeSynth.release(`p:${i % 8}`);
      const t3 = performance.now();
      results.native.usOp = {
        attack: +(((t1 - t0) / 200) * 1000).toFixed(1),
        move: +(((t2 - t1) / 200) * 1000).toFixed(1),
        release: +(((t3 - t2) / 200) * 1000).toFixed(1),
      };
      nativeSynth.silence();
      await sleepMs(200);
    }

    const leasesNative = (() => {
      program(nativeSynth);
      const rows = nativeSynth.leases().map((l) => ({ id: l.leaseId, kind: l.kind, stale: l.stale }));
      nativeSynth.silence();
      return rows;
    })();

    // ---- underruns during a ~10 s storm (native rig is the live one) ----
    const stats0 = jam.audio.engine.playbackStats?.() ?? null;
    const t0 = Date.now();
    let k = 0;
    while (Date.now() - t0 < 10000) {
      nativeSynth.attack({ id: `st:${k % 6}`, instrument: ['pad', 'organ', 'kalimba', 'synth'][k % 4], mode: k % 2 ? 'single' : 'chords', x: 0.1 + (k % 9) * 0.09, y: 0.5 });
      if (k % 3 === 0) nativeSynth.move({ id: `st:${k % 6}`, instrument: 'pad', mode: 'chords', x: 0.5 + (k % 5) * 0.07, y: 0.5 });
      if (k % 4 === 0) nativeSynth.release(`st:${(k - 2 + 6) % 6}`);
      k += 1;
      await sleepMs(30);
    }
    nativeSynth.silence();
    const stats1 = jam.audio.engine.playbackStats?.() ?? null;
    results.storm = {
      ops: k,
      underruns: stats0 && stats1 ? stats1.underrunEvents - stats0.underrunEvents : null,
      underrunMs: stats0 && stats1 ? +(stats1.underrunDurationMs - stats0.underrunDurationMs).toFixed(1) : null,
      nativeStats: { ...nativeSynth.nativeStats },
    };

    // ---- lease parity: normalized row sets must be identical ----
    const norm = (rows) => rows.map((r) => `${r.id}:${r.kind}:${r.stale}`).sort();
    results.leaseParity = {
      equal: JSON.stringify(norm(leasesTone)) === JSON.stringify(norm(leasesNative)),
      tone: norm(leasesTone),
      native: norm(leasesNative),
    };

    // Restore prototypes (page hygiene)
    OscillatorNode.prototype.start = oStart;
    OscillatorNode.prototype.stop = oStop;
    raw.createOscillator = cOsc;
    raw.createGain = cGain;
    if (cBiq) raw.createBiquadFilter = cBiq;
    if (cWave) raw.createPeriodicWave = cWave;
    raw.createBufferSource = cBuf;
    toneBaseline.dispose();
    return results;
  });

  console.log(JSON.stringify(out, null, 2));
} finally {
  await browser.close();
}
