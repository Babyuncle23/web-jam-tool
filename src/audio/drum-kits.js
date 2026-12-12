/**
 * Drum kits — HOST only.
 * Every voice of both kits starts as a mono Float32Array baked at init on
 * the current context sampleRate — zero network, zero RT synthesis. Kit 1
 * then swaps all eight voices for the local one-shot WAVs under
 * samples/kit-1/ (the original recorded kit); Kit 2 is a 909-style hybrid
 * whose 5 procedural voices (round-robin clap ×3) stay baked while its 3
 * cymbal slots upgrade to the samples/kit-2/ micro-samples. The procedural
 * fallbacks stand in until the WAVs decode (or permanently if fetch
 * fails), so a track is never silent.
 *
 * Internal buffers are peak-normalized to −1 dBFS; the musical balance
 * lives in KIT_GAINS (applied on the per-track gain slots in drums.js).
 * All bakes use a seeded LCG so every boot produces bit-identical buffers.
 */

/* ---------------- DSP primitives ---------------- */

// Deterministic noise — a kit bake must sound identical on every boot.
function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000) * 2 - 1;
}

// Pink noise (Paul Kellet's 3-pole approximation).
function pinkNoise(seed) {
  const white = lcg(seed);
  let b0 = 0, b1 = 0, b2 = 0;
  return () => {
    const w = white();
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    return (b0 + b1 + b2 + w * 0.1848) * 0.5;
  };
}

// RBJ cookbook biquad, direct-form I, applied in place.
export function biquad(type, freq, Q, gainDb, sr) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * Math.max(0.001, Q));
  let b0, b1, b2, a0, a1, a2;
  switch (type) {
    case 'lowpass': b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; break;
    case 'highpass': b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; break;
    case 'bandpass': b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; break;
    case 'peaking': b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A; break;
    case 'highshelf': {
      const sq = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cos + sq); b1 = -2 * A * ((A - 1) + (A + 1) * cos); b2 = A * ((A + 1) + (A - 1) * cos - sq);
      a0 = (A + 1) - (A - 1) * cos + sq; a1 = 2 * ((A - 1) - (A + 1) * cos); a2 = (A + 1) - (A - 1) * cos - sq;
      break;
    }
    case 'lowshelf': {
      const sq = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cos + sq); b1 = 2 * A * ((A - 1) - (A + 1) * cos); b2 = A * ((A + 1) - (A - 1) * cos - sq);
      a0 = (A + 1) + (A - 1) * cos + sq; a1 = -2 * ((A - 1) + (A + 1) * cos); a2 = (A + 1) + (A - 1) * cos - sq;
      break;
    }
    default: throw new Error(type);
  }
  const B = [b0 / a0, b1 / a0, b2 / a0];
  const A2 = [a1 / a0, a2 / a0];
  return (data) => {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < data.length; i += 1) {
      const x = data[i];
      const y = B[0] * x + B[1] * x1 + B[2] * x2 - A2[0] * y1 - A2[1] * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      data[i] = y;
    }
    return data;
  };
}

const cascade = (...filters) => (data) => { for (const f of filters) f(data); return data; };

/** Peak-normalize in place to a dBFS ceiling. */
function normPeak(data, targetDb = -1) {
  let peak = 0;
  for (const s of data) peak = Math.max(peak, Math.abs(s));
  if (peak < 1e-9) return data;
  const g = Math.pow(10, targetDb / 20) / peak;
  for (let i = 0; i < data.length; i += 1) data[i] *= g;
  return data;
}

/** Cut samples before the first excursion over threshDb (with padMs lead). */
function trimHead(data, sr, { threshDb = -40, padMs = 0.5 } = {}) {
  let peak = 0;
  for (const s of data) peak = Math.max(peak, Math.abs(s));
  const thresh = peak * Math.pow(10, threshDb / 20);
  let onset = 0;
  for (let i = 0; i < data.length; i += 1) if (Math.abs(data[i]) > thresh) { onset = i; break; }
  const cut = Math.max(0, onset - Math.round((sr * padMs) / 1000));
  return cut ? data.slice(cut) : data;
}

