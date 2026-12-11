#!/usr/bin/env node
/**
 * Reproducible builder for Kit 2's three cymbal micro-samples.
 * Downloads CC0 1.0 recordings from sgossner/VCSL and runs the retro
 * pipeline in the order that keeps a tonal ride clean:
 *   onset trim → mono → source HPF (kills rumble → no intermod)
 *   → envelope leveling (BEFORE quantization — the decaying tail stays
 *     near full scale instead of dying into the lowest LSBs)
 *   → resample 32 kHz → TPDF-dithered quantize (6-bit hats;
 *     µ-law-companded 6-bit for the tonal ride — early-sampler style)
 *   → 4-pole 10.5 kHz LPF STRICTLY AFTER quantization (smooths the steps)
 *   → re-impose the original envelope + exponential VCA tail → −1 dBFS.
 * Re-run: `node scripts/bake-kit2-cymbals.mjs`.
 * Sources + license are documented in samples/kit-2/README.md.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'samples', 'kit-2');
const BASE = 'https://raw.githubusercontent.com/sgossner/VCSL/master';
const SOURCES = {
  hat: {
    url: `${BASE}/Idiophones/Struck%20Idiophones/Hi-Hat%20Cymbal/HiHat_Close_rr1_Mid.wav`,
    maxSeconds: 0.14,
    hpf: 300,
    // Clean 16-bit (no quantization): measured tail SNR ~4.5 dB at q6 —
    // the quantizer WAS the "8-bit crunch". LPF opens to 11.5 kHz to keep
    // the metal alive now that there are no steps to smooth.
    quant: 'clean',
    lpf: 11500,
    // A faint stick tick ~10 ms ahead of the strike crosses −40 dB — trim on
    // −26 dB so the file opens on the actual attack rise.
    threshDb: -26,
  },
  openhat: {
    url: `${BASE}/Idiophones/Struck%20Idiophones/Hi-Hat%20Cymbal/HiHat_HitLoose_rr1_Mid.wav`,
    maxSeconds: 0.45,
    hpf: 300,
    quant: 'q6',
  },
  cowbell: {
    // Track id stays `cowbell`; the file is Kit 2's Ride (see README).
    // bell_fff1: hot bell strike (−6.8 dB source peak, pingy ring, low rumble)
    // — measured far cleaner through quantization than the old stick_f1
    // (tail SNR 5.6 dB vs 0 dB, dead-zone share 67 % vs 99.8 %).
    url: `${BASE}/Idiophones/Struck%20Idiophones/Suspended%20Cymbal%201/susCymb1_hit_bell_fff1.wav`,
    maxSeconds: 0.65,
    hpf: 450,
    quant: 'q8', // 8-bit linear + TPDF — measured cleaner than µ-law-6 on the tail
  },
};

const TARGET_RATE = 32000;
const MU = 255;

/* ---- tiny WAV reader (PCM 8/16/24/32f) ---- */
function readWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off) => String.fromCharCode(view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV');
  let fmt = null;
  let data = null;
  for (let off = 12; off + 8 <= view.byteLength; ) {
    const id = tag(off);
    const size = view.getUint32(off + 4, true);
    if (id === 'fmt ') fmt = { audioFormat: view.getUint16(off + 8, true), channels: view.getUint16(off + 10, true), sampleRate: view.getUint32(off + 12, true), bits: view.getUint16(off + 22, true) };
    if (id === 'data') data = { off: off + 8, size };
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV missing fmt/data');
  const frames = Math.floor(data.size / ((fmt.bits / 8) * fmt.channels));
  const channels = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < fmt.channels; c += 1) {
      const at = data.off + (i * fmt.channels + c) * (fmt.bits / 8);
      let v;
      if (fmt.audioFormat === 3) v = view.getFloat32(at, true);
      else if (fmt.bits === 16) v = view.getInt16(at, true) / 32768;
      else if (fmt.bits === 24) v = (view.getInt32(at & ~3, true) >> ((at & 3) * 8)) / 8388608;
      else if (fmt.bits === 8) v = (view.getUint8(at) - 128) / 128;
      else throw new Error(`bits ${fmt.bits}`);
      channels[c][i] = v;
    }
  }
  return { channels, sampleRate: fmt.sampleRate };
}

