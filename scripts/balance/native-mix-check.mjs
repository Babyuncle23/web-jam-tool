/**
 * Native-vs-Tone loudness calibration for the Hard-Lite synth swap.
 *
 * Renders an identical note program offline through the REAL lite instrument
 * bus and the REAL lite master chain (master 0.78 → preGain 1.15 → masterFx
 * lite → soft-clip shaper), once with the Tone pools (LITE minus
 * nativeSynth) and once with the native pools (full LITE). Prints peak/RMS
 * deltas per instrument plus the full-mix delta — iterate PROFILES.gain in
 * src/audio/native-synth.js until |Δrms| ≤ ±1.0 dB.
 *
 * Usage: node scripts/balance/native-mix-check.mjs [base-url]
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
    const { LITE, createInstrumentBus, createMasterFx } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');
    const { softClipCurve, LITE_PRE_GAIN, DEFAULT_MASTER_GAIN } = await import('/src/audio/engine.js');
    const engine = { tone: Tone };
    /** The same lite bus graph for both arms — only the voices differ. */
    const TONE_LITE = { ...LITE, nativeSynth: false };

    const stats = (buffer, from = 0, to = Infinity) => {
      const raw = typeof buffer.get === 'function' ? buffer.get() : buffer;
      const sr = raw.sampleRate;
      const a = Math.floor(from * sr);
      const b = Math.min(raw.length, to === Infinity ? raw.length : Math.floor(to * sr));
      let peak = 0;
      let sum = 0;
      for (let ch = 0; ch < raw.numberOfChannels; ch += 1) {
        const data = raw.getChannelData(ch);
        for (let i = a; i < b; i += 1) {
          const v = data[i];
          const m = Math.abs(v);
          if (m > peak) peak = m;
          sum += v * v;
        }
      }
      const frames = Math.max(1, b - a) * raw.numberOfChannels;
      const db = (v) => +(20 * Math.log10(Math.max(v, 1e-9))).toFixed(2);
      return { peak: db(peak), rms: db(Math.sqrt(sum / frames)) };
    };

    /** The hard-lite master chain exactly as engine.js builds it:
     * master(0.78) → preGain(1.15) → masterFx(lite) → WaveShaper → dest. */
    /** Each column builds the bus its own engine flags would produce —
     * TONE_LITE (nativeSynth:false) is the Tone-voices-on-lean-rig tier,
     * which is exactly where the bus's dry-pad compensation applies. */
    const liteChain = async (lite) => {
      const dest = new Tone.Gain(1).toDestination();
      const limiter = new Tone.WaveShaper(softClipCurve, 2048).connect(dest);
      limiter.oversample = 'none';
      const masterFx = createMasterFx(Tone, 96, lite);
      masterFx.output.connect(limiter);
      const preGain = new Tone.Gain(LITE_PRE_GAIN).connect(masterFx.input);
      const master = new Tone.Gain(DEFAULT_MASTER_GAIN).connect(preGain);
      const bus = createInstrumentBus(Tone, lite);
      await bus.ready;
      bus.mix.connect(master);
      return bus;
    };

    const renderInstrument = async (instrument, lite, mode = 'single') =>
      stats(await Tone.Offline(async () => {
        const bus = await liteChain(lite);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite });
        const transport = Tone.getTransport();
        transport.schedule((time) => synth.attack({ id: 't', instrument, x: 0.5, y: mode === 'chords' ? 0.1 : 0.5, mode, time }), 0.05);
        transport.schedule((time) => synth.release('t', time), 0.9);
        transport.start(0);
      }, 3.0));

    const renderMix = async (lite) =>
      stats(await Tone.Offline(async () => {
        const bus = await liteChain(lite);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite });
        const transport = Tone.getTransport();
        for (const [i, instrument] of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808'].entries()) {
          transport.schedule((time) => synth.attack({ id: `t${i}`, instrument, x: 0.3 + i * 0.1, y: 0.5, mode: 'single', time }), 0.1 + i * 0.4);
          transport.schedule((time) => synth.release(`t${i}`, time), 3.6);
        }
        transport.start(0);
      }, 5.0));

    const out = { rows: [] };
    for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
      for (const mode of ['single', 'chords']) {
        const t = await renderInstrument(instrument, TONE_LITE, mode);
        const n = await renderInstrument(instrument, LITE, mode);
        out.rows.push({
          id: `${instrument}:${mode}`,
          tone: t,
          native: n,
          dRms: +(n.rms - t.rms).toFixed(2),
          dPeak: +(n.peak - t.peak).toFixed(2),
        });
      }
    }
    {
      const t = await renderMix(TONE_LITE);
      const n = await renderMix(LITE);
      out.rows.push({ id: 'full-mix', tone: t, native: n, dRms: +(n.rms - t.rms).toFixed(2), dPeak: +(n.peak - t.peak).toFixed(2) });
    }
    return out;
  });

  console.log('instrument            tone(peak/rms)        native(peak/rms)      Δpeak   Δrms');
  for (const row of report.rows) {
    console.log(
      row.id.padEnd(22),
      `${String(row.tone.peak).padStart(6)}/${String(row.tone.rms).padStart(6)}`.padEnd(21),
      `${String(row.native.peak).padStart(6)}/${String(row.native.rms).padStart(6)}`.padEnd(21),
      String(row.dPeak).padStart(6),
      String(row.dRms),
    );
  }
  const worst = report.rows.reduce((m, r) => Math.max(m, Math.abs(r.dRms)), 0);
  const clipped = report.rows.filter((r) => r.native.peak > -0.5);
  console.log(`\nworst |Δrms| = ${worst} dB (target ≤ 1.0)`);
  if (clipped.length) console.log(`peak>−0.5dBFS rows: ${clipped.map((r) => r.id).join(', ')}`);
  process.exitCode = worst <= 1.0 && !clipped.length ? 0 : 1;
} finally {
  await browser.close();
}