/** Force a smooth end to the buffer so the tail can't click. */
function cleanTail(data, sr, { fadeMs = 12, zeroMs = 2 } = {}) {
  const n = data.length;
  const f = Math.min(n, Math.round((sr * fadeMs) / 1000));
  for (let i = n - f; i < n; i += 1) {
    const k = (n - i) / f;
    data[i] *= k * k;
  }
  const z = Math.min(n, Math.round((sr * zeroMs) / 1000));
  for (let i = n - z; i < n; i += 1) data[i] *= (n - i) / z;
  return data;
}

/**
 * Tone-style amplitude envelope: linear attack ramp, then an exponential
 * decay that reaches −60 dB at `decay` seconds (sustain is always 0 here).
 * A short release tail only matters on retrigger — baked buffers never use it.
 */
const env = (t, attack, decay) =>
  Math.min(1, t / Math.max(1e-6, attack)) * Math.pow(0.001, Math.max(0, t - attack) / Math.max(1e-6, decay));

/**
 * Incremental envelope state — same curve as `env` but ~5x cheaper inside
 * sample loops: one multiply per step instead of a Math.pow.
 * const e = envCursor(attack, decay, sr); … e.step() per sample.
 */
function envCursor(attack, decay, sr) {
  const attackN = Math.max(1, Math.round(attack * sr));
  const k = Math.pow(0.001, 1 / Math.max(1, decay * sr));
  let i = 0;
  let v = 1;
  return {
    step() {
      if (i < attackN) { i += 1; return i / attackN; }
      v *= k;
      return v;
    },
  };
}

const db2lin = (db) => Math.pow(10, db / 20);

/** MembraneSynth pitch sweep: f0·2^octaves at t=0 decaying exponentially to f0 in pitchDecay s. */
function membranePhase(n, sr, f0, octaves, pitchDecay) {
  const ph = new Float32Array(n);
  const ratio = Math.pow(2, octaves);
  const k = Math.pow(ratio, -1 / Math.max(1, pitchDecay * sr)); // per-sample multiplier toward 1
  let freq = f0 * ratio;
  let phase = 0;
  for (let i = 0; i < n; i += 1) {
    ph[i] = phase;
    freq += (f0 - freq) * (1 - k); // approaches f0 exponentially over pitchDecay
    phase += freq / sr;
  }
  return ph;
}

// Asymmetric diode clip: different positive/negative knees + a small bias.
// `diodeRaw(0)` is nonzero (the bias) — callers that shape a decaying body
// must subtract the DC rest point or the buffer ends on a plateau.
const diodeRaw = (x, drive = 2, asym = 0.6) => {
  const y = x * drive + asym * 0.35;
  return y > 0 ? Math.tanh(y) : Math.tanh(y * 1.7) * 0.85;
};
const diode = (x, drive = 2, asym = 0.6) => diodeRaw(x, drive, asym) - diodeRaw(0, drive, asym);

const triangleAtZero = (phase) => {
  const p = phase - Math.floor(phase);
  return p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
};

/** Two-phase pitch sweep: f0→f1 over t1s then f1→f2 exponential to the end. */
function sweepPhase(n, sr, f0, f1, f2, t1, t2) {
  const ph = new Float32Array(n);
  let phase = 0;
  let f = f0;
  const k1 = Math.pow(f1 / f0, 1 / Math.max(1, Math.round(t1 * sr)));
  const k2 = Math.pow(f2 / f1, 1 / Math.max(1, Math.round(t2 * sr)));
  for (let i = 0; i < n; i += 1) {
    ph[i] = phase;
    f *= i < t1 * sr ? k1 : k2;
    phase += f / sr;
  }
  return ph;
}

/**
 * MetalSynth replica: sine carrier FM'd by a sine at f·harmonicity, mod index
 * scaled by the amp envelope, through a highpass swept `octaves` down over
 * the decay, then the amp envelope. (Tone.MetalSynth = FMOscillator →
 * filter-env highpass at `resonance` → amp env.)
 */
