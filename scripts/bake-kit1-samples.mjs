#!/usr/bin/env node
/**
 * Reproducible builder for Kit 1's eight local voice samples.
 * Downloads the original open-drums WAVs (the exact set Kit 1 streamed
 * before the procedural kit) and applies, in the old runtime's order:
 *   clap: clapTrimStart(peak −3 ms lead) → 2 ms fade-in → first 0.24 s
 *   snare ×0.87 / clap ×1.15 playback-rate resample (baked in, so the
 *     runtime playbackRate stays a pure 2^(pitch/12))
 *   → mono → linear-interp resample 32 kHz → tail cap w/ fade to zero
 *   → snare/clap per-voice RBJ shelves (the old #snareShape/#snareAir/
 *     #clapShape routing — baked, zero RT nodes)
 *   → normalize −1.0 dBFS → 16-bit mono WAV.
 * No quantization, no bit-crush, no enforced attack — the authentic
 * character of the original kit is preserved as-is.
 * Re-run: `node scripts/bake-kit1-samples.mjs`.
 * Sources + license are documented in samples/kit-1/README.md.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { biquad } from '../src/audio/drum-kits.js';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'samples', 'kit-1');
const CDN = 'https://cdn.jsdelivr.net/gh/fluid-music/open-drums/tr-808/TR808WAV';
const TARGET_RATE = 32000;

// Same voice → URL mapping the pre-chat-2 SAMPLE_URLS used.
const SOURCES = {
  kick: `${CDN}/BD/BD0025.WAV`,
  snare: `${CDN}/SD/SD2575.WAV`,
  hat: `${CDN}/CH/CH.WAV`,
  clap: `${CDN}/CP/CP.WAV`,
  openhat: `${CDN}/OH/OH75.WAV`,
  tom: `${CDN}/MT/MT25.WAV`,
  cowbell: `${CDN}/CB/CB.WAV`,
  rimshot: `${CDN}/RS/RS.WAV`,
};

// Old runtime constants (src/audio/drums.js @ c241562):
// SAMPLE_RATE folded into the file, SAMPLE_DURATION caps the clap tail.
// tom ×1.28 (+~4.3 st): the MT25 source settled ~120 Hz and read as a
// second kick — the resample lands it ~154 Hz in the mid-tom band.
const SAMPLE_RATE = { snare: 0.87, clap: 1.15, tom: 1.28 };
const SAMPLE_DURATION = { clap: 0.24 };
// Hard tails: keep the musical ring, drop near-silent noise floor (~-40 dB).
// openhat/cowbell hold their natural decay (the pre-5f08a6b runtime
// played them unclipped); tom is capped mid-range (0.48 s) with the rest.
const MAX_SECONDS = { kick: 0.5, snare: 0.5, hat: 0.25, openhat: 0.75, tom: 0.48, cowbell: 0.9, rimshot: 0.25 };
const TAIL_FADE_MS = 25;
// Per-voice shelves the old runtime applied live (drums.js @ 54005ba):
// snare → lowshelf −3 dB @550 → highshelf −3 dB @3k; clap → highshelf
// +3.5 dB @2200. Baked here so no RT BiquadFilterNodes ride the bus.
// tom also takes a 110 Hz highpass (Q=1/√2) — keeps the sub-<100 Hz rumble
// ≥10 dB under the kick's.
const VOICE_EQ = {
  snare: [['lowshelf', 550, 0.7, -3], ['highshelf', 3000, 0.7, -3]],
  clap: [['highshelf', 2200, 0.7, 3.5]],
  tom: [['highpass', 110, 0.707, 0]],
};

/* ---- tiny WAV reader (PCM 8/16/24/32f) — same as bake-kit2-cymbals ---- */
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

/** Linear-interp resample — the same interpolation Web Audio playbackRate uses. */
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

