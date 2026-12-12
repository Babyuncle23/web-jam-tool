import { normalizeLoopSteps } from './synth.js';
import { bakeKitBuffers, decodeCymbalBuffers, KIT_GAINS, KIT_WAVS, normalizeKit, trackLabel } from './drum-kits.js';

/**
 * Drum machine — HOST only.
 * 32-step editable grid. Every voice plays a baked AudioBuffer — Kit 1
 * upgrades to eight local one-shot WAVs, Kit 2 to three local cymbal WAVs
 * (with procedural fallbacks if a fetch fails). See audio/drum-kits.js.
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

const SLOTS_PER_TRACK = 3;
const CHOKE_SECONDS = 0.008;
const LOAD_TIMEOUT_MS = 4000;

/**
 * Closed and open hat are one instrument: a hit on either fades out whatever
 * is ringing in the other (classic choke group). Slots are shared, so a peer
 * choke only touches slots whose source is still sounding.
 */
const CHOKE_GROUPS = { hat: ['openhat'], openhat: ['hat'] };

/** Row label/short label for a track under a kit — cowbell reads as Ride on kit2. */
export function drumTrackLabel(kitId, track) {
  return trackLabel(kitId, track.id) ?? { label: track.label, shortLabel: track.shortLabel };
}

export const DRUM_PRESETS = {
  four: {
    id: 'four',
    label: 'Four',
    bpm: 120,
    pattern: { kick: [0, 4, 8, 12], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], clap: [], openhat: [], tom: [], cowbell: [] },
  },
  break: {
    id: 'break',
    label: 'Break',
    bpm: 120,
    pattern: { kick: [0, 3, 10], snare: [4, 12], hat: [2, 6, 8, 10, 14], clap: [4], openhat: [], tom: [], cowbell: [] },
  },
  offbeat: {
    id: 'offbeat',
    label: 'Offbeat',
    bpm: 123,
    pattern: { kick: [0, 8], snare: [4, 12], hat: [2, 6, 10, 14], clap: [12], openhat: [6, 14], tom: [10], cowbell: [] },
  },
  house: {
    id: 'house',
    label: 'House',
    bpm: 124,
    span: 32,
    repeat: 2,
    pattern: {
      // Classic house: four-on-the-floor kick, clap on 2 & 4, open hats on
      // the offbeats, ghost hats on the off-16ths (7/15/23/31), a rimshot
      // answer and a two-tom fill walking the bar seam.
      kick: [0, 4, 8, 12, 16, 20, 24, 28],
      snare: [30],
      hat: [0, 4, 7, 8, 12, 15, 16, 20, 23, 24, 28, 31],
      clap: [4, 12, 20, 28],
      openhat: [2, 6, 10, 14, 18, 22, 26, 30],
      tom: [14, 29],
      cowbell: [],
      rimshot: [11, 22],
    },
  },
  techno: {
    id: 'techno',
    label: 'Techno',
    bpm: 135,
    span: 32,
    repeat: 2,
    pattern: {
      // Driving techno: relentless 16th hats with two breathers per bar,
      // kick skips step 30 so the loop seam has a pickup, clap holds the
      // backbeat, toms and rims keep the machine moving. The single
      // snare-31 pickup keeps the grid visibly apart from four-on-floor.
      kick: [0, 4, 8, 12, 16, 20, 24, 28, 30],
      snare: [31],
      hat: [
        0, 1, 3, 4, 5, 7, 8, 9, 11, 12, 13, 15,
        16, 17, 19, 20, 21, 23, 24, 25, 27, 28, 29, 31,
      ],
      clap: [4, 12, 20, 28],
      openhat: [2, 6, 10, 14, 18, 22, 26, 30],
      tom: [3, 10, 19, 26],
      cowbell: [],
      rimshot: [6, 22],
    },
  },
  drill: {
    id: 'drill',
    label: 'Drill',
    bpm: 142,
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
  trap: {
    id: 'trap',
    label: 'Trap',
    bpm: 140,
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
  dnb: {
    id: 'dnb',
    label: 'DnB',
    title: 'Drum & Bass',
    bpm: 174,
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
    bpm: 140,
    span: 32,
    repeat: 2,
    pattern: { kick: [0, 4, 8, 11, 16, 20, 24, 27, 30], snare: [], hat: [], clap: [], openhat: [], tom: [], cowbell: [] },
  },
  clear: {
    id: 'clear',
    label: 'Empty',
    // API/codec/centroid only — clearing is the 🗑 button's job, so this
    // preset stays out of the genre chip grid.
    hidden: true,
    bpm: 96,
    pattern: { kick: [], snare: [], hat: [], clap: [], openhat: [], tom: [], cowbell: [] },
  },
};

/** Genre tempo per preset — the single source of truth for the tempo hint. */
export const DRUM_PRESET_BPM = Object.fromEntries(
  Object.values(DRUM_PRESETS).map((p) => [p.id, p.bpm]),
);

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


export class DrumMachine {
  #tone;
  #slots = {};
  #buffers = {};
  #cursors = {};
  #sampleGains = {};
  /** `${kitId}@${sampleRate}` → { buffers, wavsLoaded } — a baked buffer is bound to its rate. */
  #kitCache = new Map();
  #kit = 'kit1';
  #sequence = null;
  #output;
  /** Semitone offset shared by every voice, −12…+12, applied as playbackRate. */
  #pitch = 0;
  #grid = emptyGrid();
  #length = STEPS;
  #running = false;
  #onStep = null;
  #engine;
  #currentStep = -1;
  #sampleState = {
    mode: 'kit',
    kit: 'kit1',
    usingSamples: false,
    fallback: false,
    tracks: Object.fromEntries(TRACKS.map(({ id }) => [id, 'pending'])),
  };

  constructor(engine, { pattern = DEFAULT_PATTERN } = {}) {
    this.#engine = engine;
    this.#tone = engine.tone;
    this.#output = new this.#tone.Gain(0.85);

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

  get kit() {
    return this.#kit;
  }

  /** Row labels under the active kit — the 7th row reads 'Ride' on kit2. */
  get trackLabels() {
    return Object.fromEntries(TRACKS.map((t) => [t.id, drumTrackLabel(this.#kit, t)]));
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

  /** Retune every drum voice by semitones — a playbackRate on live sources. */
  setPitch(semitones) {
    const next = Math.min(12, Math.max(-12, Math.round(Number(semitones) || 0)));
    if (next === this.#pitch) return this.#pitch;
    this.#pitch = next;
    const rate = Math.pow(2, next / 12);
    for (const slots of Object.values(this.#slots)) {
      for (const slot of slots) {
        if (slot.source) slot.source.playbackRate.setValueAtTime(rate, this.#tone.now());
      }
    }
    return this.#pitch;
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

  /** Stop ringing samples without touching the pattern. */
  silence() {
    const when = Math.max(0, this.#tone.now());
    for (const slots of Object.values(this.#slots)) {
      for (const slot of slots) this.#chokeSlot(slot, when);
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
   * One repaint per sounding step, keyed to the audio clock: the machine's
   * own context.draw fires the callback on the context tick just before the
   * hit sounds (~8 ms of anticipation), replacing the manual setTimeout +
   * rAF hop. Tone.Draw — the module-level const — is bound to the default
   * context a lite swap parks, so its clock would freeze the UI; the node's
   * own Draw always ticks where the sequence does. The #onStep guard keeps
   * Tone.Offline exports — which never wire a step callback — away from
   * Draw entirely. The paint lands on the audible clock: Draw ticks on the
   * render clock, audibleDelay ahead of the speaker, so the step flash led
   * the beat by 40-70 ms and aimed visual players' taps a 16th early. The
   * callback hears `at`, not `time`, so the carrier's frac anchors at the
   * heard boundary; engines without audibleDelay (offline export) keep
   * render-time paint.
   */
  #schedulePaint(step, time) {
    if (!this.#onStep) return;
    const delay = Math.min(0.35, Math.max(0, Number(this.#engine?.audibleDelay?.()) || 0));
    const at = time + delay;
    this.#output.context.draw.schedule(() => this.#onStep?.(step, at), at);
  }

  #cancelPaints() {
    // Draw.schedule returns no per-event handle — cancel(after) is wholesale.
    // cancel(0), not cancel(now): now() includes lookAhead and would leave a
    // paint already queued inside [currentTime, currentTime + lookAhead].
    // Nothing else in the app uses Draw, so clearing all of it is safe.
    this.#output.context.draw.cancel(0);
  }

  /**
   * A track's slot pool: one per-track gain (the kit's musical balance) and
   * SLOTS_PER_TRACK choke slots feeding it. Allocated lazily so a machine
   * that never loads a kit stays node-free.
   */
  #ensureSlots(track) {
    if (this.#slots[track]) return;
    const gain = new this.#tone.Gain(0.7).connect(this.#output);
    this.#sampleGains[track] = gain;
    const rawCtx = this.#output.context.rawContext;
    this.#slots[track] = Array.from({ length: SLOTS_PER_TRACK }, () => {
      const slotGain = rawCtx.createGain();
      slotGain.connect(gain.input ?? gain);
      return { gain: slotGain, source: null };
    });
    this.#cursors[track] = 0;
  }

  #applyKitGains(kit) {
    const gains = KIT_GAINS[kit] ?? {};
    for (const { id } of TRACKS) this.#sampleGains[id].gain.value = gains[id] ?? 0.4;
  }

  /**
   * Bake (or restore from cache) every voice of `kitId` and swap the buffers
   * the slots play, then fetch the kit's local WAVs (Kit 1: all eight
   * voices; Kit 2: its three cymbals). While they are in flight — or
   * forever, if the fetch fails — those tracks keep the procedural bakes,
   * so no voice is ever silent. Buffers and decoded WAVs cache per
   * `${kitId}@${sampleRate}`: a rebuilt view on a differently rated context
   * re-bakes instead of playing a buffer at the wrong pitch.
   */
  async loadKit(kitId = this.#kit) {
    const kit = normalizeKit(kitId);
    const ctx = this.#output.context;
    const wavs = KIT_WAVS[kit] ?? {};
    const key = `${kit}@${ctx.rawContext.sampleRate}`;
    let entry = this.#kitCache.get(key);
    if (!entry) {
      entry = { buffers: bakeKitBuffers(kit, ctx), wavsLoaded: false };
      this.#kitCache.set(key, entry);
    }
    const tracks = {};
    for (const { id } of TRACKS) {
      this.#buffers[id] = entry.buffers[id];
      this.#ensureSlots(id);
      tracks[id] = wavs[id] && entry.wavsLoaded ? 'wav' : 'baked';
    }
    this.#kit = kit;
    this.#applyKitGains(kit);
    let fallback = false;

    if (!entry.wavsLoaded) {
      try {
        const decoded = await decodeCymbalBuffers(ctx, { timeoutMs: LOAD_TIMEOUT_MS, kit });
        for (const [track, buffer] of Object.entries(decoded)) {
          entry.buffers[track] = buffer;
          this.#buffers[track] = buffer;
          tracks[track] = 'wav';
        }
        entry.wavsLoaded = true;
      } catch {
        fallback = true;
      }
    }
    if (!entry.wavsLoaded) fallback = true;

    this.#sampleState = { mode: 'kit', kit, usingSamples: true, fallback, tracks };
    return this.sampleState;
  }

  /**
   * Fade the slot's still-running source out over ~8 ms and stop it just
   * after, so a retrigger never races a pending end or stacks tails.
   * `cancelAndHoldAtTime` freezes the value mid-ramp (Chrome 133+); the
   * fallback re-anchors on the computed value instead.
   */
  #chokeSlot(slot, when) {
    const prev = slot.source;
    if (!prev) return;
    slot.source = null;
    const param = slot.gain.gain;
    if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(when);
    else {
      param.cancelScheduledValues(when);
      param.setValueAtTime(param.value, when);
    }
    param.linearRampToValueAtTime(0, when + CHOKE_SECONDS);
    try {
      prev.stop(when + CHOKE_SECONDS + 0.001);
    } catch {
      // That source was already silent.
    }
  }

  /**
   * One voice, one sound: choke the track's sounding slots (and its choke
   * group's), then start a fresh AudioBufferSourceNode on the next gain
   * slot. No Tone.Player — the slot is just a GainNode and the buffer is
   * shared. A track may hold a round-robin array of buffers (kit2 clap);
   * with SLOTS_PER_TRACK === variations each variation owns a slot.
   */
  #triggerSample(track, time) {
    const slots = this.#slots[track];
    const stored = this.#buffers[track];
    if (!slots?.length || !stored) return false;
    const when = Math.max(0, Number.isFinite(time) ? time : this.#tone.now());
    for (const slot of slots) this.#chokeSlot(slot, when);
    for (const peer of CHOKE_GROUPS[track] ?? []) {
      for (const slot of this.#slots[peer] ?? []) this.#chokeSlot(slot, when);
    }
    const index = this.#cursors[track];
    this.#cursors[track] += 1;
    const slot = slots[index % slots.length];
    const buffer = Array.isArray(stored) ? stored[index % stored.length] : stored;
    const param = slot.gain.gain;
    if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(when);
    else {
      param.cancelScheduledValues(when);
      param.setValueAtTime(param.value, when);
    }
    param.setValueAtTime(1, when);
    const source = this.#output.context.rawContext.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = Math.pow(2, this.#pitch / 12);
    source.connect(slot.gain);
    source.onended = () => {
      if (slot.source === source) slot.source = null;
      source.disconnect();
    };
    slot.source = source;
    source.start(when);
    return true;
  }

  #hit(track, time) {
    /** Kick hits also fire the low-end sidechain hook: the instrument bus
     * dips its bass duck at this same transport time (host wires
     * onKick → bus.duckLowEnd; unassigned → plain hit). */
    if (this.#triggerSample(track, time) && track === 'kick') this.onKick?.(time);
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
    for (const slots of Object.values(this.#slots)) {
      for (const slot of slots) {
        try {
          slot.source?.stop();
        } catch {
          // That source was already idle.
        }
        slot.source?.disconnect();
        slot.gain.disconnect();
      }
    }
    for (const gain of Object.values(this.#sampleGains)) gain.dispose();
    this.#kitCache.clear();
    this.#output.dispose();
  }
}