function bakeMetal(sr, { note, dur, attack, decay, release, harmonicity, modIndex, resonance, octaves, volume, seed = 1 }) {
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  const f0 = note;
  const fm = harmonicity;
  const idx = modIndex;
  const resGain = db2lin(volume);
  const ratio = Math.pow(2, octaves);
  const eCur = envCursor(attack, decay, sr);
  let phase = 0;
  let mphase = 0;
  for (let i = 0; i < n; i += 1) {
    const e = eCur.step();
    // FM: carrier + index·env·sin(mod). The modulation depth follows the
    // same envelope, so the clang thins out as it decays.
    const mod = Math.sin(2 * Math.PI * mphase);
    out[i] = Math.sin(2 * Math.PI * phase + idx * e * mod) * e;
    phase += f0 / sr;
    mphase += (f0 * fm) / sr;
  }
  // Filter envelope: highpass cutoff sweeps resonance·2^octaves → resonance
  // over the decay — a static HP at the top end approximates its average.
  const hp = biquad('highpass', resonance * Math.sqrt(ratio), 1.0, 0, sr);
  hp(out);
  const g = resGain;
  for (let i = 0; i < n; i += 1) out[i] *= g;
  release; // release only shapes live retriggers; a one-shot bake ignores it
  return out;
}

/** MembraneSynth replica: sine + exp pitch sweep + env, at `volume` dB. */
function bakeMembrane(sr, { note, dur, pitchDecay, octaves, attack, decay, volume }) {
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  const ph = membranePhase(n, sr, note, octaves, pitchDecay);
  const g = db2lin(volume);
  const eCur = envCursor(attack, decay, sr);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.sin(2 * Math.PI * ph[i]) * eCur.step() * g;
  }
  return out;
}

/** NoiseSynth replica: noise × env × volume, then the track's shaping EQ. */
function bakeNoise(sr, { dur, attack, decay, volume, noise }) {
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  const g = db2lin(volume);
  const eCur = envCursor(attack, decay, sr);
  for (let i = 0; i < n; i += 1) {
    out[i] = noise() * eCur.step() * g;
  }
  return out;
}

/* ---------------- Kit 1 — old #voices, level-fixed ---------------- */

const NOTE = { C1: 32.703, G5: 783.991, A5: 880.0, B2: 123.471, G6: 1567.982 };

function kit1Kick(sr) {
  const buf = bakeMembrane(sr, { note: NOTE.C1, dur: 0.55, pitchDecay: 0.03, octaves: 6, attack: 0.001, decay: 0.34, volume: -4 });
  // Phone-readable attack: soft saturation harmonics on the body for the
  // first ~40 ms, plus a 1.5–3.5 kHz click band ~−17 dB under the peak.
  const n = buf.length;
  for (let i = 0; i < Math.min(n, Math.round(sr * 0.04)); i += 1) {
    const t = i / sr;
    const body = buf[i];
    // tanh saturation adds 2nd/3rd harmonics only while the body is loud.
    buf[i] = body + (Math.tanh(body * 2.6) - body) * 0.55 * Math.exp(-t / 0.018);
  }
  const noise = lcg(7);
  const clickLen = Math.round(sr * 0.04);
  const click = new Float32Array(clickLen);
  for (let i = 0; i < clickLen; i += 1) click[i] = noise() * Math.exp(-i / (sr * 0.006));
  cascade(biquad('bandpass', 2500, 0.9, 0, sr), biquad('peaking', 1700, 1, 4, sr), biquad('peaking', 3300, 1, 3, sr))(click);
  let clickPeak = 0;
  for (const s of click) clickPeak = Math.max(clickPeak, Math.abs(s));
  let bodyPeak = 0;
  for (const s of buf) bodyPeak = Math.max(bodyPeak, Math.abs(s));
  const clickGain = (bodyPeak * Math.pow(10, -17 / 20)) / Math.max(1e-9, clickPeak);
  for (let i = 0; i < clickLen; i += 1) buf[i] += click[i] * clickGain;
  return buf;
}

