/**
 * Regression probe: bass Dist audibility.
 * Measures whether the classic-bass `Dist` effect is audible.
 *
 * Renders C2 (midi 36) and G2 (midi 43) through the REAL instrument bus +
 * TouchSynth mono bass voice inside Tone.Offline, sweeping
 * drive ∈ {0, .5, 1} × cutoff ∈ {0, .62, 1}, and reports per-config
 * peak/RMS/crest plus spectral share >250 Hz and >600 Hz (FFT, dB).
 *
 * Usage: node scripts/balance/bass-dist-check.mjs [base-url]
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

  const rows = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { createInstrumentBus, defaultFxState } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');

    const stats = (buffer) => {
      const raw = typeof buffer.get === 'function' ? buffer.get() : buffer;
      const data = raw.getChannelData(0);
      const sr = raw.sampleRate;
      // Real spectrum: radix-2 FFT over the sustained middle window, then
      // band energy summed above fc. The old one-pole HP proxy was a
      // differentiator dominated by the fundamental's skirt.
      const N = 8192;
      const off = Math.max(0, Math.floor((data.length - N) / 2));
      const re = new Float64Array(N);
      const im = new Float64Array(N);
      for (let i = 0; i < N; i += 1) {
        const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)); // Hann
        re[i] = data[off + i] * win;
      }
      // Bit-reversal permutation (iterative radix-2 DIT FFT).
      for (let i = 1, j = 0; i < N; i += 1) {
        let bit = N >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
          const tr = re[i]; re[i] = re[j]; re[j] = tr;
          const ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
      }
      for (let len = 2; len <= N; len *= 2) {
        const half = len / 2;
        const ang = (-2 * Math.PI) / len;
        for (let i = 0; i < N; i += len) {
          for (let j = 0; j < half; j += 1) {
            const t = ang * j;
            const wr = Math.cos(t);
            const wi = Math.sin(t);
            const xr = re[i + j + half];
            const xi = im[i + j + half];
            re[i + j + half] = re[i + j] - (xr * wr - xi * wi);
            im[i + j + half] = im[i + j] - (xr * wi + xi * wr);
            re[i + j] += xr * wr - xi * wi;
            im[i + j] += xr * wi + xi * wr;
          }
        }
      }
      const mag = new Float64Array(N / 2);
      for (let i = 0; i < mag.length; i += 1) mag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
      const binHz = sr / N;
      const band = (fc) => {
        const from = Math.ceil(fc / binHz);
        let e = 0;
        let total = 0;
        for (let i = 1; i < mag.length; i += 1) {
          const p = mag[i] * mag[i];
          total += p;
          if (i >= from) e += p;
        }
        return Math.sqrt(e / Math.max(total, 1e-9));
      };
      let peak = 0;
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) {
        const m = Math.abs(data[i]);
        if (m > peak) peak = m;
        sum += data[i] * data[i];
      }
      const rms = Math.sqrt(sum / data.length);
      const db = (v) => +(20 * Math.log10(Math.max(v, 1e-9))).toFixed(1);
      return { peak: db(peak), rms: db(rms), crest: +(20 * Math.log10(Math.max(peak / Math.max(rms, 1e-9), 1e-9))).toFixed(1), e250: db(band(250)), e600: db(band(600)) };
    };

    const render = async (midi, drive, cutoff) => {
      const buf = await Tone.Offline(async () => {
        const dest = new Tone.Gain(1).toDestination();
        const bus = createInstrumentBus(Tone, null);
        await bus.ready;
        const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'major' });
        bus.mix.connect(dest);
        bus.setLevel('bass', 0.8);
        bus.setEffect('bass', 'drive', drive);
        bus.setEffect('bass', 'cutoff', cutoff);
        synth.attack({ id: 'b1', instrument: 'bass', midi, mode: 'single', y: 0.6, time: 0.05 });
        synth.release('b1', 0.95);
      }, 1.3);
      return stats(buf);
    };

    const out = [];
    for (const [name, midi] of [['C2', 36], ['G2', 43]]) {
      for (const drive of [0, 0.5, 1]) {
        for (const cutoff of [0.62, 1]) {
          const s = await render(midi, drive, cutoff);
          out.push({ note: name, drive, cutoff, ...s });
        }
      }
    }
    // Diagnosis rows: fully open cutoff isolates the wet path's level.
    for (const drive of [0.5, 1]) out.push({ note: 'C2*', drive, cutoff: 0, ...(await render(36, drive, 0)) });
    return out;
  });

  console.log('bass Dist probe — classic voice, real bus (peak/rms dBFS; >NHz = spectral share, dB)');
  console.log('note  drive cut   peak    rms    crest  >250Hz  >600Hz');
  for (const r of rows) {
    console.log(
      `${r.note.padEnd(5)} ${String(r.drive).padEnd(5)} ${String(r.cutoff).padEnd(5)} ` +
        `${String(r.peak).padStart(6)} ${String(r.rms).padStart(6)} ${String(r.crest).padStart(6)} ` +
        `${String(r.e250).padStart(6)} ${String(r.e600).padStart(6)}`,
    );
  }
} finally {
  await browser.close();
}
