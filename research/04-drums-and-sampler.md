# Part 4: Drum machine and pad sampler (`drums.js`, `sampler.js`)


Two self-contained sound modules behind the same "play into the bus" seam.

**`DrumMachine`** — TR-808 WAV kit (all samples always load, even lite),
a pattern grid on the shared 16th transport, per-voice pitch controls, a
dedicated drum bus (Cut/Room send). Presets switch in one tap; patterns are
host state broadcast to guests.

**`PadSampler`** — 12 pads: 8 one-shots (retrigger kills own previous
voice), 3 gates including tempo-locked loops (SCR 105, BEAT) whose stretch
is pinned to session BPM — BEAT also phase-locks to the loop bar — and a
SOLO pad that mutes everything else and never records. Per-pad edit state
(pitch ±12 st, stretch ×0.5–×2, gain 0–200%) applies live and to already
recorded hits. Gate holds record their *real* duration into the loop.

Optimization surface: sample decode/buffer memory, gate voice lifecycle,
stretch resampling cost vs. pitch+rate trick, pattern-grid tick work.



## `src/audio/drums.js` — 749 lines

```js
import { normalizeLoopSteps } from './synth.js';

/**
 * Drum machine — HOST only.
 * 32-step editable grid. Kick, snare, hi-hat and clap load the Michael Fischer
 * TR-808 set from the public jsDelivr CDN. If a file cannot be fetched, that
 * voice stays on the synthesised fallback built below.
 */

export const STEPS = 32;
export const DRUM_STEPS_MAX = 64;
/** Presets are written as one bar of sixteenths and tile to the live drum length. */
export const PRESET_STEPS = 16;

/**
 * Tile a preset pattern over the live loop. Entries are bare step numbers or
 * `{ s: step, d: 3 }` for a triplet cell. Returns Map(step → division).
 */
export function tileCells(hits, length, native = PRESET_STEPS) {
  const cells = new Map();
  const span = Math.max(1, native);
  const total = Math.max(0, length);
  for (const hit of hits || []) {
    const raw = typeof hit === 'object' && hit !== null ? Number(hit.s) : Number(hit);
    if (!Number.isFinite(raw)) continue;
    const base = ((Math.round(raw) % span) + span) % span;
    const division = typeof hit === 'object' && hit !== null && Number(hit.d) === 3 ? 3 : 1;
    for (let step = base; step < total; step += span) cells.set(step, division);
  }
  return cells;
}

export const TRACKS = [
  { id: 'kick', label: 'Kick', shortLabel: 'bd', bank: 'main' },
  { id: 'snare', label: 'Snare', shortLabel: 'sr', bank: 'main' },
  { id: 'hat', label: 'Hi-Hat', shortLabel: 'hh', bank: 'main' },
  { id: 'clap', label: 'Clap', shortLabel: 'cp', bank: 'main' },
  { id: 'openhat', label: 'Open Hat', shortLabel: 'oh', bank: 'extra' },
  { id: 'tom', label: 'Tom', shortLabel: 'tm', bank: 'extra' },
  { id: 'cowbell', label: 'Cowbell', shortLabel: 'cb', bank: 'extra' },
  { id: 'rimshot', label: 'Rimshot', shortLabel: 'rs', bank: 'extra' },
];

/**
 * Fischer TR-808 via the jsDelivr GitHub CDN.
 * The scoped npm URL (`npm/@fluid-music/...`) comes back as HTTP 400: browsers
 * percent-encode `@`, and jsDelivr rejects that. The same files are served from
 * the open-drums repo path, which has no `@` in it.
 */
export const SAMPLE_LIBRARY = {
  name: 'Roland TR-808 sample set 1.0.0 — Michael Fischer / Technopolis, 1994',
  cdn: 'https://cdn.jsdelivr.net/gh/fluid-music/open-drums/tr-808/TR808WAV',
  package: 'https://cdn.jsdelivr.net/npm/@fluid-music/tr-808@0.0.2/README.md',
  notes: 'https://cdn.jsdelivr.net/gh/fluid-music/open-drums/tr-808/TR808WAV/TR808.TXT',
  license:
    'Бесплатный набор без ограничений на использование: Fischer описал его как ABSOLUTELY FREE, пакет @fluid-music/tr-808 фиксирует «no licensing restrictions». Это не лицензия MIT — MIT относится только к коду инструмента.',
};

const SAMPLE_CDN = SAMPLE_LIBRARY.cdn;

export const SAMPLE_URLS = {
  kick: `${SAMPLE_CDN}/BD/BD0025.WAV`,
  snare: `${SAMPLE_CDN}/SD/SD2575.WAV`,
  hat: `${SAMPLE_CDN}/CH/CH.WAV`,
  openhat: `${SAMPLE_CDN}/OH/OH75.WAV`,
  tom: `${SAMPLE_CDN}/MT/MT25.WAV`,
  cowbell: `${SAMPLE_CDN}/CB/CB.WAV`,
  clap: `${SAMPLE_CDN}/CP/CP.WAV`,
  rimshot: `${SAMPLE_CDN}/RS/RS.WAV`,
};

/**
 * Per-voice gain so the normalised 808 hits sit with the synth, under the
 * limiter. Balanced against the rendered peak/RMS of each WAV (see
 * scripts/balance): kick is the anchor, snare/clap/tom sit just under it,
 * hats and cowbell a step lower.
 */
const SAMPLE_GAIN = {
  kick: 1,
  snare: 0.78,
  hat: 0.68,
  openhat: 0.3,
  tom: 0.78,
  cowbell: 0.62,
  clap: 0.45,
  rimshot: 0.45,
};

/**
 * Playback rate per sample voice. The SD2575 snare sits above the old snare
 * pitch; 0.87 brings it into register and softens the snap. The clap speeds
 * up slightly: tighter tail and a bit more brightness.
 */
const SAMPLE_RATE = { snare: 0.87, clap: 1.15 };

/**
 * The 808 clap sample carries a long reverb tail; cap playback so the hit
 * reads tight. Other voices ring out naturally.
 */
const SAMPLE_DURATION = { clap: 0.24 };

/**
 * The 808 clap starts with a quiet flam and the loud burst arrives later.
 * Start playback 3 ms before that burst so the hit sits on the grid.
 * A file whose peak is already at the start is left alone.
 */
export function clapTrimStart(channel, sampleRate) {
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

function trimClap(tone, toneBuffer) {
  const audio = toneBuffer.get?.();
  if (!audio) return { buffer: toneBuffer, skipped: 0 };
  const skipped = clapTrimStart(audio.getChannelData(0), audio.sampleRate);
  if (skipped < 16) return { buffer: toneBuffer, skipped: 0 };
  const length = audio.length - skipped;
  const trimmed = new AudioBuffer({
    length,
    numberOfChannels: audio.numberOfChannels,
    sampleRate: audio.sampleRate,
  });
  for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
    trimmed.copyToChannel(audio.getChannelData(channel).subarray(skipped), channel);
  }
  const wrapped = new tone.ToneAudioBuffer();
  wrapped.set(trimmed);
  return { buffer: wrapped, skipped };
}

const POOL_SIZE = 4;
const LOAD_TIMEOUT_MS = 4000;

export const DRUM_PRESETS = {
  four: {
    id: 'four',
    label: 'Four',
    pattern: { kick: [0, 4, 8, 12], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], clap: [], openhat: [], tom: [], cowbell: [] },
  },
  break: {
    id: 'break',
    label: 'Break',
    pattern: { kick: [0, 3, 10], snare: [4, 12], hat: [2, 6, 8, 10, 14], clap: [4], openhat: [], tom: [], cowbell: [] },
  },
  offbeat: {
    id: 'offbeat',
    label: 'Offbeat',
    pattern: { kick: [0, 8], snare: [4, 12], hat: [2, 6, 10, 14], clap: [12], openhat: [6, 14], tom: [10], cowbell: [] },
  },
  drill: {
    id: 'drill',
    label: 'Drill',
    span: 32,
    repeat: 2,
    pattern: {
      // UK drill: hats run the tresillo 3+3+2 (0,3,6 | 8,11,14 per bar)
      // with a triplet roll closing each bar. The snare sits on beat 3
      // with a pickup on the back half of bar two, kicks stagger around
      // the backbeat, rimshot ticks answer the snare.
      kick: [0, 6, 10, 16, 22, 27],
      snare: [8, 24, 30],
      hat: [
        0, 3, 6, 8, 11, 14, { s: 15, d: 3 },
        16, 19, 22, 24, 27, 30, { s: 31, d: 3 },
      ],
      clap: [],
      openhat: [14, 26],
      tom: [],
      cowbell: [],
      rimshot: [3, 19, 28],
    },
  },
  dnb: {
    id: 'dnb',
    label: 'DnB',
    title: 'Drum & Bass',
    pattern: {
      // One bar: kick only on the 1, backbeat snare on 2 and again on the
      // 'and' after 3, ghost notes ride the clap voice in the 16th pockets
      // (the grid has no velocity, so the ghost lane borrows the clap),
      // hats on 8ths.
      kick: [0],
      snare: [4, 10],
      hat: [0, 2, 4, 6, 8, 10, 12, 14],
      clap: [7, 9, 13, 15],
      openhat: [],
      tom: [],
      cowbell: [],
      rimshot: [],
    },
  },
  jersey: {
    id: 'jersey',
    label: 'Jersey',
    title: 'Jersey Club',
    span: 32,
    repeat: 2,
    pattern: { kick: [0, 4, 8, 11, 16, 20, 24, 27, 30], snare: [], hat: [], clap: [], openhat: [], tom: [], cowbell: [] },
  },
  trap: {
    id: 'trap',
    label: 'Trap',
    span: 32,
    repeat: 2,
    pattern: {
      kick: [0, 10, 16, 26, 30],
      snare: [8, 24],
      // First bar rides eighths; the second runs sixteenths. { s, d: 3 } cells
      // are the closed-hat rolls — three hits squeezed into one step.
      hat: [
        0, 2, 4, 6, { s: 7, d: 3 }, 8, 10, 12, 14, { s: 15, d: 3 },
        16, 17, 18, 19, 20, 21, { s: 22, d: 3 }, 23, 24, 25, 26, 27, 28, 29, 30, { s: 31, d: 3 },
      ],
      clap: [],
      openhat: [4, 20],
      tom: [],
      cowbell: [],
    },
  },
  clear: {
    id: 'clear',
    label: 'Empty',
    pattern: { kick: [], snare: [], hat: [], clap: [], openhat: [], tom: [], cowbell: [] },
  },
};

/**
 * Repeat mode ("Off" / 1 bar / 2 bars) copies the first bars over the rest of
 * the loop. The span is only real when it is shorter than the grid — a 2-bar
 * repeat on a 2-bar loop changes nothing until the loop grows to 4 bars.
 */
export function repeatSpanSteps(mode, length) {
  const bars = Number(mode) || 0;
  const span = bars * PRESET_STEPS;
  return span > 0 && span < length ? span : 0;
}

/** Every step a write lands on while repeat is on: the whole mod-span class. */
export function repeatTargets(mode, length, step) {
  const span = repeatSpanSteps(mode, length);
  if (!span) return [step];
  const targets = [];
  for (let s = step % span; s < length; s += span) targets.push(s);
  return targets;
}

const DEFAULT_PATTERN = DRUM_PRESETS.break.pattern;

function cell(on = false, division = 1) {
  return { on: Boolean(on), division: division === 3 ? 3 : 1 };
}

function emptyGrid() {
  return Object.fromEntries(TRACKS.map(({ id }) => [id, Array.from({ length: STEPS }, () => cell())]));
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class DrumMachine {
  #tone;
  #voices = {};
  #pools = {};
  #cursors = {};
  #sampleGains = {};
  #snareShape;
  #snareAir;
  #clapShape;
  #clapLead = 0;
  #sequence = null;
  #output;
  /** Semitone offset shared by every voice, −12…+12. Sampled voices get it through playbackRate. */
  #pitch = 0;
  #grid = emptyGrid();
  #length = STEPS;
  #running = false;
  #onStep = null;
  #currentStep = -1;
  #paintTimers = new Set();
  #paintFrame = null;
  #sampleState = {
    mode: 'synth',
    usingSamples: false,
    fallback: true,
    tracks: Object.fromEntries(TRACKS.map(({ id }) => [id, 'synth'])),
    source: SAMPLE_LIBRARY.cdn,
    license: SAMPLE_LIBRARY.license,
  };

  constructor(engine, { pattern = DEFAULT_PATTERN } = {}) {
    this.#tone = engine.tone;
    this.#output = new this.#tone.Gain(1.35);

    this.#voices.kick = new this.#tone.MembraneSynth({
      pitchDecay: 0.03,
      octaves: 6,
      envelope: { attack: 0.001, decay: 0.34, sustain: 0 },
      volume: -4,
    }).connect(this.#output);

    // One shaper chain for both snare paths (sample pool and synth
    // fallback): pull down the low/mid body a touch so it stops pressing on
    // the ears, keep the snap's top smooth.
    this.#snareShape = new this.#tone.Filter({ type: 'lowshelf', frequency: 550, gain: -3, Q: 0.7 });
    this.#snareAir = new this.#tone.Filter({ type: 'highshelf', frequency: 3000, gain: -3, Q: 0.7 }).connect(this.#output);
    this.#snareShape.connect(this.#snareAir);

    this.#voices.snare = new this.#tone.NoiseSynth({
      noise: { type: 'white' },
      envelope: { attack: 0.001, decay: 0.16, sustain: 0 },
      volume: -5,
    }).connect(this.#snareShape);

    this.#voices.hat = new this.#tone.MetalSynth({
      envelope: { attack: 0.001, decay: 0.06, release: 0.01 },
      harmonicity: 5.1,
      resonance: 4000,
      octaves: 1.2,
      volume: -17,
    }).connect(this.#output);

    // Clap gets its own air shelf on both paths so the hit reads brighter
    // without raising the low body.
    this.#clapShape = new this.#tone.Filter({ type: 'highshelf', frequency: 2200, gain: 3.5, Q: 0.7 }).connect(this.#output);

    this.#voices.clap = new this.#tone.NoiseSynth({
      noise: { type: 'pink' },
      envelope: { attack: 0.002, decay: 0.16, sustain: 0 },
      volume: -3,
    }).connect(this.#clapShape);

    /**
     * The 808 open hat is the same metallic ping as the closed one with the
     * decay opened up — ~0.35 s of ring instead of a 60 ms tick. The pitch
     * drop is shallower so the hit reads 'held open'; modulationIndex is
     * pulled down because a long sustain turns the full FM clang harsh.
     */
    this.#voices.openhat = new this.#tone.MetalSynth({
      envelope: { attack: 0.001, decay: 0.35, release: 0.1 },
      harmonicity: 5.1,
      modulationIndex: 20,
      resonance: 3000,
      octaves: 0.6,
      volume: -18,
    }).connect(this.#output);

    /**
     * Mid-tom, not a floor sub: triggered around B2 (~124 Hz) with a two-
     * octave drop over 45 ms — the classic 808 'doom' — and a short body.
     */
    this.#voices.tom = new this.#tone.MembraneSynth({
      pitchDecay: 0.045,
      octaves: 2,
      envelope: { attack: 0.001, decay: 0.32, sustain: 0 },
      volume: -6,
    }).connect(this.#output);

    this.#voices.cowbell = new this.#tone.MetalSynth({
      envelope: { attack: 0.001, decay: 0.12, release: 0.02 },
      harmonicity: 12,
      resonance: 800,
      octaves: 0.4,
      volume: -20,
    }).connect(this.#output);

    /**
     * Rimshot: a hard woody tick, not a ring — the shortest MetalSynth
     * decay in the kit, tuned high with a small octave drop so it reads
     * as a stick on the rim instead of a bell.
     */
    this.#voices.rimshot = new this.#tone.MetalSynth({
      envelope: { attack: 0.001, decay: 0.035, release: 0.005 },
      harmonicity: 6.4,
      modulationIndex: 28,
      resonance: 1800,
      octaves: 0.5,
      volume: -16,
    }).connect(this.#output);

    for (const [track, steps] of Object.entries(pattern)) {
      for (const step of steps) this.setStep(track, step, true);
    }

    this.#sequence = new this.#tone.Sequence(
      (time, step) => this.#tick(time, step),
      Array.from({ length: STEPS }, (_, i) => i),
      '16n',
    );
  }

  /** Node to feed into the drum FX bus. */
  get output() {
    return this.#output;
  }

  get grid() {
    return this.#grid;
  }

  get length() {
    return this.#length;
  }

  /** Extend or shrink the drum loop without building a new voice. */
  setLength(length) {
    const next = normalizeLoopSteps(length);
    if (next === this.#length) return next;
    for (const row of Object.values(this.#grid)) {
      while (row.length < next) row.push(cell());
      if (row.length > next) row.length = next;
    }
    const wasRunning = this.#running;
    try {
      this.#sequence?.stop();
    } catch {
      // The sequence had not been started.
    }
    this.#sequence?.dispose();
    this.#length = next;
    this.#sequence = new this.#tone.Sequence(
      (time, step) => this.#tick(time, step),
      Array.from({ length: next }, (_, i) => i),
      '16n',
    );
    // start(0), not start(): the pattern index must stay the absolute
    // transport step or the drum grid, the bar readout and the note loop
    // drift apart by however far the transport had already run.
    if (wasRunning) this.#sequence.start(0);
    return next;
  }

  get currentStep() {
    return this.#currentStep;
  }

  /** Which voices are samples and which fell back to synthesis. */
  /** How many leading samples were cut from the clap so the hit is not late. */
  get clapLead() {
    return this.#clapLead;
  }

  get sampleState() {
    return {
      ...this.#sampleState,
      tracks: { ...this.#sampleState.tracks },
    };
  }

  onStep(callback) {
    this.#onStep = callback;
  }

  setStep(track, step, on, division = 1) {
    const row = this.#grid[track];
    if (!row || step < 0 || step >= this.#length) return null;
    row[step] = cell(on, division);
    return { ...row[step] };
  }

  /**
   * Off → one hit → triplet inside this cell only → off.
   * The triplet is three notes fitted into this step, so the next cell stays put.
   */
  cycleStep(track, step) {
    const current = this.#grid[track]?.[step];
    if (!current) return null;
    if (!current.on) return this.setStep(track, step, true, 1);
    if (current.division !== 3) return this.setStep(track, step, true, 3);
    return this.setStep(track, step, false, 1);
  }

  toggleStep(track, step) {
    const current = this.#grid[track]?.[step];
    return this.setStep(track, step, !current?.on, current?.division === 3 ? 3 : 1);
  }

  clear() {
    this.#grid = emptyGrid();
  }

  get running() {
    return this.#running;
  }

  get pitch() {
    return this.#pitch;
  }

  /**
   * Retune every drum voice by semitones. Sample pools take it as a
   * playbackRate multiplier; the pitched synth voices transpose their trigger
   * note. The noise voices (snare, clap) have no pitch to move on the synth
   * path — their samples still shift when loaded.
   */
  setPitch(semitones) {
    const next = Math.min(12, Math.max(-12, Math.round(Number(semitones) || 0)));
    if (next === this.#pitch) return this.#pitch;
    this.#pitch = next;
    const rate = Math.pow(2, next / 12);
    for (const [track, pool] of Object.entries(this.#pools)) {
      for (const player of pool) player.playbackRate = (SAMPLE_RATE[track] ?? 1) * rate;
    }
    return this.#pitch;
  }

  #pitched(note) {
    if (!this.#pitch) return note;
    return this.#tone.Frequency(note).transpose(this.#pitch).toNote();
  }

  start() {
    try {
      this.#sequence.stop();
    } catch {
      // The sequence had not been started.
    }
    this.#running = true;
    this.#sequence.start(0);
  }

  /** Stop ringing samples and synth drums without touching the pattern. */
  silence() {
    const when = Math.max(0, this.#tone.now());
    for (const pool of Object.values(this.#pools)) {
      for (const player of pool) {
        try {
          player.stop(when);
        } catch {
          // That player was already idle.
        }
      }
    }
    for (const voice of Object.values(this.#voices)) {
      try {
        voice.triggerRelease(when);
      } catch {
        // The fallback voice was already quiet.
      }
    }
  }

  stop() {
    this.#running = false;
    try {
      this.#sequence.stop();
    } catch {
      // Stopping before the transport clock has moved can ask the context for a
      // time a fraction of a sample below zero. The sequence is still halted.
    }
    this.#currentStep = -1;
    this.#cancelPaints();
    this.#onStep?.(-1);
  }

  /**
   * One frame per sounding step instead of a polling loop: the audio callback
   * runs ahead of time, so the repaint waits out the lookahead and then asks
   * for a single animation frame.
   */
  #schedulePaint(step, time) {
    if (!this.#onStep) return;
    const lead = (time - this.#tone.getContext().currentTime) * 1000;
    const timer = setTimeout(() => {
      this.#paintTimers.delete(timer);
      if (this.#paintFrame) cancelAnimationFrame(this.#paintFrame);
      this.#paintFrame = requestAnimationFrame(() => {
        this.#paintFrame = null;
        this.#onStep?.(step);
      });
    }, Math.max(0, lead));
    this.#paintTimers.add(timer);
  }

  #cancelPaints() {
    for (const timer of this.#paintTimers) clearTimeout(timer);
    this.#paintTimers.clear();
    if (this.#paintFrame) cancelAnimationFrame(this.#paintFrame);
    this.#paintFrame = null;
  }

  /**
   * Replace synthesised voices with a small pool of Players sharing one buffer.
   * The pool is allocated once; each hit only calls `start` on the next player.
   * A track that fails to load keeps its synthesised voice.
   */
  async loadSamples(urlsByTrack = SAMPLE_URLS) {
    const tracks = { ...this.#sampleState.tracks };
    await Promise.all(
      TRACKS.map(async ({ id }) => {
        const url = urlsByTrack[id];
        if (!url) {
          tracks[id] = 'synth';
          return;
        }
        try {
          const buffer = new this.#tone.ToneAudioBuffer();
          await withTimeout(buffer.load(url), LOAD_TIMEOUT_MS);
          if (!buffer.loaded || !(buffer.duration > 0)) throw new Error('empty buffer');
          let playBuffer = buffer;
          if (id === 'clap') {
            const trimmed = trimClap(this.#tone, buffer);
            playBuffer = trimmed.buffer;
            this.#clapLead = trimmed.skipped;
          }
          const gain = new this.#tone.Gain(SAMPLE_GAIN[id] ?? 0.7).connect(
            id === 'snare' ? this.#snareShape : id === 'clap' ? this.#clapShape : this.#output,
          );
          const pool = Array.from({ length: POOL_SIZE }, () => {
            const player = new this.#tone.Player();
            player.buffer = playBuffer;
            player.fadeOut = 0.008;
            player.playbackRate = SAMPLE_RATE[id] ?? 1;
            player.connect(gain);
            return player;
          });
          this.#pools[id] = pool;
          this.#cursors[id] = 0;
          this.#sampleGains[id] = gain;
          this.#voices[id]?.disconnect();
          this.#voices[id]?.dispose();
          delete this.#voices[id];
          tracks[id] = 'sample';
        } catch {
          tracks[id] = 'synth';
        }
      }),
    );

    const usingSamples = TRACKS.every(({ id }) => tracks[id] === 'sample');
    const anySample = TRACKS.some(({ id }) => tracks[id] === 'sample');
    this.#sampleState = {
      mode: usingSamples ? 'samples' : anySample ? 'mixed' : 'synth',
      usingSamples,
      fallback: !usingSamples,
      tracks,
      source: SAMPLE_LIBRARY.cdn,
      license: SAMPLE_LIBRARY.license,
    };
    return this.sampleState;
  }

  /**
   * One voice, one sound. Stop every player of this drum at the new hit,
   * then start a player from the pool that already exists. A triplet cannot
   * stack tails, and no Player is constructed here.
   */
  #triggerSample(track, time) {
    const pool = this.#pools[track];
    if (!pool?.length) return false;
    const when = Math.max(0, Number.isFinite(time) ? time : this.#tone.now());
    const index = this.#cursors[track] % pool.length;
    this.#cursors[track] += 1;
    const next = pool[index];
    for (const player of pool) {
      if (player === next) continue;
      try {
        player.stop(when);
      } catch {
        // That player is already silent.
      }
    }
    try {
      next.stop(Math.max(0, when - 0.001));
    } catch {
      // This player was idle, so the start below is its first hit.
    }
    const duration = SAMPLE_DURATION[track];
    if (duration) next.start(when, 0, duration);
    else next.start(when);
    return true;
  }

  /** Cut the synth fallback of this drum, then attack again on the same node. */
  #retriggerSynth(voice, time, attack) {
    if (!voice) return;
    const when = Math.max(0, Number.isFinite(time) ? time : 0);
    try {
      voice.triggerRelease(when);
    } catch {
      // The voice was silent. The attack below is the first hit.
    }
    attack();
  }

  #hit(track, time) {
    if (this.#triggerSample(track, time)) return;
    const voice = this.#voices[track];
    if (track === 'kick') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('C1'), time));
    else if (track === 'snare') this.#retriggerSynth(voice, time, () => voice.triggerAttack(time));
    else if (track === 'hat') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('G5'), time));
    else if (track === 'openhat') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('A5'), time));
    else if (track === 'tom') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('B2'), time));
    else if (track === 'cowbell') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('G5'), time));
    else if (track === 'clap') this.#retriggerSynth(voice, time, () => voice.triggerAttack(time));
    else if (track === 'rimshot') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('G6'), time));
  }

  #tick(time, step) {
    this.#currentStep = step;
    // One 16th in seconds without allocating a Tone.Time per tick.
    const slice = 15 / (this.#tone.getTransport().bpm.value || 120);
    for (const { id } of TRACKS) {
      const slot = this.#grid[id][step];
      if (!slot?.on) continue;
      const hits = slot.division === 3 ? 3 : 1;
      for (let i = 0; i < hits; i += 1) this.#hit(id, time + (slice * i) / hits);
    }
    this.#schedulePaint(step, time);
  }

  dispose() {
    this.stop();
    this.#sequence?.dispose();
    for (const voice of Object.values(this.#voices)) voice.dispose();
    for (const pool of Object.values(this.#pools)) for (const player of pool) player.dispose();
    for (const gain of Object.values(this.#sampleGains)) gain.dispose();
    this.#snareShape?.dispose();
    this.#snareAir?.dispose();
    this.#clapShape?.dispose();
    this.#output.dispose();
  }
}
```