/** Fallback tom for Kit 1 — mirrors the re-baked WAV: ~155 Hz settled
 * mid-tom (was a 123 Hz B2 that read as a second kick), 110 Hz HPF. */
function kit1Tom(sr) {
  const buf = bakeMembrane(sr, { note: 155, dur: 0.45, pitchDecay: 0.045, octaves: 1.6, attack: 0.001, decay: 0.32, volume: -6 });
  biquad('highpass', 110, 0.707, 0, sr)(buf);
  return buf;
}

function kit1Bake(sr) {
  const noise = { white: lcg(11), pink: pinkNoise(13) };
  const snare = bakeNoise(sr, { dur: 0.3, attack: 0.001, decay: 0.16, volume: -5, noise: noise.white });
  cascade(biquad('lowshelf', 550, 0.7, -3, sr), biquad('highshelf', 3000, 0.7, -3, sr))(snare);
  const clap = bakeNoise(sr, { dur: 0.3, attack: 0.002, decay: 0.16, volume: -3, noise: noise.pink });
  biquad('highshelf', 2200, 0.7, 3.5, sr)(clap);
  return {
    kick: kit1Kick(sr),
    snare,
    hat: bakeMetal(sr, { note: NOTE.G5, dur: 0.15, attack: 0.001, decay: 0.06, release: 0.01, harmonicity: 5.1, modIndex: 40, resonance: 4000, octaves: 1.2, volume: -17 }),
    clap,
    openhat: bakeMetal(sr, { note: NOTE.A5, dur: 0.5, attack: 0.001, decay: 0.35, release: 0.1, harmonicity: 5.1, modIndex: 20, resonance: 3000, octaves: 0.6, volume: -18 }),
    tom: kit1Tom(sr),
    cowbell: bakeMetal(sr, { note: NOTE.G5, dur: 0.22, attack: 0.001, decay: 0.12, release: 0.02, harmonicity: 12, modIndex: 40, resonance: 800, octaves: 0.4, volume: -20 }),
    rimshot: bakeMetal(sr, { note: NOTE.G6, dur: 0.09, attack: 0.001, decay: 0.035, release: 0.005, harmonicity: 6.4, modIndex: 28, resonance: 1800, octaves: 0.5, volume: -16 }),
  };
}

/* ---------------- Kit 2 — 909-style hybrid ---------------- */

function bakeKick909(sr, { seed = 9 } = {}) {
  const dur = 0.26;
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  const ph = sweepPhase(n, sr, 210, 110, 52, 0.045, 0.4);
  const noise = lcg(seed);
  const clickLen = Math.round(sr * 0.012);
  const clickBuf = new Float32Array(clickLen);
  for (let i = 0; i < clickLen; i += 1) clickBuf[i] = noise() * Math.exp(-i / (sr * 0.0028));
  biquad('bandpass', 4200, 1.1, 0, sr)(clickBuf);
  const eCur = envCursor(0.001, 0.2, sr);
  const duckN = Math.round(sr * 0.05);
  const duckK = Math.exp(-1 / (0.028 * sr));
  let duck = 1;
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    if (i > duckN) duck *= duckK;
    const body = triangleAtZero(ph[i]) * eCur.step() * duck;
    const impact = (t < 0.012 ? 1 - t / 0.012 : 0) * 0.55;
    out[i] = diode(body, 2.4, 0.55) * 0.62 + impact * 0.3;
  }
  for (let i = 0; i < clickLen; i += 1) out[i] += clickBuf[i] * 0.35;
  return out;
}

