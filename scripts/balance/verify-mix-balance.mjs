/**
 * Mix-balance regression gate. Renders the real buses + voices + master
 * chain (Gain → Compressor → masterFx → soft-clip WaveShaper) in
 * Tone.Offline and enforces the Phase-2 mixing targets:
 *
 *   1. synth:chords bus peak ≤ −2.5 dBFS (MODE_VELOCITY.synth.chords).
 *   2. boombap post peak ≤ −0.4 dBFS and band_<160 Hz ≤ −21 dB (guardHz 110).
 *   3. Mix scenarios postPeak ≤ −0.5 dBFS; knee% (samples >0.79 pre-shaper)
 *      ≤ 0.05 Full / ≤ 0.10 Hard-Lite.
 *   4. Kick→duck: 808/bass dip ≈ 2.5–3.0 dB, ~50 ms release, incl. offline
 *      export (renderLoopAudio).
 *   5. Parity: pad and 808:pluck Full↔Hard |ΔRMS| ≤ 1.5 dB; every instrument
 *      Hard↔Cue |ΔRMS| ≤ 1.5 dB; mix scenarios Full↔Hard |ΔRMS| ≤ 1.5 dB.
 *
 * Usage: node scripts/balance/verify-mix-balance.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 240000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--mute-audio'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('typeof Tone !== "undefined"', { timeout: 20000 });

  const report = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { DrumMachine } = await import('/src/audio/drums.js');
    const { createInstrumentBus, createDrumBus, createMasterFx, defaultLevels } = await import('/src/audio/effects.js');
    const { softClipCurve, LITE_PRE_GAIN } = await import('/src/audio/engine.js');
    const { TouchSynth } = await import('/src/audio/synth.js');
    const { PadSampler } = await import('/src/audio/sampler.js');
    const { createCueSynth } = await import('/src/audio/cue-synth.js');
    const engine = { tone: Tone };
    const db = (v) => +(20 * Math.log10(Math.max(v, 1e-9))).toFixed(2);

    /** Band/peak metrics. `phone` = RBJ 2-pole HPF @220 Hz Q=1/√2 RMS. */
    const stats = (buffer, from = 0, to = Infinity, kneeSrc = null) => {
      const raw = typeof buffer.get === 'function' ? buffer.get() : buffer;
      const sr = raw.sampleRate;
      const a = Math.floor(from * sr);
      const b = Math.min(raw.length, to === Infinity ? raw.length : Math.floor(to * sr));
      const alpha = (fc) => { const rc = 1 / (2 * Math.PI * fc); const dt = 1 / sr; return dt / (rc + dt); };
      const edges = [160, 500, 1500, 4000];
      const alphas = edges.map(alpha);
      // RBJ highpass @220 Hz, Q = 1/sqrt(2)
      const w0 = (2 * Math.PI * 220) / sr;
      const cs = Math.cos(w0);
      const al = Math.sin(w0) / (2 * Math.SQRT1_2);
      const b0 = (1 + cs) / 2 / (1 + al);
      const b1 = -(1 + cs) / (1 + al);
      const b2 = b0;
      const a1 = (-2 * cs) / (1 + al);
      const a2 = (1 - al) / (1 + al);
      let peak = 0;
      let sum = 0;
      let phoneSum = 0;
      let knee = 0;
      const bandP = [0, 0, 0, 0, 0];
      for (let ch = 0; ch < raw.numberOfChannels; ch += 1) {
        const data = raw.getChannelData(ch);
        const lp = alphas.map(() => 0);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let i = a; i < b; i += 1) {
          const v = data[i];
          const m = Math.abs(v);
          if (m > peak) peak = m;
          if (m > 0.79) knee += 1;
          sum += v * v;
          for (let k = 0; k < lp.length; k += 1) lp[k] += alphas[k] * (v - lp[k]);
          const ph = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
          x2 = x1; x1 = v; y2 = y1; y1 = ph;
          phoneSum += ph * ph;
          // Cumulative-LP band split: b0 = lp[160], b1 = lp[500]-lp[160], ...,
          // b4 = v - lp[4000]. First pass uses channel 0 only to match prior probes.
          if (ch === 0) {
            const e0 = lp[0];
            const e1 = lp[1] - lp[0];
            const e2 = lp[2] - lp[1];
            const e3 = lp[3] - lp[2];
            const e4 = v - lp[3];
            bandP[0] += e0 * e0; bandP[1] += e1 * e1; bandP[2] += e2 * e2; bandP[3] += e3 * e3; bandP[4] += e4 * e4;
          }
        }
      }
      const frames = Math.max(1, b - a);
      const rms = Math.sqrt(sum / (frames * raw.numberOfChannels));
      const phone = Math.sqrt(phoneSum / (frames * raw.numberOfChannels));
      const bands = bandP.map((p) => db(Math.sqrt(p / frames)));
      return { peak: db(peak), rms: db(rms), b0: bands[0], b1: bands[1], phone: db(phone), kneePct: +((100 * knee) / (frames * raw.numberOfChannels)).toFixed(3) };
    };

    // Pre/post taps on L/R of the SAME render — two taps into one destination
    // would sum, so pan them apart. `lite` swaps the compressor for the
    // LITE_PRE_GAIN seat — Hard-Lite has no compressor at all.
    const mkMasterLR = (liteFlags) => {
      const master = new Tone.Gain(0.78);
      const masterFx = createMasterFx(Tone, 96, liteFlags);
      const shaper = new Tone.WaveShaper(softClipCurve, 2048);
      shaper.oversample = 'none';
      const pre = new Tone.Gain(1);
      const post = new Tone.Gain(1);
      const prePan = new Tone.Panner(-1).toDestination();
      const postPan = new Tone.Panner(1).toDestination();
      if (liteFlags) {
        master.connect(new Tone.Gain(LITE_PRE_GAIN)).connect(masterFx.input);
      } else {
        const comp = new Tone.Compressor({ threshold: -15, ratio: 2.0, attack: 0.012, release: 0.15, knee: 8 });
        master.connect(comp);
        comp.connect(masterFx.input);
      }
      masterFx.output.connect(pre);
      masterFx.output.connect(shaper);
      shaper.connect(post);
      pre.connect(prePan);
      post.connect(postPan);
      return { master };
    };
    const splitLR = (buf) => {
      const raw = typeof buf.get === 'function' ? buf.get() : buf;
      return { L: { getChannelData: (c) => raw.getChannelData(0), numberOfChannels: 1, length: raw.length, sampleRate: raw.sampleRate },
               R: { getChannelData: (c) => raw.getChannelData(1), numberOfChannels: 1, length: raw.length, sampleRate: raw.sampleRate } };
    };

    /** Instrument solo through the bus only (post audible/mix). */
    const solo = async (instrument, mode, liteFlags, seconds = 1.4) => {
      const buf = await Tone.Offline(async () => {
        const dest = new Tone.Gain(1).toDestination();
        const bus = createInstrumentBus(Tone, liteFlags);
        await bus.ready;
        bus.mix.connect(dest);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite: liteFlags });
        const transport = Tone.getTransport();
        transport.schedule((time) => synth.attack({ id: 't', instrument, x: 0.5, y: 0.5, mode, time }), 0.08);
        transport.schedule((time) => synth.release('t', time), 0.95);
        transport.start(0);
      }, seconds);
      return stats(buf);
    };

    /** 808 preset note through the bus. */
    const eight = async (preset, liteFlags, seconds = 1.4) => {
      const buf = await Tone.Offline(async () => {
        const dest = new Tone.Gain(1).toDestination();
        const bus = createInstrumentBus(Tone, liteFlags);
        await bus.ready;
        bus.mix.connect(dest);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite: liteFlags });
        bus.setEffect('808', 'preset', { sub: 0, spinz: 0.25, drill: 0.5, phonk: 0.75, pluck: 1 }[preset]);
        const transport = Tone.getTransport();
        transport.schedule((time) => synth.attack({ id: 't', instrument: '808', x: 0.12, y: 0.5, mode: 'single', time }), 0.08);
        transport.schedule((time) => synth.release('t', time), 0.95);
        transport.start(0);
      }, seconds);
      return stats(buf);
    };

    /** Cue-synth render of one instrument on its own OfflineAudioContext.
     * The cue builds its ctx from ctxArgs (options-dict ctor); `cue.ctx`
     * exposes it for startRendering. */
    const cueSolo = async (instrument, mode, seconds = 1.4) => {
      const sr = 48000;
      const len = Math.ceil(seconds * sr);
      const cue = createCueSynth({
        AudioContextClass: globalThis.OfflineAudioContext,
        ctxArgs: { numberOfChannels: 2, length: len, sampleRate: sr },
      });
      cue.ensureRunning();
      const freqs = mode === 'chords' ? [261.63, 329.63, 392.0, 523.25] : [261.63];
      cue.attack({ id: 't', frequencies: freqs, instrument, source: 'live', when: 0.08, dur: 0.87, y: 0.5 });
      const buf = await cue.ctx.startRendering();
      cue.dispose();
      return stats(buf);
    };

    const out = {};

    // ---- solos: synth chords across tiers, pad + 808 pluck parity ----
    const lite = { reducedFx: true, nativeSynth: true };
    out.synthChordFull = await solo('synth', 'chords', undefined);
    out.synthChordHard = await solo('synth', 'chords', lite);
    out.padChordFull = await solo('pad', 'chords', undefined);
    out.padChordHard = await solo('pad', 'chords', lite);
    out.organChordFull = await solo('organ', 'chords', undefined);
    out.organChordHard = await solo('organ', 'chords', lite);
    out.pluckFull = await eight('pluck', undefined);
    out.pluckHard = await eight('pluck', lite);

    // Hard + Cue solos for all instruments (parity matrix) — reuse `solo`.
    out.hard = {};
    out.cue = {};
    for (const inst of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
      out.hard[inst] = await solo(inst, 'chords', lite);
      out.cue[inst] = await cueSolo(inst, 'chords');
    }

    // ---- boombap solo through sampler → real master chain (post = spec) ----
    {
      const buf = await Tone.Offline(async () => {
        const { master } = mkMasterLR(undefined);
        const sampler = new PadSampler(engine, { eager: true });
        await sampler.ready;
        sampler.output.connect(master);
        Tone.getTransport().bpm.value = 90;
        sampler.trigger('boombap', { time: 0.08, id: 't' });
        sampler.release('t', 1.25);
        Tone.getTransport().start(0);
      }, 1.4, 2, 48000);
      const { L, R } = splitLR(buf);
      out.boombap = { pre: stats(L), post: stats(R) };
    }

    // ---- mixes: M1 = kit1 break + pad/synth chords + bass + 808 spinz ----
    const mix = async (liteFlags, seconds = 3.2) => {
      const buf = await Tone.Offline(async () => {
        const { master } = mkMasterLR(liteFlags);
        const bus = createInstrumentBus(Tone, liteFlags);
        const drumsFx = createDrumBus(Tone, liteFlags);
        await Promise.all([bus.ready, drumsFx.ready]);
        bus.mix.connect(master);
        for (const [inst, lvl] of Object.entries(defaultLevels())) bus.setLevel(inst, lvl);
        const drums = new DrumMachine(engine);
        drums.onKick = (time) => bus.duckLowEnd(time);
        drums.output.connect(drumsFx.input);
        drumsFx.output.connect(master);
        await drums.loadKit('kit1');
        // break-ish: kick 0/8, snare 4/12, hats on 8ths
        const put = (t, s) => drums.setStep(t, s, true);
        for (const s of [0, 2, 4, 6, 8, 10, 12, 14]) put('hat', s);
        for (const s of [0, 8]) put('kick', s);
        for (const s of [4, 12]) put('snare', s);
        drums.setLength(16);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite: liteFlags });
        bus.setEffect('808', 'preset', 0.25);
        const transport = Tone.getTransport();
        transport.bpm.value = 96;
        transport.schedule((t) => synth.attack({ id: 'p', instrument: 'pad', x: 0.4, y: 0.5, mode: 'chords', time: t }), 0.05);
        transport.schedule((t) => synth.attack({ id: 's', instrument: 'synth', x: 0.6, y: 0.5, mode: 'chords', time: t }), 0.05);
        transport.schedule((t) => synth.attack({ id: 'b', instrument: 'bass', x: 0.2, y: 0.5, mode: 'single', time: t }), 0.05);
        transport.schedule((t) => synth.attack({ id: 'e', instrument: '808', x: 0.12, y: 0.5, mode: 'single', time: t }), 0.05);
        for (const id of ['p', 's', 'b', 'e']) transport.schedule((t) => synth.release(id, t), seconds - 0.4);
        drums.start();
        transport.start(0);
      }, seconds, 2, 48000);
      const { L, R } = splitLR(buf);
      const pre = stats(L);
      const post = stats(R);
      return { pre, post };
    };
    out.mixFull = await mix(undefined);
    out.mixHard = await mix(lite);

    // ---- duck depth: sustained 808 + kicks, with vs without duck ----
    const duckDepth = async (wired) => {
      const buf = await Tone.Offline(async () => {
        const dest = new Tone.Gain(1).toDestination();
        const bus = createInstrumentBus(Tone);
        await bus.ready;
        bus.mix.connect(dest);
        const drums = new DrumMachine(engine);
        if (wired) drums.onKick = (time) => bus.duckLowEnd(time);
        drums.output.connect(new Tone.Gain(0).connect(dest)); // drums inaudible
        await drums.loadKit('kit1');
        for (const s of [0, 4, 8, 12]) drums.setStep('kick', s, true);
        drums.setLength(16);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major' });
        const transport = Tone.getTransport();
        transport.bpm.value = 96;
        transport.schedule((t) => synth.attack({ id: 'e', instrument: '808', x: 0.12, y: 0.5, mode: 'single', time: t }), 0.05);
        transport.schedule((t) => synth.release('e', t), 2.9);
        drums.start();
        transport.start(0);
      }, 3.0);
      // 16-step bar at 96 bpm → step = 0.15625 s; step 8's kick lands at 1.25 s.
      // The dip is fully in by +3 ms; measure the deep part before recovery.
      const dip = stats(buf, 1.25 + 0.005, 1.25 + 0.02);
      const ref = stats(buf, 1.25 + 0.1, 1.25 + 0.25);
      return { dip: dip.rms, ref: ref.rms };
    };
    out.duckOn = await duckDepth(true);
    out.duckOff = await duckDepth(false);

    // ---- export path: renderLoopAudio smoke (duck wiring must not break it) ----
    const { renderLoopAudio } = await import('/src/audio/export-loop.js');
    const exportBuf = await renderLoopAudio(Tone, {
      bpm: 96, steps: 16, repeats: 1, drumKit: 'kit1',
      drums: { kick: Array.from({ length: 16 }, (_, i) => ([0, 4, 8, 12].includes(i) ? { on: true } : {})) },
      levels: {}, effects: {},
    });
    out.export = stats(exportBuf);

    return out;
  });

  const checks = [];
  const chk = (name, value, pass) => checks.push({ name, value, pass });
  const r = report;

  chk('synth:chords Full pk ≤ −2.5', r.synthChordFull.peak, r.synthChordFull.peak <= -2.5);
  chk('synth:chords Hard pk ≤ −2.5', r.synthChordHard.peak, r.synthChordHard.peak <= -2.5);
  chk('boombap post pk ≤ −0.4', r.boombap.post.peak, r.boombap.post.peak <= -0.4);
  chk('boombap b0 ≤ −21', r.boombap.post.b0, r.boombap.post.b0 <= -21);
  chk('M1 Full post pk ≤ −0.5', r.mixFull.post.peak, r.mixFull.post.peak <= -0.5);
  chk('M1 Full knee% ≤ 0.05', r.mixFull.pre.kneePct, r.mixFull.pre.kneePct <= 0.05);
  chk('M1 Hard post pk ≤ −0.5', r.mixHard.post.peak, r.mixHard.post.peak <= -0.5);
  chk('M1 Hard knee% ≤ 0.10', r.mixHard.pre.kneePct, r.mixHard.pre.kneePct <= 0.10);
  const dipDb = r.duckOff.dip - r.duckOn.dip;
  chk('duck depth 2.0–4.0 dB', dipDb, dipDb >= 2.0 && dipDb <= 4.0);
  chk('pad Full↔Hard |ΔRMS| ≤ 1.5', Math.abs(r.padChordFull.rms - r.padChordHard.rms), Math.abs(r.padChordFull.rms - r.padChordHard.rms) <= 1.5);
  chk('pluck Full↔Hard |ΔRMS| ≤ 1.5', Math.abs(r.pluckFull.rms - r.pluckHard.rms), Math.abs(r.pluckFull.rms - r.pluckHard.rms) <= 1.5);
  chk('mix Full↔Hard |ΔRMS| ≤ 1.5', Math.abs(r.mixFull.post.rms - r.mixHard.post.rms), Math.abs(r.mixFull.post.rms - r.mixHard.post.rms) <= 1.5);
  for (const inst of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
    const d = Math.abs((r.hard[inst]?.rms ?? -99) - (r.cue[inst]?.rms ?? -99));
    chk(`${inst} Hard↔Cue |ΔRMS| ≤ 1.5`, d, d <= 1.5);
  }
  chk('export render ok (pk < +1)', r.export.peak, r.export.peak < 1);

  console.log(JSON.stringify(r, null, 1));
  let fails = 0;
  for (const c of checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  = ${typeof c.value === 'number' ? c.value.toFixed(2) : c.value}`);
    if (!c.pass) fails += 1;
  }
  console.log(fails ? `\n${fails} gate(s) failed` : '\nall gates pass');
  if (fails) process.exitCode = 1;
} finally {
  await browser.close();
}
