/**
 * Lite full-mix headroom check. Renders the break pattern + all five
 * instruments through the REAL lite chain up to (but excluding) the
 * soft-clip shaper — master(0.78) → preGain(LITE_PRE_GAIN) → masterFx —
 * taps masterFx.output pre-shaper and reports the true peak plus the
 * share of samples above the -2 dBFS knee.
 *
 * Usage: node scripts/balance/lite-mix-peak-check.mjs [base-url]
 * Exit 0 iff pre-shaper peak <= -1.5 dBFS and over-knee share < 0.1%.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

let failures = 0;
const check = (cond, msg) => {
  if (cond) console.log(`  ok: ${msg}`);
  else {
    failures += 1;
    console.log(`  FAIL: ${msg}`);
  }
};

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

  const res = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { DrumMachine } = await import('/src/audio/drums.js');
    const { createInstrumentBus, createDrumBus, createMasterFx, LITE } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');
    const { LITE_PRE_GAIN, DEFAULT_MASTER_GAIN } = await import('/src/audio/engine.js');
    const engine = { tone: Tone };

    const buf = await Tone.Offline(async () => {
      const dest = new Tone.Gain(1).toDestination();
      const masterFx = createMasterFx(Tone, 96, LITE);
      masterFx.output.connect(dest); // pre-shaper tap
      const preGain = new Tone.Gain(LITE_PRE_GAIN).connect(masterFx.input);
      const master = new Tone.Gain(DEFAULT_MASTER_GAIN).connect(preGain);
      const bus = createInstrumentBus(Tone, LITE);
      const drumsFx = createDrumBus(Tone);
      await Promise.all([bus.ready, drumsFx.ready]);
      bus.mix.connect(master);
      const drums = new DrumMachine(engine);
      drums.output.connect(drumsFx.input);
      drumsFx.output.connect(master);
      await drums.loadKit('kit1');
      for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) bus.setLevel(instrument, 0.88);
      const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite: LITE });
      const transport = Tone.getTransport();
      for (const [i, instrument] of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808'].entries()) {
        transport.schedule((time) => synth.attack({ id: `t${i}`, instrument, x: 0.3 + i * 0.1, y: 0.5, mode: 'single', time }), 0.1 + i * 0.4);
        transport.schedule((time) => synth.release(`t${i}`, time), 3.9);
      }
      drums.start();
      transport.bpm.value = 96;
      transport.start(0);
    }, 4.5);

    const raw = buf.get();
    const data = raw.getChannelData(0);
    const knee = Math.pow(10, -2 / 20);
    let peak = 0;
    let over = 0;
    for (let i = 0; i < data.length; i += 1) {
      const m = Math.abs(data[i]);
      if (m > peak) peak = m;
      if (m > knee) over += 1;
    }
    return {
      peak: +(20 * Math.log10(Math.max(peak, 1e-9))).toFixed(2),
      overPct: +((100 * over) / data.length).toFixed(3),
      overSamples: over,
    };
  });

  console.log(`lite mix pre-shaper: peak ${res.peak} dBFS, over-knee ${res.overPct}% (${res.overSamples} samples)`);
  check(res.peak <= -1.5, `pre-shaper peak ${res.peak} <= -1.5 dBFS`);
  check(res.overPct < 0.1, `over-knee share ${res.overPct}% < 0.1%`);
} finally {
  await browser.close();
}

console.log(failures ? `\n${failures} FAIL` : '\nall checks passed');
process.exit(failures ? 1 : 0);