function bakeSnare909(sr, { seed = 21 } = {}) {
  const dur = 0.26;
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  const noise = lcg(seed);
  const noiseBuf = new Float32Array(n);
  const eNoise = envCursor(0.001, 0.12, sr);
  for (let i = 0; i < n; i += 1) noiseBuf[i] = noise() * eNoise.step();
  cascade(biquad('bandpass', 3750, 0.8, 0, sr), biquad('highpass', 1200, 0.7, 0, sr))(noiseBuf);
  const s1 = Math.round(sr * 0.006);
  const eB1 = envCursor(0.001, 0.11, sr);
  const eB2 = envCursor(0.001, 0.09, sr);
  for (let i = 0; i < n; i += 1) {
    const body =
      diode(triangleAtZero((180 * (i + s1)) / sr), 2.2, 0.4) * eB1.step() * 0.36 +
      diode(triangleAtZero((330 * i) / sr), 2.2, -0.3) * eB2.step() * 0.24;
    const shelf = i < Math.round(sr * 0.01) ? noiseBuf[i] * 0.45 : 0;
    out[i] = body + noiseBuf[i] * 1.15 + shelf;
  }
  return out;
}

function bakeClap909(sr, { seed = 33, spread = 0 } = {}) {
  const dur = 0.22;
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  const noise = lcg(seed + spread * 977);
  const raw = new Float32Array(n);
  for (let i = 0; i < n; i += 1) raw[i] = noise();
  // 3 staggered impulses ~10.5 ms apart + a tail burst at ~31.5 ms — each
  // is an exp decay, accumulated with a running multiplier instead of exp
  // per sample.
  const e = new Float32Array(n);
  const impK = Math.exp(-1 / (0.0065 * sr));
  for (let k = 0; k < 3; k += 1) {
    const start = Math.round(k * 0.0105 * (1 + spread * 0.015) * sr);
    let v = 1;
    for (let i = start; i < n; i += 1) {
      e[i] += v * 0.55;
      v *= impK;
    }
  }
  const tailK = Math.exp(-1 / (0.036 * sr));
  const tailStart = Math.round(0.0315 * sr);
  let tailV = 1;
  for (let i = tailStart; i < n; i += 1) {
    e[i] += tailV;
    tailV *= tailK;
  }
  for (let i = 0; i < n; i += 1) raw[i] *= e[i];
  const low = raw.slice();
  const hi = raw.slice();
  biquad('bandpass', 1140 * (1 + spread * 0.03), 1.0, 0, sr)(low);
  biquad('bandpass', 3800, 0.9, 0, sr)(hi);
  for (let i = 0; i < n; i += 1) out[i] = low[i] * 0.9 + hi[i] * 0.3;
  return out;
}

function bakeTom909(sr, { seed = 45 } = {}) {
  const dur = 0.3;
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  // Mid-tom sweep: 248 → ~150 Hz (~1.65×) — settles above the kick band.
  const ph = sweepPhase(n, sr, 248, 172, 150, 0.08, 0.22);
  const noise = lcg(seed);
  const nb = new Float32Array(Math.round(sr * 0.02));
  for (let i = 0; i < nb.length; i += 1) nb[i] = noise() * Math.exp(-i / (sr * 0.005));
  biquad('bandpass', 2200, 1, 0, sr)(nb); // stick transient in the 1.2–2.8 kHz band
  const eTom = envCursor(0.001, 0.18, sr);
  const duckN = Math.round(sr * 0.045);
  const duckK = Math.exp(-1 / (0.045 * sr));
  let duck = 1;
  for (let i = 0; i < n; i += 1) {
    if (i > duckN) duck *= duckK;
    out[i] = diode(triangleAtZero(ph[i]), 1.35, 0.35) * eTom.step() * duck * 0.8;
  }
  for (let i = 0; i < nb.length; i += 1) out[i] += nb[i] * 0.45;
  biquad('highpass', 110, 0.707, 0, sr)(out); // anti sub-mud HPF
  return out;
}

