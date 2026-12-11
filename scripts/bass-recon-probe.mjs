/**
 * Bass DSP & register verification harness (promoted from Phase-1 recon).
 * Runs against the REAL Tone.js 15.0.4 host page:
 *   T1  Voice candidates construct + render (MonoSynth full / Synth lite).
 *   T2  Retrigger AFTER release tail still sounds (source-rebuild path).
 *   T3  Release-time discontinuity: restart(at) vs none (click metric).
 *   T3b Adjacent-note zero-gap retrigger through the REAL TouchSynth+bus —
 *       step 0 dur 4 → step 4 dur 4, C2→E2, both rigs (regression check for
 *       the restart() removal).
 *   T4  Seg A–E render (the 09-bass-demo.wav recipe): peak/RMS and
 *       <80 / 80–400 / 400–2k / >2k Hz band shares + register check; also
 *       writes a 20.3 s mono 44.1 kHz WAV (--wav).
 *   T5  Native node audit per rig + dispose sweep.
 *
 *   node scripts/bass-recon-probe.mjs [base-url] [--compare=baseline.json]
 *                                        [--wav=out.wav] [--out=report.json]
 *
 * NOTE: the app boot (main.js) is intercepted — its live AudioContext runs at
 * the device rate (48 kHz here) and prior live-context activity was measured
 * detuning subsequent OfflineAudioContext renders by ~44100/48000 in headless
 * Chrome. Sections are also ordered so every Offline render runs BEFORE the
 * live-context constructs (t1c) and audits (t5).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const argv = process.argv.slice(2);
const flag = (name, fallback) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const BASE = argv.find((a) => !a.startsWith('--')) ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = flag('out', path.join(os.tmpdir(), 'bass-recon-phase1.json'));
const WAV = flag('wav', path.join('research-v2', 'bass-after-phase2.wav'));
const COMPARE = flag('compare', null);
const ONLY = flag('only', null)?.split(',') ?? null; // e.g. --only=t3b,t4
const warnings = [];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  protocolTimeout: 240000,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--disable-background-timer-throttling',
  ],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  page.on('console', (msg) => {
    if (['warning', 'error'].includes(msg.type())) warnings.push(`[${msg.type()}] ${msg.text()}`);
  });
  // Keep the app's engine (and its device-rate live AudioContext) from
  // booting — offline renders must be the first contexts this page sees.
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.url().includes('/src/main.js')) req.abort();
    else req.continue();
  });
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js' });
  await page.waitForFunction('typeof Tone !== "undefined"', { timeout: 30000 });

  const report = await page.evaluate(async (ONLY) => {
    const wants = (name) => !ONLY || ONLY.includes(name);
    const Tone = globalThis.Tone;
    const { LITE, createInstrumentBus, createDrumBus, createMasterFx, defaultFxState, defaultLevels } = await import('/src/audio/effects.js');
    const { TouchSynth, midiToFrequency } = await import('/src/audio/synth.js');
    const { DrumMachine } = await import('/src/audio/drums.js');

    const out = { toneVersion: Tone.version };

    /* ------------------------------------------------ node instrumentation */
    const FACTORIES = [
      'createGain', 'createOscillator', 'createBiquadFilter', 'createWaveShaper',
      'createDynamicsCompressor', 'createDelay', 'createConvolver',
      'createConstantSource', 'createBufferSource', 'createStereoPanner',
      'createChannelSplitter', 'createChannelMerger', 'createAnalyser', 'createPanner',
    ];
    const nodeCount = () => Object.fromEntries(FACTORIES.map((f) => [f, window.__nc?.[f] ?? 0]));
    if (!window.__nc) {
      window.__nc = {};
      window.__disposeCalls = 0;
      for (const name of FACTORIES) {
        window.__nc[name] = 0;
        for (const P of [window.AudioContext, window.OfflineAudioContext]) {
          if (!P) continue;
          const orig = P.prototype[name];
          if (!orig) continue;
          P.prototype[name] = function counted(...args) {
            window.__nc[name] += 1;
            return orig.apply(this, args);
          };
        }
      }
      const tDispose = Tone.ToneAudioNode.prototype.dispose;
      Tone.ToneAudioNode.prototype.dispose = function counted(...args) {
        window.__disposeCalls += 1;
        return tDispose.apply(this, args);
      };
    }
    const snap = () => ({ nodes: nodeCount(), toneDispose: window.__disposeCalls });
    const zero = () => {
      for (const k of Object.keys(window.__nc)) window.__nc[k] = 0;
      window.__disposeCalls = 0;
    };
    const delta = (a, b) => {
      const d = { toneDispose: b.toneDispose - a.toneDispose, nodes: {}, total: 0 };
      for (const [k, v] of Object.entries(b.nodes)) {
        const n = v - (a.nodes[k] ?? 0);
        if (n) d.nodes[k] = n;
        d.total += n;
      }
      return d;
    };

    /* -------------------------------------------------------------- maths */
    const db = (v) => +(20 * Math.log10(Math.max(v, 1e-9))).toFixed(1);
    const channelOf = (buffer) => {
      const raw = typeof buffer.get === 'function' ? buffer.get() : buffer;
      return { raw, data: raw.getChannelData(0), sr: raw.sampleRate };
    };
    const windowStats = (data, sr, from, to) => {
      const a = Math.max(0, Math.floor(from * sr));
      const b = Math.min(data.length, Math.floor(to * sr));
      let peak = 0;
      let sum = 0;
      let maxStep = 0;
      let steps = 0;
      for (let i = a + 1; i < b; i += 1) {
        const v = data[i];
        const d = Math.abs(v - data[i - 1]);
        if (d > maxStep) maxStep = d;
        if (d > 0.1) steps += 1;
        const m = Math.abs(v);
        if (m > peak) peak = m;
        sum += v * v;
      }
      return { peak: db(peak), rms: db(Math.sqrt(sum / Math.max(1, b - a))), maxStep: +maxStep.toFixed(4), stepsGt01: steps };
    };
    // Iterative radix-2 FFT for band shares.
    function fft(re, im) {
      const n = re.length;
      for (let i = 1, j = 0; i < n; i += 1) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
          const tr = re[i]; re[i] = re[j]; re[j] = tr;
          const ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
      }
      for (let len = 2; len <= n; len <<= 1) {
        const ang = (-2 * Math.PI) / len;
        const wr = Math.cos(ang);
        const wi = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
          let cr = 1;
          let ci = 0;
          for (let k = 0; k < len / 2; k += 1) {
            const ur = re[i + k];
            const ui = im[i + k];
            const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
            const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
            re[i + k] = ur + vr;
            im[i + k] = ui + vi;
            re[i + k + len / 2] = ur - vr;
            im[i + k + len / 2] = ui - vi;
            const t = cr * wr - ci * wi;
            ci = cr * wi + ci * wr;
            cr = t;
          }
        }
      }
    }
    const bandShares = (data, sr, from, to) => {
      const a = Math.floor(from * sr);
      const b = Math.min(data.length, Math.floor(to * sr));
      let n = 1;
      while (n < b - a) n <<= 1;
      const re = new Float64Array(n);
      const im = new Float64Array(n);
      for (let i = 0; i < b - a; i += 1) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (b - a - 1));
        re[i] = data[a + i] * w;
      }
      fft(re, im);
      const bins = [0, 80, 400, 2000, sr / 2];
      const parts = bins.slice(0, -1).map((lo, i) => {
        const hi = bins[i + 1];
        const k0 = Math.max(1, Math.round((lo * n) / sr));
        const k1 = Math.min(n / 2, Math.round((hi * n) / sr));
        let e = 0;
        for (let k = k0; k < k1; k += 1) e += re[k] * re[k] + im[k] * im[k];
        return e;
      });
      const total = parts.reduce((s, v) => s + v, 0) || 1;
      return parts.map((v) => +((100 * v) / total).toFixed(1));
    };
    const goertzel = (data, sr, from, to, freq) => {
      const a = Math.floor(from * sr);
      const b = Math.min(data.length, Math.floor(to * sr));
      const n = b - a;
      if (n <= 0) return 0;
      const w = (2 * Math.PI * freq * n) / sr / n;
      const cr = 2 * Math.cos(w);
      let s1 = 0;
      let s2 = 0;
      for (let i = a; i < b; i += 1) {
        const s = data[i] + cr * s1 - s2;
        s2 = s1;
        s1 = s;
      }
      return s1 * s1 + s2 * s2 - cr * s1 * s2;
    };

    /* ------------------------------------------------------- T1: API check */
    const BASS_PARTIALS = [1.0, 0.62, 0.42, 0.28, 0.20, 0.14, 0.10, 0.075, 0.055, 0.04, 0.03, 0.02];
    const FULL_OPTS = {
      oscillator: { type: 'custom', partials: BASS_PARTIALS },
      envelope: { attack: 0.014, decay: 0.22, sustain: 0.72, release: 0.18 },
      filter: { type: 'lowpass', rolloff: -12, Q: 1.1 },
      filterEnvelope: { attack: 0.006, decay: 0.11, sustain: 0.25, release: 0.15, baseFrequency: 260, octaves: 1.8 },
      portamento: 0.028,
      volume: -1,
    };
    const LITE_OPTS = {
      oscillator: { type: 'custom', partials: BASS_PARTIALS },
      envelope: { attack: 0.014, decay: 0.22, sustain: 0.72, release: 0.18 },
      portamento: 0.028,
      volume: -1,
    };

    out.t1 = {};

    // Render non-silence + harmonic ladder for each candidate voice (Offline 44.1k mono).
    // `releaseCb` mirrors createMonoVoice.release(): triggerRelease + optional
    // oscillator.restart run INSIDE a transport tick at render time (a setup-time
    // restart on a never-started source is not the shipped call pattern).
    const renderVoice = async (Ctor, opts, plan) => {
      window.__restartError = null;
      const buf = await Tone.Offline(async () => {
        const dest = new Tone.Gain(1).toDestination();
        const s = new Ctor(opts).connect(dest);
        const transport = Tone.getTransport();
        for (const ev of plan) {
          if (ev.attack != null) s.triggerAttack(midiToFrequency(ev.midi ?? 36), ev.attack, ev.vel ?? 0.9);
          if (ev.release != null) s.triggerRelease(ev.release);
          if (ev.releaseCb != null) {
            transport.schedule((t) => {
              s.triggerRelease(t);
              if (ev.restartCb) {
                try {
                  s.oscillator.restart(t);
                } catch (e) {
                  window.__restartError = String(e?.message ?? e);
                }
              }
            }, ev.releaseCb);
          }
        }
        transport.start(0);
      }, plan.at(-1).end ?? 2, 1, 44100);
      const res = channelOf(buf);
      res.restartError = window.__restartError;
      return res;
    };
    const ladder = (data, sr, f0, from, to) => {
      const rows = [];
      for (let k = 1; k <= 13; k += 1) {
        const f = k <= 12 ? f0 * k : f0 * 1.5; // 13th slot: off-grid check freq
        rows.push({ f: +f.toFixed(1), power: +goertzel(data, sr, from, to, f).toExponential(2) });
      }
      return rows;
    };
    const c2 = 36; // C2 midi
    const fC2 = midiToFrequency(c2);
    if (wants('t1') || wants('t1r')) {
    for (const [name, Ctor, opts] of [
      ['MonoSynth', Tone.MonoSynth, FULL_OPTS],
      ['Synth', Tone.Synth, LITE_OPTS],
    ]) {
      const { data, sr } = await renderVoice(Ctor, opts, [{ attack: 0.05, midi: c2, vel: 0.9, release: 1.2, end: 1.8 }]);
      out.t1[`${name}-render`] = {
        ...windowStats(data, sr, 0, 1.8),
        harmonics: ladder(data, sr, fC2, 0.4, 1.0),
      };
    }
    } // wants('t1r') half — renders only

    /* --------------------------------- T2: retrigger after tail, no restart */
    out.t2 = {};
    if (wants('t2')) {
    for (const [name, Ctor, opts] of [
      ['MonoSynth', Tone.MonoSynth, FULL_OPTS],
      ['Synth', Tone.Synth, LITE_OPTS],
      ['Synth-fat-current', Tone.Synth, { oscillator: { type: 'fatsawtooth', count: 2, spread: 12 }, envelope: { attack: 0.01, decay: 0.18, sustain: 0.75, release: 0.28 }, portamento: 0.01, volume: -1 }],
    ]) {
      const { data, sr } = await renderVoice(Ctor, opts, [
        { attack: 0.05, midi: c2, vel: 0.9, release: 0.40 },
        { attack: 0.95, midi: c2, vel: 0.9, release: 1.45, end: 2.0 },
      ]);
      out.t2[name] = {
        firstNote: windowStats(data, sr, 0.10, 0.35),
        retrigger: windowStats(data, sr, 1.00, 1.40),
      };
    }
    } // wants('t2')

    /* ------------------------------------- T3: release-time restart click */
    out.t3 = {};
    if (wants('t3')) {
    for (const [name, Ctor, opts] of [
      ['fat-current', Tone.Synth, { oscillator: { type: 'fatsawtooth', count: 2, spread: 12 }, envelope: { attack: 0.01, decay: 0.18, sustain: 0.75, release: 0.28 }, portamento: 0.01, volume: -1 }],
      ['MonoSynth', Tone.MonoSynth, FULL_OPTS],
    ]) {
      const arms = {};
      for (const restart of [true, false]) {
        const ev = { attack: 0.05, midi: c2, vel: 0.9, releaseCb: 0.40, restartCb: restart, end: 1.6 };
        const res = await renderVoice(Ctor, opts, [ev]);
        arms[restart ? 'with' : 'without'] = res;
        out.t3[`${name}${restart ? '+restart' : '-restart'}`] = {
          atRelease: windowStats(res.data, res.sr, 0.398, 0.48),
          tail: windowStats(res.data, res.sr, 0.40, 1.2),
          restartError: res.restartError,
        };
      }
      // Sample-wise diff between the two arms — a true no-op restart must diff to zero.
      const a = arms.with.data;
      const b = arms.without.data;
      let maxDiff = 0;
      let diffAt = -1;
      let diffSamples = 0;
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i += 1) {
        const d = Math.abs(a[i] - b[i]);
        if (d > maxDiff) {
          maxDiff = d;
          diffAt = i;
        }
        if (d > 1e-4) diffSamples += 1;
      }
      out.t3[`${name}-diff`] = { maxDiff: +maxDiff.toFixed(4), diffAtSec: +(diffAt / arms.with.sr).toFixed(4), diffSamples };
    }
    } // wants('t3')

    /* -------------------- T3b: adjacent zero-gap retrigger, real voice path */
    // Step 0 dur 4 → step 4 dur 4 with zero gap — the production release/attack
    // ordering (release event precedes attack at the same tick) after the
    // restart() removal. Both rigs: Full→MonoSynth, Lite→Synth.
    out.t3b = {};
    if (wants('t3b')) {
    for (const [name, lite] of [['full', null], ['lite', LITE]]) {
      let diag = null;
      const bufAdj = await Tone.Offline(async () => {
        diag = {
          ctxSR: Tone.getContext().rawContext.sampleRate,
          ctxCtor: Tone.getContext().rawContext?.constructor?.name,
          destSR: Tone.getDestination()?.context?.rawContext?.sampleRate,
        };
        const bus = createInstrumentBus(Tone, lite);
        await bus.ready;
        bus.mix.toDestination();
        const engine = { tone: Tone };
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite });
        bus.setLevel('bass', 0.8);
        const fx = defaultFxState();
        for (const [id, amount] of Object.entries(fx.bass)) bus.setEffect('bass', id, amount);
        const transport = Tone.getTransport();
        transport.bpm.value = 120;
        transport.schedule((t) => synth.attack({ id: 'b1', instrument: 'bass', midi: 36, y: 0.5, mode: 'single', time: t, until: 0.55 }), 0.05);
        transport.schedule((t) => synth.release('b1', t), 0.55);
        transport.schedule((t) => synth.attack({ id: 'b2', instrument: 'bass', midi: 40, y: 0.5, mode: 'single', time: t, until: 1.15 }), 0.55);
        transport.schedule((t) => synth.release('b2', t), 1.15);
        transport.start(0);
      }, 1.7, 1, 44100);
      const { data: adj, sr: adjSr } = channelOf(bufAdj);
      out.t3b[name] = {
        diag,
        noteA: { ...windowStats(adj, adjSr, 0.1, 0.5), f65_C2: +goertzel(adj, adjSr, 0.15, 0.5, 65.4).toExponential(2) },
        noteB: { ...windowStats(adj, adjSr, 0.62, 1.1), f82_E2: +goertzel(adj, adjSr, 0.65, 1.1, 82.4).toExponential(2) },
        boundary: windowStats(adj, adjSr, 0.53, 0.62),
      };
    }
    } // wants('t3b')

    /* ----------------------------------------- T4: baseline Seg A–E render */
    const STEP = 60 / 120 / 4; // 16th @120 BPM = 0.125 s
    // Same line as the Phase-1 baseline but raised an octave — bass now homes
    // at C2 (defaultOctaves -1), so the register check should see 65.4 Hz
    // dominant over 32.7 Hz.
    const LINE = [
      { step: 0, midi: 36, dur: 4 }, { step: 4, midi: 36, dur: 4 },
      { step: 8, midi: 41, dur: 2 }, { step: 10, midi: 36, dur: 2 }, { step: 12, midi: 36, dur: 4 },
      { step: 16, midi: 43, dur: 4 }, { step: 20, midi: 43, dur: 4 },
      { step: 24, midi: 48, dur: 2 }, { step: 26, midi: 43, dur: 2 }, { step: 28, midi: 43, dur: 4 },
    ];
    const SEG = {
      A: { at: 0.0, to: 3.9 },
      B: { at: 4.1, to: 8.0 },
      C: { at: 8.2, to: 12.1 },
      D: { at: 12.3, to: 16.2 },
      E: { at: 16.4, to: 20.3 },
    };
    out.t4 = { segments: {}, register: {} };
    if (wants('t4')) {
    const buf = await Tone.Offline(async () => {
      const limiter = new Tone.Limiter(-2).toDestination();
      const compressor = new Tone.Compressor({ threshold: -16, ratio: 2.2, attack: 0.012, release: 0.22, knee: 8 });
      const masterFx = createMasterFx(Tone, 120);
      compressor.connect(masterFx.input);
      masterFx.output.connect(limiter);
      const master = new Tone.Gain(0.78).connect(compressor);
      const bus = createInstrumentBus(Tone, null);
      const drumsFx = createDrumBus(Tone, null);
      await Promise.all([bus.ready, drumsFx.ready]);
      bus.mix.connect(master);
      drumsFx.output.connect(master);
      const engine = { tone: Tone };
      const drums = new DrumMachine(engine, { pattern: {} });
      drums.output.connect(drumsFx.input);
      drums.setLength(16);
      // Drums run the whole render but stay muted until Seg E — sequence.start(0)
      // mid-render would schedule at a past transport tick and throw.
      drumsFx.setAudible(false);
      for (const [track, steps] of Object.entries({ kick: [0, 3, 10], snare: [4, 12], hat: [2, 6, 8, 10, 14], clap: [4] })) {
        for (const step of steps) drums.setStep(track, step, true);
      }
      await drums.loadKit('kit1').catch(() => null);
      const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major' });
      const fx = defaultFxState();
      for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth']) {
        bus.setLevel(instrument, 0.8);
        for (const [id, amount] of Object.entries(fx[instrument])) bus.setEffect(instrument, id, amount);
      }
      for (const [id, amount] of Object.entries(fx.drums)) drumsFx.setEffect(id, amount);
      const levels = defaultLevels();

      const transport = Tone.getTransport();
      transport.bpm.value = 120;
      // Tone 15 transport asserts monotonically increasing schedule times —
      // everything goes into one sorted list.
      const events = [];
      const at = (t, fn) => events.push({ t, fn });
      for (const [seg, { at: segAt }] of Object.entries(SEG)) {
        for (const [i, note] of LINE.entries()) {
          const id = `seg${seg}-${i}`;
          const tOn = segAt + note.step * STEP;
          const tOff = segAt + (note.step + note.dur) * STEP;
          at(tOn, (t) => synth.attack({ id, instrument: 'bass', midi: note.midi, y: 0.5, mode: 'single', time: t, until: tOff }));
          at(tOff, (t) => synth.release(id, t));
        }
      }
      // Per-segment chain variants, mirroring research-v2/03.
      at(SEG.B.at, () => bus.setEffect('bass', 'drive', 0.5));
      at(SEG.C.at, () => bus.setEffect('bass', 'drive', 0));
      at(SEG.C.at, () => bus.setEffect('bass', 'cutoff', 0));
      at(SEG.D.at, () => bus.setEffect('bass', 'cutoff', fx.bass.cutoff));
      at(SEG.D.at, () => bus.setLite(true));
      at(SEG.E.at, () => bus.setLite(false));
      // Seg E mix: pad chords over the implied C|F|G|C spans + Break drums,
      // all at defaultLevels().
      for (const [instrument, level] of Object.entries(levels)) at(SEG.E.at, () => bus.setLevel(instrument, level));
      const CHORDS = [
        { step: 0, degree: 0 }, { step: 8, degree: 3 }, { step: 16, degree: 4 }, { step: 24, degree: 7 },
      ];
      for (const [i, ch] of CHORDS.entries()) {
        const id = `padE-${i}`;
        const tOn = SEG.E.at + ch.step * STEP;
        const tOff = SEG.E.at + (i + 1 < CHORDS.length ? CHORDS[i + 1].step : 32) * STEP;
        at(tOn, (t) => synth.attack({ id, instrument: 'pad', degree: ch.degree, y: 0.1, mode: 'chords', time: t }));
        at(tOff, (t) => synth.release(id, t));
      }
      at(SEG.E.at, () => drumsFx.setAudible(true));
      for (const ev of events.sort((a, b) => a.t - b.t)) transport.schedule(ev.fn, ev.t);
      drums.start();
      transport.start(0);
    }, 20.6, 1, 44100);
    const { data: mix, sr } = channelOf(buf);
    for (const [seg, { at, to }] of Object.entries(SEG)) {
      out.t4.segments[seg] = { ...windowStats(mix, sr, at, to), bands: bandShares(mix, sr, at, to) };
    }
    // Register check on the C2 steps of seg A (steps 0–7 → 0–1.0 s).
    for (const f of [32.7, 49.0, 65.4, 98.0, 130.8]) {
      out.t4.register[`${f}Hz`] = +goertzel(mix, sr, 0.05, 1.0, f).toExponential(2);
    }
    // WAV for listening — same format as research-v2/09-bass-demo.wav
    // (RIFF, mono 44.1 kHz, 16-bit PCM, trimmed to 20.3 s).
    const wavN = Math.min(mix.length, Math.floor(20.3 * sr));
    const wav = new Uint8Array(44 + wavN * 2);
    const dv = new DataView(wav.buffer);
    const w16 = (o, v) => dv.setUint16(o, v, true);
    const w32 = (o, v) => dv.setUint32(o, v, true);
    wav.set([82, 73, 70, 70], 0); w32(4, 36 + wavN * 2); wav.set([87, 65, 86, 69], 8);
    wav.set([102, 109, 116, 32], 12); w32(16, 16); w16(20, 1); w16(22, 1);
    w32(24, sr); w32(28, sr * 2); w16(32, 2); w16(34, 16);
    wav.set([100, 97, 116, 97], 36); w32(40, wavN * 2);
    for (let i = 0; i < wavN; i += 1) {
      const s = Number.isFinite(mix[i]) ? Math.max(-1, Math.min(1, mix[i])) : 0;
      dv.setInt16(44 + i * 2, Math.round(s * 32767), true);
    }
    let bin = '';
    for (let i = 0; i < wav.length; i += 0x8000) bin += String.fromCharCode(...wav.subarray(i, i + 0x8000));
    out.t4.wav64 = btoa(bin);
    } // wants('t4')

    /* ------------- T1c: live-context API check — AFTER every Offline render.
     * Constructing+disposing on the device-rate live context was measured to
     * detune the next OfflineAudioContext (~44100/48000); it runs last so the
     * renders above are never downstream of it. */
    if (wants('t1') || wants('t1c')) {
    const t1cFilter = ONLY?.find((a) => a.startsWith('t1c:'))?.slice(4);
    // Introspection on the live context (construction must not throw/warn).
    for (const [name, Ctor, opts] of [
      ['MonoSynth', Tone.MonoSynth, FULL_OPTS],
      ['Synth', Tone.Synth, LITE_OPTS],
      ['Synth-fat-current', Tone.Synth, { oscillator: { type: 'fatsawtooth', count: 2, spread: 12 } }],
    ]) {
      if (t1cFilter && !t1cFilter.split('|').includes(name)) continue;
      try {
        const s = new Ctor(opts);
        out.t1[name] = {
          ok: true,
          oscType: s.oscillator?.type,
          partials: s.oscillator?.partials?.length ?? null,
          oscCtor: s.oscillator?.constructor?.name,
          hasRestart: typeof s.oscillator?.restart,
          hasFilter: Boolean(s.filter),
          filterRolloff: s.filter?.rolloff,
          filterQ: s.filter?.Q?.value,
          hasFilterEnv: Boolean(s.filterEnvelope),
          portamento: s.portamento,
        };
        if (!ONLY?.includes('t1c-keep')) s.dispose();
      } catch (e) {
        out.t1[name] = { ok: false, error: String(e?.message ?? e) };
      }
    }
    out.t1.waveShaper = (!t1cFilter || t1cFilter.split('|').includes('waveShaper')) && (() => {
      try {
        const w = new Tone.WaveShaper([0, 1], 1024);
        const res = { ok: true, oversample: w.oversample, hasCurve: Boolean(w.curve) };
        if (!ONLY?.includes('t1c-keep')) w.dispose();
        return res;
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
    })();
    } // wants('t1c') half — constructs only

    /* ------------------------------------------- T5: node + dispose audit */
    out.t5 = {};
    if (wants('t5')) {
    const audit = async (tag, build) => {
      zero();
      const a = snap();
      const built = await build();
      const b = snap();
      const created = delta(a, b);
      const c = snap();
      try {
        built?.dispose?.();
      } catch (e) {
        created.disposeError = String(e?.message ?? e);
      }
      const d = snap();
      return { created, disposeCalls: d.toneDispose - c.toneDispose };
    };
    out.t5.busFull = await audit('bus-full', async () => {
      const bus = createInstrumentBus(Tone, null);
      await bus.ready;
      return bus;
    });
    out.t5.busLite = await audit('bus-lite', async () => {
      const bus = createInstrumentBus(Tone, LITE);
      await bus.ready;
      return bus;
    });
    for (const [name, Ctor, opts] of [
      ['voice-fat-current', Tone.Synth, { oscillator: { type: 'fatsawtooth', count: 2, spread: 12 }, envelope: { attack: 0.01, decay: 0.18, sustain: 0.75, release: 0.28 }, portamento: 0.01, volume: -1 }],
      ['voice-fat-lite1', Tone.Synth, { oscillator: { type: 'fatsawtooth', count: 1, spread: 12 }, envelope: { attack: 0.01, decay: 0.18, sustain: 0.75, release: 0.28 }, portamento: 0.01, volume: -1 }],
      ['voice-mono-full', Tone.MonoSynth, FULL_OPTS],
      ['voice-synth-lite', Tone.Synth, LITE_OPTS],
      ['fx-distortion', Tone.Distortion, { distortion: 0.4, wet: 1, oversample: '2x' }],
      ['fx-waveshaper', Tone.WaveShaper, [(x) => x, 1024]],
      ['fx-filter-lp', Tone.Filter, { type: 'lowpass', frequency: 631, Q: 0.85, rolloff: -12 }],
      ['fx-biquad-tone', Tone.BiquadFilter, { type: 'lowpass', frequency: 631, Q: 0.85 }],
    ]) {
      out.t5[name] = await audit(name, () => new Ctor(...(Array.isArray(opts) ? opts : [opts])));
    }
    // Raw native biquad — what the two static highpasses cost (dispose is a
    // tracked disconnect shim, so no dispose calls is expected).
    out.t5['fx-biquad-raw'] = await audit('fx-biquad-raw', () => Tone.getContext().rawContext.createBiquadFilter());
    } // wants('t5')

    out.warnings = null; // filled outside evaluate
    return out;
  }, ONLY);

  report.warnings = warnings;
  const wav64 = report.t4?.wav64;
  if (report.t4) delete report.t4.wav64;
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  if (wav64) {
    writeFileSync(WAV, Buffer.from(wav64, 'base64'));
    console.log('wav saved →', WAV);
  }
  console.log(JSON.stringify(report, null, 2));
  console.log('saved →', OUT);

  if (COMPARE) {
    const base = JSON.parse(readFileSync(COMPARE, 'utf8'));
    console.log(`\n=== diff vs ${COMPARE} ===`);
    for (const seg of Object.keys(report.t4?.segments ?? {})) {
      const b = base.t4?.segments?.[seg];
      const a = report.t4.segments[seg];
      if (!b || !a) continue;
      const bands = a.bands.map((v, i) => `${(v - (b.bands[i] ?? 0)).toFixed(1)}`).join('/');
      console.log(`seg ${seg}: peak ${b.peak}→${a.peak} (${(a.peak - b.peak).toFixed(1)}) rms ${b.rms}→${a.rms} (${(a.rms - b.rms).toFixed(1)}) bands [${b.bands}]→[${a.bands}] (Δ ${bands})`);
    }
    for (const f of Object.keys(report.t4?.register ?? {})) {
      const b = base.t4?.register?.[f];
      const a = report.t4.register[f];
      if (b == null || a == null) continue;
      console.log(`register ${f}: ${b}→${a} (×${(a / b).toFixed(2)})`);
    }
    for (const k of Object.keys(report.t5 ?? {})) {
      const b = base.t5?.[k];
      const a = report.t5[k];
      if (!b || !a) continue;
      console.log(`nodes ${k}: ${b.created?.total}→${a.created?.total} (dispose ${b.disposeCalls}→${a.disposeCalls})`);
    }
  }
} finally {
  await browser.close();
}