/** Original clapTrimStart from the old runtime, verbatim. */
function clapTrimStart(channel, sampleRate) {
  const window = Math.min(channel.length, Math.floor(sampleRate * 0.08));
  if (window < 32) return 0;
  let peakAt = 0;
  let peak = 0;
  for (let i = 0; i < window; i += 1) {
    const value = Math.abs(channel[i]);
    if (value > peak) {
      peak = value;
      peakAt = i;
    }
  }
  if (peak < 0.08) return 0;
  const lead = Math.floor(sampleRate * 0.003);
  const start = peakAt - lead;
  if (start < 16) return 0;
  return start;
}

function process(stereo, srcRate, id) {
  // mono mixdown (sources are mono today; keep the fold for safety)
  const mono = new Float32Array(stereo.channels[0].length);
  const nCh = stereo.channels.length;
  for (const ch of stereo.channels) for (let i = 0; i < mono.length; i += 1) mono[i] += ch[i] / nCh;

  let data = mono;
  let cutMs = 0;
  if (id === 'clap') {
    // Original trimClap: cut to (peak − 3 ms), 2 ms fade-in on the cut.
    const skipped = clapTrimStart(data, srcRate);
    if (skipped >= 16) {
      data = data.slice(skipped);
      const fade = Math.min(Math.floor(srcRate * 0.002), data.length);
      for (let i = 0; i < fade; i += 1) data[i] *= i / fade;
      cutMs = (skipped / srcRate) * 1000;
    }
    // SAMPLE_DURATION: the old runtime played the first 0.24 s of the
    // trimmed buffer at rate 1.15 — take that window before resampling.
    data = data.slice(0, Math.floor(SAMPLE_DURATION.clap * srcRate));
  }

  // Bake the old per-voice playbackRate into the file itself: a source at
  // rate r sounded for len/r seconds — resample srcRate → TARGET/r folds
  // the speed change and the 32 kHz downsample into one pass.
  const rate = SAMPLE_RATE[id] ?? 1;
  data = resample(data, srcRate, TARGET_RATE / rate);

  // Tail cap with fade to zero (keeps the ring, drops the hiss).
  const cap = Math.round(TARGET_RATE * (MAX_SECONDS[id] ?? 1));
  if (data.length > cap) {
    data = data.slice(0, cap);
    const fade = Math.min(data.length, Math.round((TARGET_RATE * TAIL_FADE_MS) / 1000));
    for (let i = data.length - fade; i < data.length; i += 1) data[i] *= (data.length - i) / fade;
  }

  // Baked EQ: the old per-voice shelves, folded into the file before the
  // final normalize (source order matches the old runtime's EQ → gain).
  for (const [type, freq, Q, gain] of VOICE_EQ[id] ?? []) biquad(type, freq, Q, gain, TARGET_RATE)(data);

  // Normalize to −1.0 dBFS — same headroom every other kit voice carries.
  let peak = 0;
  for (const s of data) peak = Math.max(peak, Math.abs(s));
  const g = Math.pow(10, -1 / 20) / Math.max(1e-9, peak);
  for (let i = 0; i < data.length; i += 1) data[i] *= g;
  return { data, cutMs };
}

await mkdir(OUT_DIR, { recursive: true });
// `node bake-kit1-samples.mjs <voice>` rebuilds only that WAV — the other
// seven stay bit-identical on disk.
const ONLY = globalThis.process.argv[2];
let total = 0;
for (const [id, url] of Object.entries(SOURCES)) {
  if (ONLY && id !== ONLY) continue;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${id}: HTTP ${res.status}`);
  const wav = readWav(new Uint8Array(await res.arrayBuffer()));
  const { data, cutMs } = process(wav, wav.sampleRate, id);
  const bytes = writeWav(data, TARGET_RATE);
  await writeFile(join(OUT_DIR, `${id}.wav`), bytes);
  total += bytes.length;
  console.log(
    `${id.padEnd(8)} ${wav.sampleRate}Hz -> 32k rate×${SAMPLE_RATE[id] ?? 1}${cutMs ? `, trim ${cutMs.toFixed(1)}ms` : ''}`
    + ` -> ${data.length} smp (${(data.length / TARGET_RATE).toFixed(3)}s) ${id}.wav ${bytes.length}B`,
  );
}
console.log(`done — ${total}B total; update samples/kit-1/README.md if sources changed`);