function bakeRimshot909(sr) {
  const dur = 0.09;
  const n = Math.round(sr * dur);
  const out = new Float32Array(n);
  // 3 bridged-T resonators excited by a short click, then clipped + bandpassed.
  const ring = new Float32Array(n);
  for (const [k, f] of [220, 470, 1667].entries()) {
    const tau = k === 2 ? 0.008 : 0.02;
    const kD = Math.exp(-1 / (sr * tau));
    const coeff = k === 0 ? 0.9 : k === 1 ? 0.55 : 0.4;
    let v = 1;
    for (let i = 0; i < n; i += 1) {
      ring[i] += Math.sin((2 * Math.PI * f * i) / sr) * v * coeff;
      v *= kD;
    }
  }
  for (let i = 0; i < Math.round(sr * 0.004); i += 1) {
    ring[i] += (i % 2 ? -1 : 1) * Math.exp(-i / (sr * 0.001)) * 0.5;
  }
  for (let i = 0; i < n; i += 1) out[i] = diode(ring[i], 1.8, 0.3);
  cascade(biquad('highpass', 350, 0.7, 0, sr), biquad('lowpass', 5200, 0.7, 0, sr))(out);
  const eRim = envCursor(0.0005, 0.022, sr);
  for (let i = 0; i < n; i += 1) out[i] *= eRim.step();
  return out;
}

/* Kit-2 cymbal procedural fallbacks — metallic noise, never silent. */
function cymbalFallbackHat(sr) {
  const n = Math.round(sr * 0.14);
  const out = new Float32Array(n);
  const noise = lcg(55);
  const eHat = envCursor(0.001, 0.035, sr);
  for (let i = 0; i < n; i += 1) out[i] = noise() * eHat.step();
  cascade(biquad('bandpass', 6800, 0.9, 0, sr), biquad('highpass', 4500, 0.7, 0, sr))(out);
  return out;
}

function cymbalFallbackOpenhat(sr) {
  const n = Math.round(sr * 0.36);
  const out = new Float32Array(n);
  const noise = lcg(57);
  const eOh = envCursor(0.001, 0.14, sr);
  for (let i = 0; i < n; i += 1) out[i] = noise() * eOh.step();
  cascade(biquad('bandpass', 5600, 0.8, 0, sr), biquad('highpass', 3800, 0.7, 0, sr))(out);
  return out;
}

function cymbalFallbackRide(sr) {
  const n = Math.round(sr * 0.55);
  const out = new Float32Array(n);
  const noise = lcg(59);
  // A few ringing partials over the cymbal wash keep it pingy.
  const partials = [3200, 4900, 7100];
  const eWash = envCursor(0.001, 0.11, sr);
  const eRing = envCursor(0.001, 0.16, sr);
  for (let i = 0; i < n; i += 1) {
    const w = eWash.step();
    const r = eRing.step();
    let v = noise() * w * 0.7;
    for (const f of partials) v += Math.sin((2 * Math.PI * f * i) / sr) * r * 0.18;
    out[i] = v;
  }
  cascade(biquad('highpass', 2500, 0.7, 0, sr), biquad('lowpass', 11000, 0.5, 0, sr))(out);
  return out;
}

function kit2Bake(sr) {
  return {
    kick: bakeKick909(sr),
    snare: bakeSnare909(sr),
    hat: cymbalFallbackHat(sr),
    clap: [bakeClap909(sr, { spread: 0 }), bakeClap909(sr, { spread: 1 }), bakeClap909(sr, { spread: 2 })],
    openhat: cymbalFallbackOpenhat(sr),
    tom: bakeTom909(sr),
    cowbell: cymbalFallbackRide(sr),
    rimshot: bakeRimshot909(sr),
  };
}

/* ---------------- Kit registry ---------------- */

export const KIT_IDS = ['kit1', 'kit2'];
export const KIT_LABELS = { kit1: 'Kit 1', kit2: 'Kit 2' };
export const DEFAULT_KIT = 'kit1';
export const normalizeKit = (id) => (id === 'kit2' ? 'kit2' : 'kit1');

/** Local sample WAVs for Kit 1 — all eight voices (relative — 100% offline/LAN). */
export const KIT1_SAMPLE_WAVS = {
  kick: './samples/kit-1/kick.wav',
  snare: './samples/kit-1/snare.wav',
  hat: './samples/kit-1/hat.wav',
  clap: './samples/kit-1/clap.wav',
  openhat: './samples/kit-1/openhat.wav',
  tom: './samples/kit-1/tom.wav',
  cowbell: './samples/kit-1/cowbell.wav',
  rimshot: './samples/kit-1/rimshot.wav',
};