function writeWav(data, sampleRate) {
  const bytes = new Uint8Array(44 + data.length * 2);
  const view = new DataView(bytes.buffer);
  const str = (off, s) => [...s].forEach((ch, i) => (bytes[off + i] = ch.charCodeAt(0)));
  str(0, 'RIFF'); view.setUint32(4, 36 + data.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  str(36, 'data'); view.setUint32(40, data.length * 2, true);
  for (let i = 0; i < data.length; i += 1) {
    const v = Math.max(-1, Math.min(1, data[i]));
    view.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return bytes;
}

/* ---- DSP helpers ---- */
function trimOnset(data, sr, { threshDb = -40, maxCutMs = 250, fadeInMs = 0.5 } = {}) {
  let peak = 0;
  for (const s of data) peak = Math.max(peak, Math.abs(s));
  const thresh = peak * Math.pow(10, threshDb / 20);
  let onset = 0;
  for (let i = 0; i < data.length; i += 1) if (Math.abs(data[i]) > thresh) { onset = i; break; }
  const cut = Math.min(onset, Math.round((sr * maxCutMs) / 1000));
  const out = cut ? data.slice(cut) : data.slice();
  const fade = Math.min(out.length, Math.round((sr * fadeInMs) / 1000));
  for (let i = 0; i < fade; i += 1) out[i] *= i / fade;
  return { data: out, cutMs: (cut / sr) * 1000 };
}

// RBJ biquad, in place. kind: 'lowpass' | 'highpass'.
function biquad(data, kind, freq, Q, sr) {
  const w0 = (2 * Math.PI * freq) / sr;
  const alpha = Math.sin(w0) / (2 * Q);
  const c = Math.cos(w0);
  let b0; let b1; let b2;
  if (kind === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; }
  else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
  const a0 = 1 + alpha;
  const a1 = (-2 * c) / a0; const a2 = (1 - alpha) / a0;
  b0 /= a0; b1 /= a0; b2 /= a0;
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  for (let i = 0; i < data.length; i += 1) {
    const x = data[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    data[i] = y;
  }
  return data;
}

function lowpass4(data, freq, sr) { // 4-pole Butterworth = two cascaded biquads
  biquad(data, 'lowpass', freq, 0.5412, sr);
  biquad(data, 'lowpass', freq, 1.3065, sr);
  return data;
}

function resample(data, from, to) {
  if (from === to) return data.slice();
  const n = Math.max(1, Math.round((data.length * to) / from));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const pos = (i * from) / to;
    const a = Math.floor(pos);
    const b = Math.min(data.length - 1, a + 1);
    const k = pos - a;
    out[i] = data[a] * (1 - k) + data[b] * k;
  }
  return out;
}

// Peak follower: attack ~2 ms, release ~60 ms. Returns the smooth envelope.
function envelope(data, sr, attackMs = 2, releaseMs = 60) {
  const aA = 1 - Math.exp(-1 / (sr * attackMs * 0.001));
  const aR = Math.exp(-1 / (sr * releaseMs * 0.001));
  const env = new Float32Array(data.length);
  let e = 0;
  for (let i = 0; i < data.length; i += 1) {
    const x = Math.abs(data[i]);
    e = x > e ? e + (x - e) * aA : e * aR;
    env[i] = e;
  }
  return env;
}

/* ---- quantization modes (all take TPDF dither) ---- */
// TPDF: triangular distribution spanning ±1 LSB — decorrelates error.
const tpdf = (step) => (Math.random() - Math.random()) * step;

function quantizeLinear(data, bits) {
  const steps = 1 << (bits - 1); // per unit of |x|
  const step = 1 / steps;
  for (let i = 0; i < data.length; i += 1) {
    const v = Math.max(-1, Math.min(1 - step, data[i] + tpdf(step)));
    data[i] = Math.round(v * steps) / steps;
  }
  return data;
}

function quantizeMuLaw(data, bits) {
  const levels = 1 << bits; // quantizer output levels over the companded range
  const step = 2 / levels;
  const enc = (x) => Math.sign(x) * Math.log(1 + MU * Math.abs(x)) / Math.log(1 + MU);
  const dec = (y) => Math.sign(y) * (Math.pow(1 + MU, Math.abs(y)) - 1) / MU;
  for (let i = 0; i < data.length; i += 1) {
    let y = enc(Math.max(-1, Math.min(1, data[i]))) + tpdf(step);
    y = Math.max(-1, Math.min(1, y));
    data[i] = dec((Math.round(y / step) * step));
  }
  return data;
}

/**
 * Full retro pipeline. Also returns a quantization-free reference and
 * quality metrics (clipped samples, tail SNR vs reference, dead-zone share).
 */
function pipeline(stereo, srcRate, { maxSeconds, hpf, quant, threshDb, lpf = 10500 }) {
  const mono = new Float32Array(stereo.channels[0].length);
  const nCh = stereo.channels.length;
  for (const ch of stereo.channels) for (let i = 0; i < mono.length; i += 1) mono[i] += ch[i] / nCh;
  const { data: trimmed, cutMs } = trimOnset(mono, srcRate, { threshDb });
  biquad(trimmed, 'highpass', hpf, 0.707, srcRate); // clean the rumble BEFORE anything else

  // Envelope leveling BEFORE quantization: hold the decaying tail near full
  // scale so the quantizer never sees a sub-LSB ring. floor = −24 dB keeps
  // room noise from being boosted to infinity.
  const srcEnv = envelope(trimmed, srcRate);
  const floor = 0.92 * Math.pow(10, -24 / 20);
  const leveled = new Float32Array(trimmed.length);
  for (let i = 0; i < trimmed.length; i += 1) {
    const g = 0.92 / Math.max(srcEnv[i], floor);
    let v = trimmed[i] * g;
    if (v > 0.92) v = 0.92 + 0.0799 * Math.tanh((v - 0.92) / 0.08); // soft knee, never clips
    else if (v < -0.92) v = -0.92 - 0.0799 * Math.tanh((-v - 0.92) / 0.08);
    leveled[i] = v;
  }

  // Resample signal AND its envelope to 32 kHz, cap to the voice length.
  const cap = Math.round(TARGET_RATE * maxSeconds);
  const sig = resample(leveled, srcRate, TARGET_RATE).slice(0, cap);
  const envShape = resample(srcEnv, srcRate, TARGET_RATE).slice(0, cap);
  let envPeak = 0;
  for (const e of envShape) envPeak = Math.max(envPeak, e);

  // Quantize (TPDF dithered) → 4-pole LPF AFTER quantization. 'clean'
  // skips the quantizer entirely — the LPF only opens the highs back up.
  const q = sig.slice();
  if (quant === 'mulaw6') quantizeMuLaw(q, 6);
  else if (quant !== 'clean') quantizeLinear(q, quant === 'q8' ? 8 : 6);
  lowpass4(q, lpf, TARGET_RATE);

  // Reference: same pipeline minus quantization — honest SNR target.
  const ref = sig.slice();
  lowpass4(ref, lpf, TARGET_RATE);

  // Re-impose the original envelope + fade to 0 over the last ~30 ms.
  const fadeN = Math.min(q.length, Math.round(TARGET_RATE * 0.03));
  for (let i = 0; i < q.length; i += 1) {
    const shape = envShape[i] / (envPeak || 1);
    const end = i >= q.length - fadeN ? ((q.length - i) / fadeN) ** 2 : 1;
    q[i] *= shape * end;
    ref[i] *= shape * end;
  }

  // Normalize to −1.0 dBFS (0 clipped samples, by construction).
  let peak = 0;
  for (const s of q) peak = Math.max(peak, Math.abs(s));
  const g = Math.pow(10, -1 / 20) / Math.max(1e-9, peak);
  for (let i = 0; i < q.length; i += 1) { q[i] *= g; ref[i] *= g; }

  // Metrics: clipped samples, tail SNR vs reference, dead-zone share.
  let clipped = 0;
  for (const s of q) if (Math.abs(s) >= 0.999) clipped += 1;
  const t0 = Math.min(Math.round(TARGET_RATE * 0.2), Math.round(q.length * 0.6));
  let sP = 0; let nP = 0; let dead = 0;
  const deadThresh = 1 / 64; // half of one 6-bit step
  for (let i = t0; i < q.length; i += 1) {
    sP += ref[i] * ref[i];
    const e = q[i] - ref[i];
    nP += e * e;
    if (Math.abs(q[i]) < deadThresh) dead += 1;
  }
  const tailSnr = 10 * Math.log10(Math.max(1e-12, sP) / Math.max(1e-12, nP));
  return { data: q, cutMs, clipped, tailSnr, deadShare: dead / Math.max(1, q.length - t0) };
}

const names = { hat: 'hat.wav', openhat: 'openhat.wav', cowbell: 'ride.wav' };
await mkdir(OUT_DIR, { recursive: true });
for (const [track, spec] of Object.entries(SOURCES)) {
  const res = await fetch(spec.url);
  if (!res.ok) throw new Error(`${track}: HTTP ${res.status}`);
  const wav = readWav(new Uint8Array(await res.arrayBuffer()));
  const { data, cutMs, clipped, tailSnr, deadShare } = pipeline(wav, wav.sampleRate, spec);
  const file = join(OUT_DIR, names[track]);
  const bytes = writeWav(data, TARGET_RATE);
  await writeFile(file, bytes);
  console.log(
    `${track.padEnd(8)} ${wav.sampleRate}Hz -> 32k/${spec.quant}, onset ${cutMs.toFixed(1)}ms, `
    + `${data.length} smp (${(data.length / TARGET_RATE).toFixed(2)}s) -> ${names[track]} ${bytes.length}B`
    + ` | clipped ${clipped}, tailSNR ${tailSnr.toFixed(1)}dB, deadZone ${(deadShare * 100).toFixed(1)}%`,
  );
}
console.log('done — update samples/kit-2/README.md if sources changed');
