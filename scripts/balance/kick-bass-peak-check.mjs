/**
 * Kick/bass headroom check. Renders the sample kick hit (through the real
 * drum bus) and a held bass chord (through the real instrument bus) as
 * separate stems in Tone.Offline, then measures:
 *   - the kick stem peak alone (readability floor: must stay >= -8.5 dBFS),
 *   - the worst-case coincidence peak  max|kick + bass|  vs the limiter's
 *     -2 dBFS knee (the kick+bass clip that commit 3b3834e fixed).
 *
 * Usage: node scripts/balance/kick-bass-peak-check.mjs [base-url]
 * Exit code 0 = pass, 1 = failures.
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

  const stems = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { DrumMachine } = await import('/src/audio/drums.js');
    const { createInstrumentBus, createDrumBus } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');
    const engine = { tone: Tone };

    const kickBuf = await Tone.Offline(async () => {
      const dest = new Tone.Gain(1).toDestination();
      const drumsFx = createDrumBus(Tone);
      await drumsFx.ready;
      drumsFx.output.connect(dest);
      const drums = new DrumMachine(engine, { pattern: {} });
      drums.output.connect(drumsFx.input);
      await drums.loadKit('kit1');
      drums.setStep('kick', 0, true);
      drums.start();
      Tone.getTransport().start(0);
    }, 1.0);

    const bassBuf = await Tone.Offline(async () => {
      const dest = new Tone.Gain(1).toDestination();
      const bus = createInstrumentBus(Tone);
      await bus.ready;
      bus.mix.connect(dest);
      bus.setLevel('bass', 0.88);
      const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major' });
      Tone.getTransport().schedule((t) => synth.attack({ id: 'b', instrument: 'bass', x: 0.5, y: 0.5, mode: 'chords', time: t }), 0.05);
      Tone.getTransport().schedule((t) => synth.release('b', t), 0.8);
      Tone.getTransport().start(0);
    }, 1.0);

    return {
      kick: Array.from(kickBuf.get().getChannelData(0)),
      bass: Array.from(bassBuf.get().getChannelData(0)),
      sr: kickBuf.get().sampleRate,
    };
  });

  const db = (v) => +(20 * Math.log10(Math.max(v, 1e-9))).toFixed(2);
  const { kick, bass, sr } = stems;
  const len = Math.min(kick.length, bass.length, Math.floor(0.6 * sr));

  let kickPeak = 0;
  let bassPeak = 0;
  let coinPeak = 0;
  let coinAt = 0;
  for (let i = 0; i < len; i += 1) {
    const ka = Math.abs(kick[i]);
    const ba = Math.abs(bass[i]);
    if (ka > kickPeak) kickPeak = ka;
    if (ba > bassPeak) bassPeak = ba;
    const m = Math.abs(kick[i] + bass[i]);
    if (m > coinPeak) { coinPeak = m; coinAt = i; }
  }
  const kneeLin = Math.pow(10, -2 / 20);
  console.log(`kick stem peak:    ${db(kickPeak)} dBFS`);
  console.log(`bass stem peak:    ${db(bassPeak)} dBFS`);
  console.log(`coincidence peak:  ${db(coinPeak)} dBFS @${(coinAt / sr).toFixed(3)}s = ${((coinPeak / kneeLin) * 100).toFixed(0)}% of -2 dBFS knee`);

  check(db(kickPeak) >= -8.5, `kick:sample peak ${db(kickPeak)} >= -8.5 dBFS`);
  check(db(coinPeak) <= -2.0, `kick+bass coincidence ${db(coinPeak)} <= -2.0 dBFS knee`);
} finally {
  await browser.close();
}

console.log(failures ? `\n${failures} FAIL` : '\nall checks passed');
process.exit(failures ? 1 : 0);