/** Local cymbal WAVs for Kit 2 (relative — works on GH Pages + LAN). */
export const KIT2_CYMBAL_WAVS = {
  hat: './samples/kit-2/hat.wav',
  openhat: './samples/kit-2/openhat.wav',
  cowbell: './samples/kit-2/ride.wav',
};

/** Per-kit WAV slots the loader upgrades from procedural to decoded audio. */
export const KIT_WAVS = { kit1: KIT1_SAMPLE_WAVS, kit2: KIT2_CYMBAL_WAVS };

/**
 * Per-voice gain (linear) per kit — the musical balance. Kit 1's values
 * restore the c241562 era loudness: the RBJ shelves that used to ride on
 * the live path are baked into the WAVs, so the gains land each voice
 * within ±0.5 dB of the old chain on peak/rms/t50. Kit 2 sits ~+4 dB
 * over its previous level for ±1 dB RMS/t50 loop parity with kit 1;
 * coincident hits keep every loop's bus peak ≤ +0.5 dBFS and the
 * post-master peak ≤ −1 dBFS. Calibrated through
 * scripts/verify-drum-kits.mjs.
 */
export const KIT_GAINS = {
  kit1: { kick: 0.546, snare: 0.489, hat: 0.386, clap: 0.426, openhat: 0.24, tom: 0.545, cowbell: 0.49, rimshot: 0.389 },
  kit2: { kick: 0.58, snare: 0.45, hat: 0.25, clap: 0.57, openhat: 0.2, tom: 0.61, cowbell: 0.37, rimshot: 0.55 },
};

/** Dynamic row label: the 7th track reads 'Ride' on kit2, 'Cowbell' on kit1. */
export function trackLabel(kitId, trackId) {
  if (trackId === 'cowbell' && normalizeKit(kitId) === 'kit2') return { label: 'Ride', shortLabel: 'rd' };
  return null;
}

const BAKERS = { kit1: kit1Bake, kit2: kit2Bake };

/**
 * Bake a whole kit of Float32Arrays at `sampleRate`. Kit 2's cymbal slots
 * carry the procedural fallbacks — the WAV loader in drums.js swaps them
 * for the decoded buffers once the fetches land.
 */
export function bakeKit(kitId, sampleRate) {
  const sr = Math.max(8000, Math.round(sampleRate) || 48000);
  const out = BAKERS[normalizeKit(kitId)](sr);
  for (const key of Object.keys(out)) {
    if (Array.isArray(out[key])) for (const b of out[key]) normPeak(cleanTail(b, sr), -1);
    else normPeak(cleanTail(out[key], sr), -1);
  }
  return out;
}

/** Wrap baked Float32Arrays into AudioBuffers on the given context. */
export function bakeKitBuffers(kitId, ctx) {
  const raw = ctx.rawContext ?? ctx;
  const sr = raw.sampleRate;
  const baked = bakeKit(kitId, sr);
  const wrap = (data) => {
    const buf = raw.createBuffer(1, data.length, sr);
    buf.copyToChannel(data, 0);
    return buf;
  };
  const out = {};
  for (const [id, v] of Object.entries(baked)) out[id] = Array.isArray(v) ? v.map(wrap) : wrap(v);
  return out;
}

/** Decode a kit's local WAVs; returns per-track AudioBuffers (or throws). */
export async function decodeCymbalBuffers(ctx, { timeoutMs = 4000, kit = 'kit2' } = {}) {
  const raw = ctx.rawContext ?? ctx;
  const wavs = KIT_WAVS[normalizeKit(kit)] ?? {};
  const entries = await Promise.all(
    Object.entries(wavs).map(async ([track, url]) => {
      const res = await Promise.race([
        fetch(url),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
      if (!res?.ok) throw new Error(`fetch ${url}: ${res?.status}`);
      const bytes = await res.arrayBuffer();
      const decoded = await raw.decodeAudioData(bytes);
      return [track, decoded];
    }),
  );
  return Object.fromEntries(entries);
}

export { trimHead, normPeak, cascade };
