/**
 * Mix balance probe. Opens the host page headless, renders every drum voice
 * (samples and synth fallback) and every instrument solo through the real
 * buses in Tone.Offline, then prints peak/RMS per voice.
 *
 * Usage: node scripts/balance/mix-probe.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 120000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--mute-audio'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('typeof Tone !== "undefined"', { timeout: 20000 });

  const report = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { DrumMachine, TRACKS } = await import('/src/audio/drums.js');
    const { createInstrumentBus, createDrumBus, createMasterFx } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');

    const stats = (buffer, from = 0, to = Infinity) => {
      const raw = typeof buffer.get === 'function' ? buffer.get() : buffer;
      const sr = raw.sampleRate;
      const a = Math.floor(from * sr);
      const b = Math.min(raw.length, to === Infinity ? raw.length : Math.floor(to * sr));
      // one-pole highpass at 3 kHz → "air"; at 1.5 kHz minus air → "presence"
      // (the band the snare crack has to win).
      const alphaOf = (fc) => { const rc = 1 / (2 * Math.PI * fc); const dt = 1 / sr; return dt / (rc + dt); };
      const aAir = alphaOf(3000);
      const aPres = alphaOf(1500);
      // RBJ 2-pole highpass @220 Hz, Q = 1/sqrt(2) → phone-speaker readability
      const w0 = (2 * Math.PI * 220) / sr;
      const cs = Math.cos(w0);
      const al = Math.sin(w0) / (2 * Math.SQRT1_2);
      const hb0 = (1 + cs) / 2 / (1 + al);
      const hb1 = -(1 + cs) / (1 + al);
      const hb2 = hb0;
      const ha1 = (-2 * cs) / (1 + al);
      const ha2 = (1 - al) / (1 + al);
      let peak = 0;
      let sum = 0;
      let hfSum = 0;
      let presSum = 0;
      let phoneSum = 0;
      for (let ch = 0; ch < raw.numberOfChannels; ch += 1) {
        const data = raw.getChannelData(ch);
        let lpAir = 0;
        let lpPres = 0;
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let i = a; i < b; i += 1) {
          const v = data[i];
          lpAir += aAir * (v - lpAir);
          lpPres += aPres * (v - lpPres);
          hfSum += (v - lpAir) * (v - lpAir);
          presSum += (v - lpPres) * (v - lpPres);
          const ph = hb0 * v + hb1 * x1 + hb2 * x2 - ha1 * y1 - ha2 * y2;
          x2 = x1; x1 = v; y2 = y1; y1 = ph;
          phoneSum += ph * ph;
          const m = Math.abs(v);
          if (m > peak) peak = m;
          sum += v * v;
        }
      }
      const frames = Math.max(1, b - a) * raw.numberOfChannels;
      const rms = Math.sqrt(sum / frames);
      const hf = Math.sqrt(hfSum / frames);
      const pres = Math.sqrt(presSum / frames);
      const phone = Math.sqrt(phoneSum / frames);
      const db = (v) => +(20 * Math.log10(Math.max(v, 1e-9))).toFixed(1);
      return { peak: db(peak), rms: db(rms), hf: db(hf), pres: db(pres), phone: db(phone) };
    };

    const render = async (seconds, fn) => stats(await Tone.Offline(fn, seconds));

    const out = { drums: {}, instruments: {} };
    const engine = { tone: Tone };

    for (const track of TRACKS) {
      for (const kind of ['kit1', 'kit2']) {
        const buf = await Tone.Offline(async () => {
          const dest = new Tone.Gain(1).toDestination();
          const drums = new DrumMachine(engine, { pattern: {} });
          drums.output.connect(dest);
          await drums.loadKit(kind);
          drums.setStep(track.id, 0, true);
          drums.start();
          Tone.getTransport().start(0);
        }, 2.2);
        out.drums[`${track.id}:${kind}`] = stats(buf);
        out.drums[`${track.id}:${kind}:hit`] = stats(buf, 0, 0.3);
        out.drums[`${track.id}:${kind}:t50`] = stats(buf, 0, 0.05);
      }
    }

    const instrumentRender = async (instrument, mode) => Tone.Offline(async () => {
      const dest = new Tone.Gain(1).toDestination();
      const bus = createInstrumentBus(Tone);
      await bus.ready;
      bus.mix.connect(dest);
      bus.setLevel(instrument, 0.8);
      const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major' });
      const transport = Tone.getTransport();
      transport.schedule((time) => synth.attack({ id: 't', instrument, x: 0.5, y: mode === 'chords' ? 0.1 : 0.5, mode, time }), 0.05);
      transport.schedule((time) => synth.release('t', time), 0.9);
      transport.start(0);
    }, 1.6);

    for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
      const single = await instrumentRender(instrument, 'single');
      out.instruments[instrument] = stats(single);
      out.instruments[`${instrument}:held`] = stats(single, 0.2, 0.8);
      out.instruments[`${instrument}:chord`] = stats(await instrumentRender(instrument, 'chords'));
    }

    // Full-mix render through the complete master chain: drum preset "break"
    // plus one held chord per instrument at level 0.8, into
    // master 0.78 -> compressor -> masterFx -> limiter(-2).
    out.fullMix = await render(4.5, async () => {
      const { softClipCurve } = await import('/src/audio/engine.js');
      const shaper = new Tone.WaveShaper(softClipCurve, 2048).toDestination();
      shaper.oversample = 'none';
      const compressor = new Tone.Compressor({ threshold: -15, ratio: 2.0, attack: 0.012, release: 0.15, knee: 8 });
      const masterFx = createMasterFx(Tone, 96);
      compressor.connect(masterFx.input);
      masterFx.output.connect(shaper);
      const master = new Tone.Gain(0.78).connect(compressor);
      const bus = createInstrumentBus(Tone);
      const drumsFx = createDrumBus(Tone);
      await Promise.all([bus.ready, drumsFx.ready]);
      bus.mix.connect(master);
      const drums = new DrumMachine(engine);
      drums.output.connect(drumsFx.input);
      drumsFx.output.connect(master);
      await drums.loadKit('kit1');
      for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) bus.setLevel(instrument, 0.8);
      const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major' });
      const transport = Tone.getTransport();
      for (const [i, instrument] of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808'].entries()) {
        transport.schedule((time) => synth.attack({ id: `t${i}`, instrument, x: 0.3 + i * 0.1, y: 0.5, mode: 'single', time }), 0.1 + i * 0.4);
        transport.schedule((time) => synth.release(`t${i}`, time), 3.9);
      }
      drums.start();
      transport.bpm.value = 96;
      transport.start(0);
    });
    return out;
  });

  const line = (name, s) => console.log(name.padEnd(22), `peak=${String(s.peak).padStart(6)}dB  rms=${String(s.rms).padStart(6)}dB  pres=${String(s.pres).padStart(6)}dB  hf=${String(s.hf).padStart(6)}dB`);
  console.log('--- drums ---');
  for (const [k, v] of Object.entries(report.drums)) line(k, v);
  console.log('--- instruments (single note, level 0.8) ---');
  for (const [k, v] of Object.entries(report.instruments)) line(k, v);
  console.log('--- full mix through limiter ---');
  line('fullMix', report.fullMix);
} finally {
  await browser.close();
}
