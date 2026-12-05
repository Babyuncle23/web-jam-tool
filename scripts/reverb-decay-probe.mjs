/**
 * Reverb tail-cost probe — phase-1 measurement for the chat-8 Full-rig
 * offload (variant Б). A ConvolverNode's render cost scales with the IR
 * length. This pre-bakes one exponentially decaying noise IR per decay
 * value (generation is a one-time app-start cost, kept out of the timing),
 * then times native OfflineAudioContext renders of `ConvolverNode` fed
 * continuous noise at 48 kHz — the steady-state audio-thread bill the
 * send reverbs hand the Full rig.
 *
 * Usage: node scripts/reverb-decay-probe.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const REPS = 7;
const DECAYS = [5.5, 2.9, 1.8, 1.3];
const RENDER_S = 4;
const RATE = 48000;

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

  const rows = await page.evaluate(async (decays, renderS, rate, reps) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

    /** White-noise stereo buffer of `seconds`, flat (IR decays in the buffer). */
    function noiseBuffer(ctx, seconds) {
      const buffer = ctx.createBuffer(2, Math.ceil(seconds * ctx.sampleRate), ctx.sampleRate);
      for (let ch = 0; ch < 2; ch += 1) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
      }
      return buffer;
    }

    /** Exponential-decay stereo noise IR, like Tone.Reverb.generate produces. */
    async function impulse(decay) {
      const off = new OfflineAudioContext(2, Math.ceil(decay * rate), rate);
      const src = off.createBufferSource();
      src.buffer = noiseBuffer(off, decay);
      const env = off.createGain();
      env.gain.setValueAtTime(1, 0);
      env.gain.setTargetAtTime(0, 0, decay / 5); // ~-43 dB at the tail end
      src.connect(env);
      env.connect(off.destination);
      src.start(0);
      return off.startRendering();
    }

    /** Steady-state render bill for one convolver carrying `ir`. */
    async function renderCost(ir, seconds) {
      const t0 = performance.now();
      const off = new OfflineAudioContext(2, Math.ceil(seconds * rate), rate);
      const conv = off.createConvolver();
      conv.buffer = ir;
      const src = off.createBufferSource();
      src.buffer = noiseBuffer(off, seconds);
      src.loop = true;
      src.connect(conv);
      conv.connect(off.destination);
      src.start(0);
      await off.startRendering();
      return Math.round(performance.now() - t0);
    }

    const irs = new Map();
    for (const decay of decays) irs.set(decay, await impulse(decay));
    // Baseline: same graph, a GainNode where the convolver sat — isolates
    // the source/context overhead from the convolution itself.
    const unit = irs.get(decays[decays.length - 1]).constructor;
    const flat = await impulse(0.001); // convolver with a near-empty IR ≈ pass-through cost floor
    const out = [];
    for (const rep of Array.from({ length: reps })) {
      const row = { rep };
      row.gain = await renderCost(flat, renderS);
      for (const decay of decays) row[`d${decay}`] = await renderCost(irs.get(decay), renderS);
      out.push(row);
    }
    return { rows: out, medians: { gain: median(out.map((r) => r.gain)), ...Object.fromEntries(decays.map((d) => [d, median(out.map((r) => r[`d${d}`]))])) } };
  }, DECAYS, RENDER_S, RATE, REPS);

  for (const row of rows.rows) {
    console.log(`rep: gain=${row.gain}ms  ${DECAYS.map((d) => `${d}s=${row[`d${d}`]}ms`).join('  ')}`);
  }
  const m = rows.medians;
  console.log(`median: gain=${m.gain}ms  ${DECAYS.map((d) => `${d}s=${m[d]}ms`).join('  ')}`);
  const net = (d) => m[d] - m.gain;
  console.log(`convolution cost above pass-through: ${DECAYS.map((d) => `${d}s≈${net(d)}ms`).join('  ')}  (per node, ${RENDER_S}s render @ ${RATE} Hz)`);
  console.log(`two sends now: hall5.5+room1.8 ≈ ${net(5.5) + net(1.8)}ms → hall2.9+room1.3 ≈ ${net(2.9) + net(1.3)}ms (saves ≈ ${net(5.5) + net(1.8) - net(2.9) - net(1.3)}ms)`);
} finally {
  await browser.close();
}
