#!/usr/bin/env node
/**
 * Reproducible builder for Kit 2's three cymbal micro-samples.
 * Downloads CC0 1.0 recordings from sgossner/VCSL, runs the retro pipeline
 * (onset trim → mono → 32 kHz resample → 6-bit quantize → 10.5 kHz LPF →
 * VCA tail fade → peak-normalize) and writes 16-bit mono WAVs into
 * samples/kit-2/. Re-run: `node scripts/bake-kit2-cymbals.mjs`.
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
    fadeShare: 0.35, // fraction of the tail the VCA fade spans
    // A faint stick tick ~10 ms ahead of the strike crosses −40 dB — trim on
    // −26 dB so the file opens on the actual attack rise.
    threshDb: -26,
  },
  openhat: {
    url: `${BASE}/Idiophones/Struck%20Idiophones/Hi-Hat%20Cymbal/HiHat_HitLoose_rr1_Mid.wav`,
    maxSeconds: 0.45,
    fadeShare: 0.45,
  },
  cowbell: {
    url: `${BASE}/Idiophones/Struck%20Idiophones/Suspended%20Cymbal%201/susCymb1_hit_stick_f1.wav`,
    maxSeconds: 0.65,
    fadeShare: 0.5,
  },
};

const TARGET_RATE = 32000;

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

/* ---- pipeline ---- */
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

// RBJ lowpass, 4-pole = two cascaded Butterworth biquads.
function lowpass4(data, freq, sr) {
  const run = (Q) => {
    const w0 = (2 * Math.PI * freq) / sr;
    const alpha = Math.sin(w0) / (2 * Q);
    const cos = Math.cos(w0);
    const b0 = (1 - cos) / 2 / (1 + alpha);
    const b1 = (1 - cos) / (1 + alpha);
    const b2 = b0;
    const a1 = (-2 * cos) / (1 + alpha);
    const a2 = (1 - alpha) / (1 + alpha);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < data.length; i += 1) {
      const x = data[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      data[i] = y;
    }
  };
  run(0.5412); run(1.3065);
  return data;
}

function quantize6bit(data) {
  for (let i = 0; i < data.length; i += 1) data[i] = Math.round(data[i] * 32) / 32;
  return data;
}

function pipeline(stereo, srcRate, { maxSeconds, fadeShare, threshDb }) {
  const mono = new Float32Array(stereo.channels[0].length);
  const nCh = stereo.channels.length;
  for (const ch of stereo.channels) for (let i = 0; i < mono.length; i += 1) mono[i] += ch[i] / nCh;
  const { data: trimmed, cutMs } = trimOnset(mono, srcRate, { threshDb });
  let out = resample(trimmed, srcRate, TARGET_RATE);
  const cap = Math.round(TARGET_RATE * maxSeconds);
  if (out.length > cap) out = out.slice(0, cap);
  lowpass4(out, 10500, TARGET_RATE); // LPF first, then quantize: alias grit sits above the cutoff
  quantize6bit(out);
  const fade = Math.round(out.length * fadeShare);
  for (let i = out.length - fade; i < out.length; i += 1) {
    const k = (out.length - i) / fade;
    out[i] *= k * k;
  }
  let peak = 0;
  for (const s of out) peak = Math.max(peak, Math.abs(s));
  const g = Math.pow(10, -1 / 20) / Math.max(1e-9, peak);
  for (let i = 0; i < out.length; i += 1) out[i] *= g;
  return { data: out, cutMs };
}

const names = { hat: 'hat.wav', openhat: 'openhat.wav', cowbell: 'ride.wav' };
await mkdir(OUT_DIR, { recursive: true });
for (const [track, spec] of Object.entries(SOURCES)) {
  const res = await fetch(spec.url);
  if (!res.ok) throw new Error(`${track}: HTTP ${res.status}`);
  const wav = readWav(new Uint8Array(await res.arrayBuffer()));
  const { data, cutMs } = pipeline(wav, wav.sampleRate, spec);
  const file = join(OUT_DIR, names[track]);
  const bytes = writeWav(data, TARGET_RATE);
  await writeFile(file, bytes);
  console.log(`${track.padEnd(8)} ${wav.sampleRate}Hz -> 32k/6bit, onset cut ${cutMs.toFixed(1)}ms, ${data.length} samples (${(data.length / TARGET_RATE).toFixed(2)}s) -> ${names[track]} ${bytes.length}B`);
}
console.log('done — update samples/kit-2/README.md if sources changed');