## `src/audio/sampler.js` — 571 lines

```js
/**
 * Pad sampler — HOST audio side (Tone.js never loads on guests).
 *
 * Every sound pad has a hard-coded mode:
 *   'oneshot' — plays the buffer to its end; a re-trigger chokes that pad's
 *               own previous voice. Pads never cut each other.
 *   'gate'    — plays while held; release() fades it out. `spec.release`
 *               (seconds) overrides the default 60 ms fade-out tail.
 *
 * A pad may carry `bpm` — the source tempo stamped on the file. For those
 * pads `stretch` is LOCKED to the session tempo (`stretch = spec.bpm /
 * sessionBpm`, so a 105 bpm scratch plays faster at 120) and follows BPM
 * changes live. Edit gestures on them move pitch only — there is no manual
 * stretch on tempo-locked pads.
 *
 * A pad may also carry `sync` — a phase-locked loop pad (the BEAT drum
 * loop). The trigger position inside the session cycle decides the buffer
 * offset, so a hit that lands mid-bar enters the loop mid-bar instead of
 * restarting it, and the voice loops only `cycle` seconds of the source —
 * a 4-bar loop pad plays one bar while the session loops one bar. Callers
 * pass {phase, cycle} (seconds inside the session loop) — live hits read
 * the transport, recorded hits get it from their step.
 *
 * Per-pad tuning uses two independent axes of the GrainPlayer:
 *   `stretch` is a DURATION multiplier (×2 = twice as long, slower) — the
 *   GrainPlayer rate is speed, so it gets 1/stretch;
 *   `detune` shifts pitch without changing length.
 * Guests only send {sampleHit}/{sampleSolo}/{sampleTune} controls — all the
 * nodes below live on the host.
 *
 * Sources (meme sounds are user-provided downloads, documented in README):
 *   scratch-105.mp3 — "Scratch 105 bpm" by freesound_community, Pixabay Content License.
 *   boom-bap-90bpm.wav — "Bassy 90s Old School Boom Bap Drum Beat 90 BPM" by
 *                        Alabafruit, looperman.com (free for non-commercial
 *                        use per the site's terms); kept as WAV — an mp3's
 *                        encoder padding would skew the beat lock.
 *   vine-boom.mp3 — Vine app's stock dramatic bass hit, ~2014.
 *   anime-wow.mp3 — "Wow!" voice from Konami's Parodius! (1990), stock anime SFX;
 *                    file is cut at 2.35 s with a fade — the source rings ~4 s.
 *   omg-hell-nah.mp3 — "Oh my god bro, oh hell nah man" TikTok reaction (osofaneto, ~2019).
 *   cat-meow.mp3 — "Funny Cat Meow", Pixabay Content License.
 *   dog-bark.mp3 — "Dog Bark" by DRAGON-STUDIO, Pixabay Content License.
 *   bonk.mp3 — "Bonk Sound effect" by thecoolcookie17, Pixabay Content License.
 *   peanut-butter.mp3 — kid spells "Nutella" but says "peanut butter",
 *                    https://youtube.com/shorts/654nhKfz5Vs
 * All files are trimmed (no leading silence/room tone) and peak-normalized;
 * `gain` below matches perceived loudness (~-15.5 dBFS RMS after the
 * TARGET_PEAK normalization).
 */

export const SAMPLE_BANK = [
  { id: 'brah', label: 'BRUH', src: './samples/bruh.mp3', mode: 'oneshot', gain: 0.42 },
  { id: 'fah', label: 'FAH', src: './samples/fah.mp3', mode: 'oneshot', gain: 0.6 },
  { id: 'scratch105', label: 'SCR 105', src: './samples/scratch-105.mp3', mode: 'gate', bpm: 105, gain: 1.25 },
  { id: 'boombap', label: 'BEAT', src: './samples/boom-bap-90bpm.wav', mode: 'gate', bpm: 90, sync: true, gain: 1.2, guardHz: 45 },
  { id: 'vineboom', label: 'BOOM', src: './samples/vine-boom.mp3', mode: 'oneshot', gain: 0.5 },
  { id: 'animewow', label: 'WOW', src: './samples/anime-wow.mp3', mode: 'oneshot', gain: 0.5 },
  { id: 'omg', label: 'OMG', src: './samples/omg-hell-nah.mp3', mode: 'gate', gain: 0.9 },
  { id: 'meow', label: 'MEOW', src: './samples/cat-meow.mp3', mode: 'oneshot', gain: 0.75 },
  { id: 'bark', label: 'BARK', src: './samples/dog-bark.mp3', mode: 'oneshot' },
  { id: 'bonk', label: 'BONK', src: './samples/bonk.mp3', mode: 'oneshot' },
  { id: 'peanut', label: 'PEANUT', src: './samples/peanut-butter.mp3', mode: 'oneshot', gain: 0.375 },
];

export const SOLO_ACTION = 'solo';

/**
 * The 4×3 pad grid, row-major top → bottom. Empty objects are reserved slots —
 * new sounds are hard-coded in by filling a cell. The action cell 'solo' holds
 * every other voice muted while a finger is on it.
 */
export const SAMPLER_PAD_CELLS = [
  { sample: 'boombap' },
  { sample: 'vineboom' },
  { sample: 'animewow' },
  { sample: 'meow' },
  { sample: 'scratch105' },
  { sample: 'omg' },
  { sample: 'bonk' },
  { sample: 'bark' },
  { sample: 'brah' },
  { sample: 'fah' },
  { sample: 'peanut' },
  { action: SOLO_ACTION, label: 'SOLO' },
];

export const SAMPLE_PITCH_RANGE = 12;
export const SAMPLE_STRETCH_MIN = 0.5;
export const SAMPLE_STRETCH_MAX = 2;
export const SAMPLE_VOLUME_MAX = 2;

export function clampSamplePitch(value) {
  return Math.max(-SAMPLE_PITCH_RANGE, Math.min(SAMPLE_PITCH_RANGE, Math.round(Number(value) || 0)));
}

export function clampSampleStretch(value) {
  return Math.max(SAMPLE_STRETCH_MIN, Math.min(SAMPLE_STRETCH_MAX, Number(value) || 1));
}

export function clampSampleVolume(value) {
  const v = Number(value);
  return Number.isFinite(v) ? Math.max(0, Math.min(SAMPLE_VOLUME_MAX, v)) : 1;
}

/** Initial per-sample tuning, one entry per bank row. */
export function defaultSampleParams() {
  return Object.fromEntries(SAMPLE_BANK.map((spec) => [spec.id, { pitch: 0, stretch: 1, volume: 1 }]));
}

export function sampleLabel(id) {
  return SAMPLE_BANK.find((spec) => spec.id === id)?.label || String(id || '').toUpperCase();
}

export function sampleMode(id) {
  return SAMPLE_BANK.find((spec) => spec.id === id)?.mode || 'oneshot';
}

/** Source tempo of a tempo-locked pad, or 0 for free-stretch pads. */
export function sampleBpm(id) {
  return SAMPLE_BANK.find((spec) => spec.id === id)?.bpm || 0;
}

const VOICES_PER_PAD = 3;
const LOAD_TIMEOUT_MS = 5000;
const CHOKE_SECONDS = 0.014;
const GATE_RELEASE_SECONDS = 0.06;
/** ~-38 dBFS: above encoder noise, below any real transient. */
const SILENCE_FLOOR = 0.012;
const ONSET_BACKOFF_S = 0.005;
/**
 * Samples pitched down push their spectrum under the bass — the cut rises
 * gently so -12 st still leaves the kick region clear.
 */
const BASS_GUARD_HZ = 120;

function guardHz(pitch, base = BASS_GUARD_HZ) {
  return base * Math.pow(2, Math.max(0, -(pitch || 0)) / 24);
}

/** First sample above the noise floor → seconds, with a tiny pre-onset backoff. */
function onsetSeconds(buffer) {
  const audio = buffer?.get?.() ?? buffer;
  if (!audio?.length) return 0;
  let first = Infinity;
  for (let ch = 0; ch < audio.numberOfChannels; ch += 1) {
    const data = audio.getChannelData(ch);
    for (let i = 0; i < data.length; i += 1) {
      if (Math.abs(data[i]) > SILENCE_FLOOR) {
        first = Math.min(first, i);
        break;
      }
    }
  }
  if (!Number.isFinite(first) || first === 0) return 0;
  return Math.max(0, first / audio.sampleRate - ONSET_BACKOFF_S);
}

/**
 * Source loudness varies wildly between downloads — normalize every pad to a
 * common peak so no pad sounds flat or clipped next to the others.
 * `spec.gain` is an optional extra trim on top.
 */
const TARGET_PEAK = 0.62;
const NORM_MIN = 0.25;
const NORM_MAX = 4;

function peakAmplitude(buffer) {
  const audio = buffer?.get?.() ?? buffer;
  if (!audio?.length) return 0;
  let peak = 0;
  for (let ch = 0; ch < audio.numberOfChannels; ch += 1) {
    const data = audio.getChannelData(ch);
    for (let i = 0; i < data.length; i += 1) {
      const level = Math.abs(data[i]);
      if (level > peak) peak = level;
    }
  }
  return peak;
}

/** Param objects (GrainPlayer.playbackRate) and plain numbers both appear here. */
function setTarget(owner, key, value) {
  const target = owner[key];
  if (target && typeof target === 'object' && 'value' in target) target.value = value;
  else owner[key] = value;
}

export class PadSampler {
  #tone;
  #output;
  /** Session tempo — bpm-tagged pads stretch to it until hand-tuned. */
  #bpm = 96;
  /** sampleId → { spec, buffer, params, pool, cursor } */
  #pads = new Map();
  /** voiceId → { pad, slot } so loop/live voices can be cut by prefix. */
  #voices = new Map();
  /** Called with the sample id each time a pad actually sounds. */
  onFire = null;
  /** Called (sampleId, sounding) when a gate pad starts or stops sounding —
   *  loop playback included, so the UI can keep the pad lit for the ride. */
  onVoice = null;
  ready;

  constructor(engine, { params = {} } = {}) {
    this.#tone = engine.tone;
    this.#output = new this.#tone.Gain(1);
    for (const spec of SAMPLE_BANK) {
      this.#pads.set(spec.id, {
        spec,
        // High-pass per pad keeps the sampler from masking the bass; pitching
        // down lifts the cut a little (see guardHz).
        filter: new this.#tone.Filter(guardHz(clampSamplePitch(params[spec.id]?.pitch), spec.guardHz), 'highpass').connect(this.#output),
        offset: 0,
        params: {
          pitch: clampSamplePitch(params[spec.id]?.pitch),
          stretch: clampSampleStretch(params[spec.id]?.stretch),
          volume: clampSampleVolume(params[spec.id]?.volume ?? 1),
        },
        /** Peak-normalized level for the pad's voices (set after load). */
        vol: 1,
        /** Last emitted gate-sounding state — onVoice dedupes on it. */
        voiceOn: false,
        pool: [],
        cursor: 0,
      });
    }
    // Tempo-locked pads start already fitted to the session tempo.
    for (const pad of this.#pads.values()) {
      if (pad.spec.bpm) pad.params.stretch = this.#autoStretch(pad);
    }
    this.ready = this.#load();
  }

  /** The node the sampler feeds — wired straight to the master gain. */
  get output() {
    return this.#output;
  }

  /**
   * Mixer gate — a soloed instrument voice silences the sampler too (the
   * sampler has no own solo/mute flag; the pad's held SOLO is the opposite:
   * it mutes everything else, not this bus).
   */
  setAudible(on) {
    this.#output.gain.setTargetAtTime(on ? 1 : 0, this.#tone.now(), 0.02);
  }

  paramsOf(id) {
    const params = this.#pads.get(id)?.params;
    return params ? { ...params } : null;
  }

  /** The stretch a bpm-tagged pad wants at the current session tempo. */
  #autoStretch(pad) {
    return pad.spec.bpm ? clampSampleStretch(pad.spec.bpm / this.#bpm) : 1;
  }

  /**
   * The session tempo changed: re-fit every bpm-tagged pad — their stretch
   * is locked to the tempo, edits cannot override it. Returns the ids whose
   * stretch moved, so the caller can repaint badges and push the new params
   * to guests.
   */
  setBpm(bpm) {
    const next = Math.min(200, Math.max(40, Number(bpm) || 96));
    if (next === this.#bpm) return [];
    this.#bpm = next;
    const changed = [];
    for (const [id, pad] of this.#pads) {
      if (!pad.spec.bpm) continue;
      const stretch = this.#autoStretch(pad);
      if (stretch === pad.params.stretch) continue;
      pad.params.stretch = stretch;
      changed.push(id);
      for (const slot of pad.pool) {
        if (slot.sounding) setTarget(slot.player, 'playbackRate', 1 / pad.params.stretch);
      }
    }
    return changed;
  }

  /**
   * Back to neutral: pitch 0 and — for bpm-tagged pads — the tempo-matched
   * stretch again. Non-bpm pads get ×1.
   */
  resetParams(id) {
    const pad = this.#pads.get(id);
    if (!pad) return null;
    pad.params.pitch = 0;
    pad.params.stretch = this.#autoStretch(pad);
    pad.params.volume = 1;
    pad.filter.frequency.rampTo(guardHz(0, pad.spec.guardHz), 0.05);
    for (const slot of pad.pool) {
      if (!slot.sounding) continue;
      setTarget(slot.player, 'detune', 0);
      setTarget(slot.player, 'playbackRate', 1 / pad.params.stretch);
      slot.gain.gain.setTargetAtTime(pad.vol, this.#tone.now(), 0.03);
    }
    return { ...pad.params };
  }

  async #load() {
    const tone = this.#tone;
    await Promise.all(
      [...this.#pads.values()].map(async (pad) => {
        try {
          const buffer = new tone.ToneAudioBuffer();
          await Promise.race([
            buffer.load(pad.spec.src),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), LOAD_TIMEOUT_MS)),
          ]);
          if (!buffer.loaded || !(buffer.duration > 0)) throw new Error('empty buffer');
          pad.buffer = buffer;
          // Skip encoder delay and any leading hush baked into the file.
          pad.offset = onsetSeconds(buffer);
          const peak = peakAmplitude(buffer);
          if (peak > 0) {
            const norm = (TARGET_PEAK / peak) * (pad.spec.gain ?? 1);
            pad.vol = Math.max(NORM_MIN, Math.min(NORM_MAX, norm));
          }
          for (let i = 0; i < VOICES_PER_PAD; i += 1) {
            const gain = new tone.Gain(1).connect(pad.filter);
            const player = new tone.GrainPlayer({ grainSize: 0.16, overlap: 0.04, loop: false });
            player.buffer = buffer;
            player.connect(gain);
            const slot = { pad, player, gain, sounding: false, voiceId: null, startedAt: -Infinity };
            player.onstop = () => {
              // trigger() restarts a still-playing slot via stop(when)+start(when):
              // the retired source's onstop then echoes ~at the new voice's start
              // time and would wipe its flags — leaving a gate voice unstoppable
              // by releasePad and invisible to the choke (the "plays after
              // release and stacks" bug). player.state can't separate that echo
              // from a real buffer end (both read 'started' inside the lookahead
              // window), so compare against the last start: a genuine end lands
              // a whole voice length after it.
              if (this.#tone.now() - slot.startedAt < 0.12) return;
              slot.sounding = false;
              if (slot.voiceId && this.#voices.get(slot.voiceId)?.slot === slot) {
                this.#voices.delete(slot.voiceId);
              }
              slot.voiceId = null;
              this.#emitVoice(slot.pad);
            };
            pad.pool.push(slot);
          }
        } catch {
          // A missing file leaves the pad silent instead of breaking the boot.
        }
      }),
    );
    return this;
  }

  get loaded() {
    return [...this.#pads.values()].some((pad) => pad.pool.length > 0);
  }

  /** Gate pads report their sounding state once per actual change. */
  #emitVoice(pad) {
    if (pad.spec.mode !== 'gate') return;
    const on = pad.pool.some((slot) => slot.sounding);
    if (on === pad.voiceOn) return;
    pad.voiceOn = on;
    this.onVoice?.(pad.spec.id, on);
  }

  /** Any slot making sound — probes check ring-out survives mode switches. */
  get sounding() {
    return [...this.#pads.values()].some((pad) => pad.pool.some((slot) => slot.sounding));
  }

  /**
   * Last sync-window a pad triggered with ({offset, loopStart, loopEnd}) —
   * probe aid. `pos` is the sounding slot's real buffer position read off the
   * grain clock, so a mis-scaled start offset is observable.
   */
  syncOf(id) {
    const pad = this.#pads.get(id);
    if (!pad) return null;
    const slot = pad.pool.find((item) => item.sounding);
    const clock = slot?.player._clock;
    const pos = clock ? clock.getTicksAtTime(this.#tone.now()) * (slot.player._grainSize || 0) : null;
    return { ...(pad.lastSync || {}), pos: Number.isFinite(pos) ? pos : null };
  }

  /** Pad ids with a sounding slot — probe aid (sounding alone can't say which). */
  get soundingIds() {
    return [...this.#pads.entries()].filter(([, pad]) => pad.pool.some((slot) => slot.sounding)).map(([id]) => id);
  }

  /** Retune one pad. A voice that is still sounding follows the new values. */
  setParams(id, { pitch, stretch, volume } = {}) {
    const pad = this.#pads.get(id);
    if (!pad) return;
    if (pitch !== undefined) pad.params.pitch = clampSamplePitch(pitch);
    // Tempo-locked pads own their stretch — gestures cannot move it.
    if (stretch !== undefined && !pad.spec.bpm) {
      pad.params.stretch = clampSampleStretch(stretch);
    }
    if (volume !== undefined) pad.params.volume = clampSampleVolume(volume);
    pad.filter.frequency.rampTo(guardHz(pad.params.pitch, pad.spec.guardHz), 0.05);
    for (const slot of pad.pool) {
      if (!slot.sounding) continue;
      setTarget(slot.player, 'detune', pad.params.pitch * 100);
      setTarget(slot.player, 'playbackRate', 1 / pad.params.stretch);
      // Volume edits reach ringing voices too — a slot gain already fading
      // out on a choke/release keeps sounding=false, so it is skipped.
      slot.gain.gain.setTargetAtTime(pad.vol * pad.params.volume, this.#tone.now(), 0.03);
    }
  }

  /**
   * Fire a pad. One-shots choke only this pad's sounding voices — the fade is
   * on a per-slot Gain so the new voice (next pool slot) is never clipped.
   *
   * {phase, cycle} — seconds inside the session loop at `time`. Sync pads
   * (`spec.sync`, the BEAT loop) start at the matching buffer position and
   * loop only `cycle` seconds of the source, so a hit that lands mid-bar
   * continues the beat mid-bar and a 4-bar loop pad plays one bar while the
   * session loops one bar.
   */
  trigger(id, { time, id: voiceId, phase, cycle } = {}) {
    const pad = this.#pads.get(id);
    if (!pad?.pool.length) return false;
    const when = Math.max(0, Number.isFinite(time) ? time : this.#tone.now());
    for (const slot of pad.pool) {
      // `sounding` is the fast path; player.state also catches a voice whose
      // flag was wiped by a stale onstop, so a retrigger can never stack on
      // an untracked still-running source.
      if (!slot.sounding && slot.player.state !== 'started') continue;
      slot.sounding = false;
      if (slot.voiceId) {
        this.#voices.delete(slot.voiceId);
        slot.voiceId = null;
      }
      // Fade instead of stop(): the source rings to the buffer's end in
      // silence, so a rapid re-trigger never races a pending stop event.
      const gain = slot.gain.gain;
      gain.cancelScheduledValues(when);
      gain.setValueAtTime(gain.value, when);
      gain.linearRampToValueAtTime(0, when + CHOKE_SECONDS);
    }
    const slot = pad.pool[pad.cursor % pad.pool.length];
    pad.cursor += 1;
    const gain = slot.gain.gain;
    gain.cancelScheduledValues(when);
    gain.setValueAtTime(pad.vol * pad.params.volume, when);
    setTarget(slot.player, 'detune', pad.params.pitch * 100);
    setTarget(slot.player, 'playbackRate', 1 / pad.params.stretch);
    let offset = pad.offset;
    pad.lastSync = null;
    if (pad.spec.sync && pad.buffer) {
      // Buffer seconds move at 1/stretch — a session second covers 1/stretch
      // source seconds. The window is the session cycle in source seconds,
      // capped at what the file actually holds; a longer session cycle wraps
      // the beat's own 4 bars.
      const stretch = pad.params.stretch;
      const source = Math.max(0.05, pad.buffer.duration - pad.offset);
      const cycleBuf = Math.min(Number.isFinite(cycle) ? cycle / stretch : Infinity, source);
      const loopStart = pad.offset;
      const loopEnd = loopStart + Math.max(0.05, cycleBuf);
      offset = loopStart + (Number.isFinite(phase) ? (phase / stretch) % (loopEnd - loopStart) : 0);
      slot.player.loop = true;
      slot.player.loopStart = loopStart;
      slot.player.loopEnd = loopEnd;
      pad.lastSync = { offset, loopStart, loopEnd };
    } else if (slot.player.loop) {
      slot.player.loop = false;
    }
    try {
      // A release()/stopAll() stop scheduled in the slot's future would kill
      // the fresh start — pull any pending stop up to the trigger moment.
      slot.player.stop(when);
    } catch {
      // The slot was never started.
    }
    try {
      // GrainPlayer.start's offset is in *playback* seconds, not buffer
      // seconds: its grain clock maps the argument × playbackRate into the
      // buffer. Feed it offset × stretch or a tempo-stretched pad enters at
      // the wrong position.
      slot.player.start(when, offset * pad.params.stretch);
    } catch {
      return false;
    }
    slot.startedAt = when;
    slot.sounding = true;
    if (voiceId) {
      slot.voiceId = voiceId;
      this.#voices.set(voiceId, { pad: id, slot });
    }
    this.#emitVoice(pad);
    this.onFire?.(id);
    return true;
  }

  /** End a held ('gate') voice. One-shots are left to ring out. */
  release(voiceId, time) {
    const entry = this.#voices.get(voiceId);
    if (!entry) return;
    const pad = this.#pads.get(entry.pad);
    if (pad?.spec.mode !== 'gate') return;
    this.#stopSlot(entry.slot, time ?? this.#tone.now());
  }

  /**
   * A live finger lifted off a gate pad: cut its sounding slots — except any
   * that a recorded loop voice owns, those end on their own 'up' event.
   */
  releasePad(id, time) {
    const pad = this.#pads.get(id);
    if (pad?.spec.mode !== 'gate') return;
    const when = time ?? this.#tone.now();
    for (const slot of pad.pool) {
      if ((slot.sounding || slot.player.state === 'started') && !String(slot.voiceId || '').startsWith('loop:')) {
        this.#stopSlot(slot, when);
      }
    }
  }

  #stopSlot(slot, time) {
    const when = Math.max(0, time);
    const release = slot.pad.spec.release ?? GATE_RELEASE_SECONDS;
    if (slot.sounding || slot.player.state === 'started') {
      const gain = slot.gain.gain;
      gain.cancelScheduledValues(when);
      gain.setValueAtTime(gain.value, when);
      gain.linearRampToValueAtTime(0, when + release);
    }
    slot.sounding = false;
    if (slot.voiceId) {
      this.#voices.delete(slot.voiceId);
      slot.voiceId = null;
    }
    try {
      slot.player.stop(when + release);
    } catch {
      // Already idle.
    }
    this.#emitVoice(slot.pad);
  }

  /** Cut every voice whose id starts with `prefix` (e.g. `loop:peerId:`). */
  releaseMatching(prefix, time) {
    for (const [voiceId, entry] of this.#voices) {
      if (voiceId.startsWith(prefix)) this.#stopSlot(entry.slot, time ?? this.#tone.now());
    }
  }

  /** Hard stop for mode switches, park and dispose. */
  stopAll(time) {
    const when = Math.max(0, time ?? this.#tone.now());
    for (const pad of this.#pads.values()) {
      for (const slot of pad.pool) this.#stopSlot(slot, when);
    }
    this.#voices.clear();
  }

  dispose() {
    this.stopAll();
    for (const pad of this.#pads.values()) {
      for (const slot of pad.pool) {
        slot.player.dispose();
        slot.gain.dispose();
      }
      pad.pool = [];
      pad.filter.dispose();
    }
    this.#output.dispose();
  }
}
```
