/**
 * Polyphonic touch synth — HOST only.
 * Guests import the pure helpers (resolveGesture, names, scales) so the chord
 * label is computed by the same function that chooses the sounding notes.
 * Audio nodes are built once in the constructor and reused for every touch.
 */
import { sampleMode } from './sampler.js';
import {
  createNativeVoices,
  EIGHT_PRESETS,
  EIGHT_PRESET_IDS,
  eightCutScale,
  eightPresetIndex,
} from './native-synth.js';
export { EIGHT_PRESET_IDS, EIGHT_PRESET_LABELS } from './native-synth.js';


export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  pentatonic: [0, 2, 4, 7, 9],
};

export const SCALE_LABELS = {
  major: 'Major',
  minor: 'Minor',
  pentatonic: 'Pentatonic',
};

export const PLAY_MODES = ['single', 'chords'];

/**
 * Velocity multipliers per instrument per play mode. Pad chords duck under
 * the mix while a lone pad note rides above; a single kalimba pluck reads
 * thin without the lift, and organ chords stack several voices into a loud
 * block so they get trimmed.
 */
export const MODE_VELOCITY = {
  pad: { chords: 0.57, single: 1.18 },
  kalimba: { single: 1.3, chords: 0.68 },
  organ: { chords: 0.7 },
  synth: { chords: 0.62 },
  '808': { single: 1.0 },
};

export const INSTRUMENTS = [
  { id: 'pad', label: 'Pad' },
  { id: 'bass', label: 'Bass' },
  { id: 'organ', label: 'Organ' },
  { id: 'kalimba', label: 'Kalimba' },
  { id: 'synth', label: 'Synth' },
  { id: '808', label: '808' },
];

export const INSTRUMENT_COLORS = {
  pad: '#2f8f55',
  bass: '#c4512c',
  organ: '#3d6f9a',
  kalimba: '#e0a12e',
  synth: '#6b4423',
  '808': '#d63384',
  sampler: '#7c53b8',
};

/** Mono-stack instruments: single-mode only, one gliding voice each. */
const MONO_INSTRUMENT_IDS = new Set(['bass', '808']);
export const isMonoInstrument = (id) => MONO_INSTRUMENT_IDS.has(id);

export const INSTRUMENT_IDS = INSTRUMENTS.map((item) => item.id);

/** The Notes sheet can browse sampler hits as a lane instrument of its own. */
export const SAMPLER_INSTRUMENT = 'sampler';

export const DEFAULT_OCTAVE = 3;

/** Bass sits one octave under the organ; pad, kalimba and synth sit one above. The slider can move them later. */
export function defaultOctaves() {
  return {
    pad: DEFAULT_OCTAVE + 1,
    bass: DEFAULT_OCTAVE - 1,
    organ: DEFAULT_OCTAVE,
    kalimba: DEFAULT_OCTAVE + 1,
    synth: DEFAULT_OCTAVE + 1,
    '808': DEFAULT_OCTAVE - 1,
  };
}

/** Root of the octave this instrument usually sounds in. Bass defaults to C2, organ to C3, the others to C4. */
export function instrumentHomeMidi(root, octave) {
  const name = NOTE_NAMES.includes(root) ? root : 'C';
  const register = Math.min(6, Math.max(1, Math.round(Number(octave)) || DEFAULT_OCTAVE));
  return noteNameToMidi(name, register);
}
/** One bar is 16 sixteenths. Loops are only 1, 2 or 4 bars, and they start at 2. */
export const LOOP_STEPS = 32;
export const LOOP_STEPS_MAX = 64;
const LOOP_CYCLE = [32, 64, 16];

export function normalizeLoopSteps(steps) {
  const bars = Math.round((Number(steps) || LOOP_STEPS) / 16);
  if (bars >= 3) return 64;
  if (bars <= 1) return 16;
  return 32;
}

/** 2 bars → 4 → 1 → 2. The button shows the length before the tap. */
export function nextLoopSteps(steps) {
  const current = normalizeLoopSteps(steps);
  const index = LOOP_CYCLE.indexOf(current);
  return LOOP_CYCLE[(index < 0 ? 0 : index + 1) % LOOP_CYCLE.length];
}

export function barCountLabel(steps) {
  const bars = normalizeLoopSteps(steps) / 16;
  return bars === 1 ? '1 bar' : `${bars} bars`;
}

/**
 * When a loop note should fire. Transport bar 0 is bar 1 of the loop, so a
 * strip at the start of the grid sounds on the first pass. `nowTicks` only
 * pushes a missed step to the next cycle; it does not shift the phase.
 */
export function loopEventTicks(step, loopSteps, nowTicks = 0, ppq = 192) {
  const bars = Math.max(1, Math.round(normalizeLoopSteps(loopSteps) / 16));
  const ticksPerBar = ppq * 4;
  const safeStep = Math.max(0, Math.round(Number(step) || 0));
  const barOffset = Math.floor(safeStep / 16) % bars;
  const local = safeStep % 16;
  const loopTicks = bars * ticksPerBar;
  let startTicks = barOffset * ticksPerBar + local * (ppq / 4);
  const now = Math.max(0, Number(nowTicks) || 0);
  if (startTicks < now) {
    startTicks += (Math.floor((now - startTicks) / loopTicks) + 1) * loopTicks;
  }
  return {
    startTicks,
    bars,
    beat: Math.floor(local / 4),
    sixteenth: local % 4,
  };
}

const A4_MIDI = 69;
const A4_HZ = 440;

/** Scale degrees stacked on the chord root. Every step stays inside the host scale. */
const EXTENSION_DEGREES = {
  triad: [0, 2, 4],
  sus2: [0, 1, 4],
  sus4: [0, 3, 4],
  seventh: [0, 2, 4, 6],
  ninth: [0, 2, 4, 6, 8],
};

const CHORD_SYMBOLS = {
  '0,4,7': (root) => `${root} Maj`,
  '0,3,7': (root) => `${root}m`,
  '0,3,6': (root) => `${root}dim`,
  '0,4,8': (root) => `${root}aug`,
  '0,2,7': (root) => `${root} sus2`,
  '0,5,7': (root) => `${root} sus4`,
  '0,7': (root) => `${root}5`,
  '0,4,7,11': (root) => `${root}maj7`,
  '0,3,7,10': (root) => `${root}m7`,
  '0,4,7,10': (root) => `${root}7`,
  '0,3,6,10': (root) => `${root}m7b5`,
  '0,4,7,9': (root) => `${root}6`,
  '0,3,7,9': (root) => `${root}m6`,
  '0,2,4,7,11': (root) => `${root}maj9`,
  '0,2,3,7,10': (root) => `${root}m9`,
  '0,2,4,7,10': (root) => `${root}9`,
  '0,2,3,6,10': (root) => `${root}m9b5`,
  '0,2,4,7': (root) => `${root} add9`,
  '0,2,3,7': (root) => `${root}m add9`,
};

/** Equal temperament, exact: f = 440 · 2^((m − 69) / 12). */
export function midiToFrequency(midi) {
  return A4_HZ * Math.pow(2, (midi - A4_MIDI) / 12);
}

export function noteNameToMidi(name, octave) {
  const index = NOTE_NAMES.indexOf(name);
  if (index < 0) throw new RangeError(`Unknown note name: ${name}`);
  return (octave + 1) * 12 + index;
}

export function midiToName(midi) {
  const rounded = Math.round(midi);
  const pc = mod12(rounded);
  const octave = Math.floor(rounded / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

function mod12(value) {
  return ((value % 12) + 12) % 12;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, Number(value) || 0));
}

/** Degree → midi, wrapping octaves so the scale keeps climbing past its last step. */
export function scaleDegreeToMidi(rootMidi, scale, degree) {
  const steps = SCALES[scale] ?? SCALES.major;
  const octave = Math.floor(degree / steps.length);
  const index = ((degree % steps.length) + steps.length) % steps.length;
  return rootMidi + steps[index] + octave * 12;
}

export function scalePitchClasses(root, scale) {
  const rootPc = NOTE_NAMES.indexOf(root);
  const steps = SCALES[scale] ?? SCALES.major;
  return new Set(steps.map((step) => mod12(rootPc + step)));
}

/** (root, scale) → 12-bit mask of in-scale pitch classes — built once per pair. */
const SCALE_PC_MASKS = new Map();

function scalePcMask(root, scale) {
  const key = `${root}|${scale}`;
  let mask = SCALE_PC_MASKS.get(key);
  if (mask === undefined) {
    mask = 0;
    const rootPc = NOTE_NAMES.indexOf(root);
    for (const step of SCALES[scale] ?? SCALES.major) mask |= 1 << mod12(rootPc + step);
    SCALE_PC_MASKS.set(key, mask);
  }
  return mask;
}

export function midiInScale(midi, root, scale) {
  const pc = mod12(Math.round(Number(midi)));
  return (scalePcMask(root, scale) & (1 << pc)) !== 0;
}

/**
 * One pad column → the scale note a finger there voices, for the label rail
 * the pad renderer bakes into its offscreen grid. `role` is 'root' on the
 * tonic columns, 'fifth' on the perfect fifth, 'step' elsewhere; only roots
 * carry the octave number in `label`. `register` is the picked instrument's
 * octave slider value, clamped like instrumentHomeMidi().
 */
export function padScaleColumns(root, scale, register, columns = 12) {
  const name = NOTE_NAMES.includes(root) ? root : 'C';
  const steps = SCALES[scale] ? scale : 'major';
  const octave = Number.isFinite(Number(register))
    ? Math.min(6, Math.max(1, Math.round(Number(register))))
    : DEFAULT_OCTAVE;
  const rootMidi = noteNameToMidi(name, octave);
  const count = Math.max(1, Math.round(Number(columns)) || 12);
  const labels = [];
  for (let degree = 0; degree < count; degree += 1) {
    const midi = scaleDegreeToMidi(rootMidi, steps, degree);
    const interval = mod12(midi - rootMidi);
    const role = interval === 0 ? 'root' : interval === 7 ? 'fifth' : 'step';
    const noteName = NOTE_NAMES[mod12(midi)];
    labels.push({
      degree,
      midi,
      interval,
      role,
      name: noteName,
      label: role === 'root' ? midiToName(midi) : noteName,
    });
  }
  return labels;
}

/**
 * Chords mode, bottom → top: triad, sus2, sus4, seventh, ninth.
 * The split inside the sus band is how both suspensions stay reachable.
 * The pad renderer draws these same edges, so they are exported.
 */
export const CHORD_ZONE_EDGES = [0.25, 0.375, 0.5, 0.75];

export function extensionFromY(y) {
  const clamped = clamp01(y);
  if (clamped < CHORD_ZONE_EDGES[0]) return 'triad';
  if (clamped < CHORD_ZONE_EDGES[1]) return 'sus2';
  if (clamped < CHORD_ZONE_EDGES[2]) return 'sus4';
  if (clamped < CHORD_ZONE_EDGES[3]) return 'seventh';
  return 'ninth';
}

export function normalizeInstrument(instrument) {
  if (instrument === 'piano') return 'synth';
  return INSTRUMENT_IDS.includes(instrument) ? instrument : 'pad';
}

/**
 * Loop events keep 'sampler' verbatim — hits are not playable pad voices, but
 * they are stored and cleared as their own instrument. normalizeInstrument()
 * would alias them to 'pad' and clear/history calls would confuse the two.
 */
export function storedInstrument(instrument) {
  return instrument === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : normalizeInstrument(instrument);
}

/**
 * Letter name of whatever will actually sound. `rootMidi` is the scale-degree
 * root (an inversion stays Am7, not a new chord).
 */
export function chordLabel(rootMidi, midis) {
  const rootName = NOTE_NAMES[mod12(rootMidi)];
  const intervals = [...new Set(midis.map((midi) => mod12(midi - rootMidi)))].sort((a, b) => a - b);
  const named = CHORD_SYMBOLS[intervals.join(',')];
  if (named) return named(rootName);
  const heard = [];
  const seen = new Set();
  const push = (name) => {
    if (!seen.has(name)) {
      seen.add(name);
      heard.push(name);
    }
  };
  if (midis.some((midi) => mod12(midi) === mod12(rootMidi))) push(rootName);
  for (const midi of midis) push(NOTE_NAMES[mod12(midi)]);
  return heard.join(' ');
}

/**
 * The one mapping from a finger to a label and to the notes that will sound.
 * Host playback and the guest caption both call this.
 * Bass is always one scale degree. Its register is the octave passed in,
 * which defaults two octaves below the other instruments.
 */
function storedDegree(degree) {
  if (degree == null || degree === '') return undefined;
  const number = Number(degree);
  if (!Number.isFinite(number)) return undefined;
  return Math.min(48, Math.max(-24, Math.round(number)));
}

/** Exact note pitch. Scale degree is not a substitute for C versus D#. */
function storedMidi(midi) {
  if (midi == null || midi === '') return undefined;
  const number = Number(midi);
  if (!Number.isFinite(number)) return undefined;
  return Math.min(127, Math.max(0, Math.round(number)));
}

export function resolveGesture({
  x = 0.5,
  y = 0.5,
  mode = 'single',
  root = 'C',
  scale = 'major',
  octave,
  range = 12,
  instrument = 'pad',
  direction = 'down',
  degree,
  midi,
} = {}) {
  const safeInstrument = normalizeInstrument(instrument);
  const exactMidi = storedMidi(midi);
  if (exactMidi != null) {
    const frequency = midiToFrequency(exactMidi);
    return {
      label: midiToName(exactMidi),
      extension: null,
      degree: storedDegree(degree) ?? 0,
      mode: 'single',
      instrument: safeInstrument,
      direction: direction === 'up' ? 'up' : 'down',
      stringed: false,
      harmonicRoot: exactMidi,
      harmonicMidis: [exactMidi],
      soundingMidis: [exactMidi],
      notes: [{ frequency }],
      frequencies: [frequency],
    };
  }
  const safeMode = mode === 'chords' ? 'chords' : 'single';
  const register = Number.isFinite(Number(octave))
    ? Number(octave)
    : defaultOctaves()[safeInstrument];
  const rootMidi = noteNameToMidi(root, register);
  const explicitDegree = storedDegree(degree);
  const resolvedDegree = explicitDegree == null
    ? Math.min(range - 1, Math.max(0, Math.floor(clamp01(x) * range)))
    : explicitDegree;
  const degreeValue = resolvedDegree;
  const extension = safeMode === 'chords' ? extensionFromY(y) : null;
  const harmonicRoot = scaleDegreeToMidi(rootMidi, scale, degreeValue);
  const harmonicMidis =
    safeMode === 'chords'
      ? EXTENSION_DEGREES[extension].map((offset) => scaleDegreeToMidi(rootMidi, scale, degreeValue + offset))
      : [harmonicRoot];

  const bass = isMonoInstrument(safeInstrument);
  const placements = bass ? [{ midi: harmonicRoot }] : harmonicMidis.map((midi) => ({ midi }));

  const soundingMidis = placements.map((note) => note.midi);
  const label = !bass && safeMode === 'chords' ? chordLabel(harmonicRoot, soundingMidis) : midiToName(soundingMidis[0]);

  return {
    label,
    extension: bass ? null : extension,
    degree: degreeValue,
    mode: safeMode,
    instrument: safeInstrument,
    direction: direction === 'up' ? 'up' : 'down',
    stringed: false,
    harmonicRoot,
    harmonicMidis: bass ? [harmonicRoot] : harmonicMidis,
    soundingMidis,
    notes: placements.map((note) => ({
      index: note.index,
      frequency: midiToFrequency(note.midi),
    })),
    frequencies: placements.map((note) => midiToFrequency(note.midi)),
  };
}

/** Scale degrees of a chord, root first. Bass and single notes stay one degree. */
export function chordToneDegrees(gesture) {
  if (!gesture || isMonoInstrument(gesture.instrument) || gesture.mode !== 'chords') {
    return [gesture?.degree ?? 0];
  }
  const offsets = EXTENSION_DEGREES[gesture.extension] ?? EXTENSION_DEGREES.triad;
  return offsets.map((offset) => gesture.degree + offset);
}

/**
 * Scale degree whose sounding pitch is closest to `targetMidi`.
 * A tie keeps the degree in the drag direction, so G4 can move to A4 or F4.
 * Live pad touches omit degree and stay inside the 12-column range.
 */
export function pitchChoice(targetMidi, { root, scale, octave, instrument, mode, y, prefer } = {}) {
  const wanted = Math.round(Number(targetMidi));
  const lean = prefer === 'up' || prefer === 'down' ? prefer : null;
  let best = null;
  for (let degree = -12; degree <= 36; degree += 1) {
    const gesture = resolveGesture({
      x: 0.5,
      y,
      mode,
      root,
      scale,
      octave,
      instrument,
      degree,
    });
    const sounding = gesture.soundingMidis?.[0];
    if (!Number.isFinite(sounding)) continue;
    const distance = Math.abs(sounding - wanted);
    const higherTie = distance === best?.distance && distance > 0 && lean === 'up' && degree > best.degree;
    const lowerTie = distance === best?.distance && distance > 0 && lean === 'down' && degree < best.degree;
    if (!best || distance < best.distance || higherTie || lowerTie) {
      best = {
        degree,
        x: Math.min(0.96, Math.max(0.04, (Math.max(0, degree) + 0.04) / 12)),
        sounding,
        distance,
      };
    }
  }
  return best ?? { degree: 0, x: 0.04, sounding: wanted, distance: Infinity };
}

const MARK_RADIUS = 10;

/**
 * Loop notes → dots on the touch pad: one dot per scale column the pad can
 * voice, ignoring octave. The dot takes the selected instrument's colour
 * when that instrument owns a note there, else stays grey. `ranges` keeps
 * each note's { s, e } step span so the renderer can halo the dot while it
 * sounds.
 */
export function padNoteMarks(notes, instrument, { columns = 12 } = {}) {
  const target = normalizeInstrument(instrument);
  const marks = [];
  const byDegree = new Map();
  for (const note of notes || []) {
    const degree = storedDegree(note.degree);
    if (degree == null || degree < 0 || degree >= columns) continue;
    let mark = byDegree.get(degree);
    if (!mark) {
      mark = {
        x: (degree + 0.5) / columns,
        y: 0.5,
        degree,
        own: false,
        ranges: [],
      };
      byDegree.set(degree, mark);
      marks.push(mark);
    }
    if (normalizeInstrument(note.instrument) === target) mark.own = true;
    const start = Math.max(0, Math.round(Number(note.step) || 0));
    const end = Math.max(0, Math.round(Number(note.endStep) || 0));
    mark.ranges.push({ s: start, e: end === start ? start + 1 : end });
  }
  const ownColor = INSTRUMENT_COLORS[target] || '#e2b43a';
  for (const mark of marks) {
    mark.radius = MARK_RADIUS;
    mark.color = mark.own ? ownColor : 'rgba(151, 141, 109, 0.55)';
  }
  return marks;
}

/** resolveGesture() always emits frequencies low → high, so a pairwise scan suffices. */
function samePitchSet(left, right) {
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (Math.abs(left[index] - right[index]) >= 0.5) return false;
  }
  return true;
}

/** Short enough that a new chord does not sit under the previous pad tail. */
const CHOKE_RELEASE = 0.04;
/** Ignore a bass end that is only a scheduling hair past `now`. One 16th is longer than this. */
const BASS_END_SLACK = 0.02;

/**
 * Which held bass note should sound after the current one stops.
 * Notes whose end is already past are skipped. The latest remaining end wins.
 * A finger that is still down has `until: Infinity`.
 */
export function bassResumeId(notes, now) {
  let bestId = null;
  let bestUntil = -Infinity;
  let bestSeq = -1;
  const cutoff = (Number.isFinite(Number(now)) ? Number(now) : 0) + BASS_END_SLACK;
  for (const note of notes) {
    const until = note?.until;
    if (!(until > cutoff)) continue;
    const seq = note.seq ?? 0;
    if (until > bestUntil || (until === bestUntil && seq >= bestSeq)) {
      bestId = note.id;
      bestUntil = until;
      bestSeq = seq;
    }
  }
  return bestId;
}

function sameDegreeSet(left, right) {
  if (!left?.length || left.length !== right.length) return false;
  const a = [...left].sort((x, y) => x - y);
  const b = [...right].sort((x, y) => x - y);
  return a.every((degree, index) => degree === b[index]);
}

/** Column or stored degree. Two finger positions in one column are the same note. */
function storedPitchKey(event) {
  if (event?.degree != null && event.degree !== '' && Number.isFinite(Number(event.degree))) {
    return `d:${Math.round(Number(event.degree))}`;
  }
  const x = Math.min(1, Math.max(0, Number(event?.x) || 0));
  return `x:${Math.floor(x * 12)}:${normalizeInstrument(event?.instrument)}`;
}

function segmentVoice(voiceId) {
  const marker = '@@';
  const at = String(voiceId).lastIndexOf(marker);
  if (at < 0) return null;
  const step = Number(voiceId.slice(at + marker.length));
  if (!Number.isFinite(step)) return null;
  return { base: voiceId.slice(0, at), step };
}

/**
 * Lower bound for scheduled times: a time in the past must not reach the
 * param timeline (a past cancel/ramp clobbers in-flight events), while a
 * future transport time keeps its grid slot. Ordering against a slot's
 * pending attack is enforced per slot — see releaseSlot/chokeSlot and the
 * mono voice's release.
 */
function floorTime(tone, time, node) {
  const raw = node?.context?.rawContext ?? tone.getContext().rawContext;
  // Offline renders tick the transport in coarse chunks, so the context clock
  // can be way ahead of the event time — there is no "past" to guard against.
  const now = typeof OfflineAudioContext !== 'undefined' && raw instanceof OfflineAudioContext
    ? 0
    : (raw?.currentTime ?? 0);
  const floor = now + 0.001;
  return Number.isFinite(time) ? Math.max(time, floor) : tone.immediate();
}

/** Single phase-coherent 12-partial stack — replaces the detuned fatsawtooth
 * pair (two free-running phases beat against each other and read as mud on
 * small speakers). Harmonics decay like a soft saw. */
export const BASS_PARTIALS = [1.0, 0.62, 0.42, 0.28, 0.2, 0.14, 0.1, 0.075, 0.055, 0.04, 0.03, 0.02];

/** Full/soft-lite bass voice: MonoSynth carries its own filter + filter
 * envelope; hard-lite keeps the plain Synth so the voice stays lean. */
const BASS_VOICE_FULL = {
  oscillator: { type: 'custom', partials: BASS_PARTIALS },
  envelope: { attack: 0.014, decay: 0.22, sustain: 0.72, release: 0.18 },
  filter: { type: 'lowpass', rolloff: -12, Q: 1.1 },
  filterEnvelope: { attack: 0.006, decay: 0.11, sustain: 0.25, release: 0.15, baseFrequency: 260, octaves: 1.8 },
  portamento: 0.028,
  volume: -6.5,
};
const BASS_VOICE_LITE = {
  oscillator: { type: 'custom', partials: BASS_PARTIALS },
  envelope: { attack: 0.014, decay: 0.22, sustain: 0.72, release: 0.18 },
  portamento: 0.028,
  volume: -6.5,
};

/**
 * One bass voice for the whole instrument. A new pitch always retriggers.
 * TouchSynth decides when a covered note comes back; this node does not glide.
 */
function createMonoVoice(tone, SynthClass, options, destination) {
  const synth = new SynthClass(options).connect(destination);
  let on = false;
  /** Source.start asserts strictly increasing start times — nudge same-tick retriggers. */
  let lastAttack = 0;
  return {
    kind: 'mono',
    trigger(frequencies, time, velocity) {
      const when = floorTime(tone, time, synth);
      const frequency = frequencies.find((value) => value > 0);
      if (!(frequency > 0)) return;
      lastAttack = Math.max(when, lastAttack + 0.0001);
      synth.triggerAttack(frequency, lastAttack, velocity);
      on = true;
    },
    release(_frequencies, time) {
      if (!on) return;
      const at = Math.max(floorTime(tone, time, synth), lastAttack + 0.0005);
      synth.triggerRelease(at);
      on = false;
    },
    silence() {
      if (!on) return;
      try {
        synth.triggerRelease(Math.max(tone.immediate(), lastAttack + 0.0005));
      } catch {
        // The oscillator had already stopped.
      }
      on = false;
    },
    warmUp() {},
    dispose() {
      synth.dispose();
    },
  };
}

/**
 * 808 voice on the Full backend — Tone.MonoSynth mirrors the native voice:
 * per-preset wave/LP/envelope, pitch drop on fresh attacks only, and true
 * legato glide (no envelope retrigger) while the preset's `legato` flag is
 * set. The legato release is deferred ~20 ms so a same-breath re-attack
 * cancels the decay instead of killing the tail.
 */
function createEightVoice(tone, destination) {
  const gate = new tone.Gain(1);
  gate.connect(destination);
  let presetId = 'spinz';
  let preset = EIGHT_PRESETS[presetId];
  let cutScale = 1;
  /** Preset gain rides the output volume — same trim semantic as the
   * native voice's env-peak multiplier. −3.5 dB is the calibrated spinz
   * level (bus peak ≈ −7.4 dBFS, RMS ≈ a bass note). */
  const volDb = () => -3.5 + 20 * Math.log10(preset.gain);
  const synth = new tone.MonoSynth({
    oscillator: { type: 'custom', partials: preset.partials },
    envelope: { attack: preset.env[0], decay: preset.env[1], sustain: preset.env[2], release: preset.env[3] },
    filter: { type: 'lowpass', rolloff: -12, Q: preset.lp[2] },
    filterEnvelope: {
      attack: 0.001,
      decay: Math.max(0.04, preset.tau * 4),
      sustain: 0,
      release: preset.env[3],
      baseFrequency: preset.lp[0],
      octaves: Math.log2(preset.lp[1]),
    },
    portamento: preset.port,
    volume: volDb(),
  });
  synth.connect(gate);
  let on = false;
  let stopping = false;
  let lastAttack = 0;
  let lastReleaseAt = -Infinity;
  const applyLp = () => {
    synth.filterEnvelope.baseFrequency = preset.lp[0] * cutScale;
    synth.filter.Q.value = preset.lp[2];
  };
  const pitchDrop = (at) => {
    const d = synth.oscillator.detune;
    if (!d?.setTargetAtTime) return;
    d.cancelScheduledValues(at);
    d.setValueAtTime(preset.detune, at);
    d.setTargetAtTime(0, at, preset.tau);
  };
  const holdDrop = (at) => {
    const d = synth.oscillator.detune;
    if (!d?.setValueAtTime) return;
    d.cancelScheduledValues(at);
    d.setValueAtTime(0, at);
  };
  const glideTo = (frequency, at) => {
    const f = synth.oscillator.frequency;
    f.setTargetAtTime(frequency, at, Math.max(0.001, preset.port / 3));
  };
  return {
    kind: 'mono',
    get preset() {
      return presetId;
    },
    get legato() {
      return preset.legato;
    },
    trigger(frequencies, time, velocity) {
      const when = floorTime(tone, time, synth);
      const frequency = frequencies.find((value) => value > 0);
      if (!(frequency > 0)) return;
      lastAttack = Math.max(when, lastAttack + 0.0001);
      const at = lastAttack;
      if (preset.legato && on && !stopping) {
        glideTo(frequency, at);
        holdDrop(at);
      } else {
        const resume = preset.legato && stopping && at - lastReleaseAt < 0.02;
        try {
          synth.triggerAttack(frequency, at, velocity);
        } catch {
          synth.oscillator.frequency.value = frequency;
        }
        if (resume) holdDrop(at);
        else pitchDrop(at);
      }
      on = true;
      stopping = false;
    },
    release(_frequencies, time) {
      if (!on) return;
      const at = Math.max(floorTime(tone, time, synth), lastAttack + 0.0005);
      synth.triggerRelease(preset.legato ? at + 0.02 : at);
      on = false;
      stopping = true;
      lastReleaseAt = at;
    },
    silence() {
      if (!on) return;
      try {
        synth.triggerRelease(Math.max(tone.immediate(), lastAttack + 0.0005));
      } catch {
        // The oscillator had already stopped.
      }
      on = false;
      stopping = false;
    },
    setPreset(value) {
      const idx = eightPresetIndex(value);
      const id = EIGHT_PRESET_IDS[idx];
      if (!id) return;
      presetId = id;
      preset = EIGHT_PRESETS[id];
      const at = tone.now() + 0.002;
      if (on && !stopping) {
        gate.gain.setTargetAtTime(0.15, at, 0.004);
        gate.gain.setTargetAtTime(1, at + 0.012, 0.004);
      }
      try {
        synth.oscillator.partials = preset.partials;
      } catch {
        synth.oscillator.type = 'sine';
      }
      synth.portamento = preset.port;
      synth.envelope.attack = preset.env[0];
      synth.envelope.decay = preset.env[1];
      synth.envelope.sustain = preset.env[2];
      synth.envelope.release = preset.env[3];
      synth.filterEnvelope.octaves = Math.log2(preset.lp[1]);
      synth.volume.value = volDb();
      applyLp();
    },
    setCutoff(value) {
      cutScale = eightCutScale(value);
      applyLp();
    },
    warmUp() {},
    dispose() {
      synth.dispose();
      gate.dispose();
    },
  };
}

/**
 * One voice per held finger note. A new pitch retriggers that finger, and a
 * slot is free the moment it is released — not when its tail ends — so a
 * slide can never outrun the pool the way a Tone.PolySynth does (its voices
 * stay checked out until the release finishes, then extra notes are dropped).
 * When the pool is truly exhausted, the newest attack steals a voice instead
 * of going silent. Voices are allocated once, never on instrument change.
 */
function createPooledVoice(tone, SynthClass, options, destination, polyphony, { strum = 0 } = {}) {
  const free = [];
  const pool = Array.from({ length: polyphony }, (_, index) => {
    const synth = new SynthClass(options).connect(destination);
    const slot = { synth, on: false, releasedAt: -Infinity, index, freq: 0 };
    free.push(slot);
    return slot;
  });
  const held = new Map();
  /** Live ceiling on checked-out slots — lite shrinks polyphony without a rebuild. */
  let cap = pool.length;

  /** A release lands no earlier than the attack it ends — the envelope drops
   * a release scheduled before its attack and the note would ring forever. */
  const releaseAt = (slot, when) => Math.max(when, (slot.at ?? 0) + 0.0005);

  /**
   * No keepAlive: Tone stops and disposes the inner source when the release
   * tail ends (oscillator.stop(at + release) inside triggerRelease). A
   * restart that cancelled that stop kept every released oscillator
   * rendering forever under a closed envelope — ~86 spinning sources after
   * a chord storm, which starved the render thread into underruns.
   * Re-attack inside the tail still takes Tone's restart path (the pending
   * stop is cancelled for free); re-attack after the tail rebuilds the
   * small inner source chain — far cheaper than the permanent burn.
   */
  function releaseSlot(slot, when) {
    if (!slot?.on) return;
    const at = releaseAt(slot, when);
    slot.synth.triggerRelease(at);
    slot.on = false;
    slot.releasedAt = at;
    free.push(slot);
  }

  function chokeSlot(slot, when) {
    if (!slot?.on) return;
    const at = releaseAt(slot, when);
    const envelope = slot.synth.envelope;
    const previous = envelope.release;
    envelope.release = CHOKE_RELEASE;
    slot.synth.triggerRelease(at);
    envelope.release = previous;
    slot.on = false;
    slot.releasedAt = at;
    free.push(slot);
  }

  /** The slot released longest ago — a tail still ringing gets reused last. */
  function takeFree() {
    let index = -1;
    let oldest = Infinity;
    for (let i = 0; i < free.length; i += 1) {
      if (free[i].releasedAt < oldest) {
        oldest = free[i].releasedAt;
        index = i;
      }
    }
    return index < 0 ? null : free.splice(index, 1)[0];
  }

  /** Pool empty: cut the top note of the longest-held finger so this one sounds. */
  function stealSlot(when) {
    for (const slots of held.values()) {
      const slot = slots.pop();
      if (!slot) continue;
      chokeSlot(slot, when);
      return free.pop();
    }
    return null;
  }

  return {
    kind: 'sustain',
    trigger(frequencies, time, velocity, { id = 'default' } = {}) {
      const when = floorTime(tone, time, pool[0].synth);
      let slots = held.get(id);
      if (slots) {
        for (const slot of slots) releaseSlot(slot, when);
      }
      slots = [];
      held.set(id, slots);
      // Chord stacks fire every voice at one `when` — phase-aligned 1 ms
      // transients clipped (probe: 9th peak 1.26). A tiny per-voice stagger
      // spreads the onsets like a real tine strum; single notes stay at 0.
      const stagger = frequencies.length > 1 ? strum : 0;
      frequencies.forEach((frequency, index) => {
        // Over the cap a new note steals instead of growing the active set —
        // how lite thins polyphony on a live pool.
        const overCap = pool.length - free.length >= cap;
        const slot = overCap ? stealSlot(when) : (takeFree() ?? stealSlot(when));
        if (!slot || !(frequency > 0)) return;
        // Source.start asserts each start is strictly later than the last;
        // the audio clock stays flat across a tick, so a same-tick retrigger
        // needs a nudge or the throw kills the rest of the chord.
        const at = Math.max(when + index * stagger, (slot.at ?? 0) + 0.0001);
        slot.at = at;
        slot.freq = frequency;
        slot.synth.triggerAttack(frequency, at, velocity);
        slot.on = true;
        slots.push(slot);
      });
    },
    release(_frequencies, time, id = 'default') {
      const when = floorTime(tone, time, pool[0].synth);
      const slots = held.get(id);
      if (!slots) return;
      for (const slot of slots) releaseSlot(slot, when);
      held.delete(id);
    },
    choke(_frequencies, time, id = 'default') {
      const when = floorTime(tone, time, pool[0].synth);
      const slots = held.get(id);
      if (!slots) return;
      for (const slot of slots) chokeSlot(slot, when);
      held.delete(id);
    },
    silence() {
      const when = tone.immediate();
      for (const slots of held.values()) {
        for (const slot of slots) releaseSlot(slot, when);
      }
      held.clear();
    },
    /**
     * Live cap on checked-out slots; the pool itself never changes size.
     * Shrinking soft-releases the most recently attacked slots until the
     * sounding count fits the cap — the newest voice's envelope is still
     * ramping, so cutting it costs the least — and the dropped
     * {id, frequency} pairs come back so the caller can prune its finger
     * maps. releaseMatching/silence sweep `held` wholesale, so they already
     * cover every allocated slot regardless of cap.
     */
    setPolyphony(next) {
      cap = Math.max(1, Math.min(pool.length, Math.round(Number(next)) || pool.length));
      const when = tone.immediate();
      const dropped = [];
      let sounding = 0;
      for (const slots of held.values()) sounding += slots.length;
      let excess = sounding - cap;
      if (excess <= 0) return { cap, dropped };
      const all = [];
      for (const [id, slots] of held.entries()) for (const slot of slots) all.push({ id, slot });
      all.sort((a, b) => (b.slot.at ?? 0) - (a.slot.at ?? 0));
      for (const { id, slot } of all) {
        if (excess <= 0) break;
        excess -= 1;
        dropped.push({ id, frequency: slot.freq });
        releaseSlot(slot, when);
        const slots = held.get(id);
        const i = slots?.indexOf(slot) ?? -1;
        if (i >= 0) slots.splice(i, 1);
        if (slots && !slots.length) held.delete(id);
      }
      return { cap, dropped };
    },
    /** Retunes the release tail on every slot — lite shortens the pad tail. */
    setRelease(seconds) {
      const value = Number(seconds);
      if (!(value > 0)) return;
      for (const slot of pool) slot.synth.envelope.release = value;
    },
    /** No held fingers — released tails may still ring (see releaseSec). */
    get idle() {
      return held.size === 0;
    },
    /** Current release tail — the convolver park waits this out after idle. */
    get releaseSec() {
      return pool[0].synth.envelope.release;
    },
    warmUp() {},
    dispose() {
      for (const slot of pool) slot.synth.dispose();
    },
  };
}

/**
 * Voice-lease contract (the Chat-4 seam): every engine reports its sounding
 * voices as { leaseId, voiceId, owner, kind, gen, stale, attackedAt,
 * deadlineSteps } rows. Owner and kind come out of the id namespace:
 *   'loop:{player}:{voiceId}' → loop playback (deadlineSteps = recorder span)
 *   'preview:{player}:{n}'    → roll auditions
 *   '{player}:{pointerId}'    → live fingers ('host:' for the host's own)
 */
function leaseOwnerOf(id) {
  const parts = String(id ?? '').split(':');
  if (parts[0] === 'loop' || parts[0] === 'preview') return parts[1] || 'host';
  return parts[0] || 'host';
}

function leaseKindOf(id) {
  const head = String(id ?? '').split(':')[0];
  if (head === 'loop') return 'loop';
  if (head === 'preview') return 'preview';
  return 'live';
}

export class TouchSynth {
  #tone;
  #voices;
  /** Non-null on Hard-Lite: { voices, stats } from createNativeVoices. */
  #native = null;
  #output;
  #bus;
  #root = 'C';
  #octave = DEFAULT_OCTAVE;
  #octaves = defaultOctaves();
  #scale = 'major';
  #mode = 'single';
  #range = 12;
  /** owner → generation: silence()/releaseOwner() bump it; pre-bump leases report stale. */
  #ownerGen = new Map();
  /** @type {Map<string, { instrument: string, frequencies: number[], midis: number[], rootMidi: number, degree: number, direction: string, y: number, chordGroup?: string, owner: string, kind: string, gen: number, attackedAt: number, deadlineSteps: number|null }>} */
  #active = new Map();
  /** Held notes per mono instrument. A shorter note can cover a longer one; the longer one stays here. */
  #mono = new Map();
  /** Chord fingers already cut by a newer chord. A slide inside that same chord must not restart it. */
  #chopped = new Map();

  constructor(engine, bus, { root = 'C', octave = DEFAULT_OCTAVE, scale = 'major', mode = 'single', lite } = {}) {
    this.#tone = engine.tone;
    this.#output = bus.mix;
    this.#bus = bus;
    const inputs = bus.inputs;
    /** Lite halves the voice pools; the smallest one still fits a 9th chord. */
    const poly = lite?.lowPolyphony
      ? { pad: 8, organ: 8, kalimba: 5, synth: 6 }
      : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
    /** Lite runs one oscillator per note instead of a detuned fat stack. */
    const fat = lite?.singleFat ? 1 : 0;
    /** Lite cuts the pad tail: a released voice still burns an oscillator. */
    const padRelease = lite?.shortTails ? 1.4 : 2.2;
    /** Hard-Lite swaps the Tone pools for raw Web Audio voices — same
     * trigger/release/choke/silence/setPolyphony interface, so every lease
     * and gesture rule below works on either backend (native-synth.js). */
    this.#native = lite?.nativeSynth ? createNativeVoices(this.#tone, inputs, poly) : null;
    this.#voices = this.#native?.voices ?? {
      pad: createPooledVoice(
        this.#tone,
        this.#tone.Synth,
        {
          oscillator: { type: 'fatsine', count: fat || 3, spread: 12 },
          envelope: { attack: 0.42, decay: 0.5, sustain: 0.72, release: padRelease },
          volume: -4,
        },
        inputs.pad,
        poly.pad,
      ),
      bass: createMonoVoice(
        this.#tone,
        lite?.reducedFx ? this.#tone.Synth : this.#tone.MonoSynth,
        lite?.reducedFx ? BASS_VOICE_LITE : BASS_VOICE_FULL,
        inputs.bass,
      ),
      organ: createPooledVoice(
        this.#tone,
        this.#tone.Synth,
        {
          oscillator: { type: 'sine4' },
          envelope: { attack: 0.012, decay: 0.08, sustain: 0.9, release: 0.16 },
          volume: -9.5,
        },
        inputs.organ,
        poly.organ,
      ),
      kalimba: createPooledVoice(
        this.#tone,
        this.#tone.FMSynth,
        {
          harmonicity: 8,
          modulationIndex: 1.4,
          oscillator: { type: 'sine' },
          envelope: { attack: 0.004, decay: 0.32, sustain: 0, release: 0.18 },
          modulation: { type: 'triangle' },
          modulationEnvelope: { attack: 0.002, decay: 0.14, sustain: 0, release: 0.1 },
          volume: 2.5,
        },
        inputs.kalimba,
        poly.kalimba,
        { strum: 0.003 },
      ),
      synth: createPooledVoice(
        this.#tone,
        this.#tone.Synth,
        {
          oscillator: { type: 'triangle' },
          envelope: { attack: 0.005, decay: 0.4, sustain: 0.55, release: 0.5 },
          volume: -6.5,
        },
        inputs.synth,
        poly.synth,
      ),
      '808': createEightVoice(this.#tone, inputs['808']),
    };
    // Cut/preset ride the bus's effect path but drive voice parameters —
    // no extra nodes: the sink reaches the live oscillator directly.
    this.#bus?.bindVoiceParams?.('808', {
      cutoff: (v) => this.#voices['808']?.setCutoff?.(v),
      preset: (v) => this.#voices['808']?.setPreset?.(v),
    });
    this.#root = root;
    this.#octave = octave;
    this.#octaves = defaultOctaves();
    if (octave !== DEFAULT_OCTAVE) {
      const shift = octave - DEFAULT_OCTAVE;
      const home = defaultOctaves();
      for (const id of Object.keys(this.#octaves)) {
        this.#octaves[id] = Math.min(6, Math.max(1, home[id] + shift));
      }
    }
    this.#scale = scale;
    this.#mode = mode;
  }

  get output() {
    return this.#output;
  }

  /** Which engine sounds the melodic voices — probes read this. */
  get backend() {
    return this.#native ? 'native' : 'tone';
  }

  /** Native pool counters ({started, stolen}) — null on the Tone backend. */
  get nativeStats() {
    return this.#native?.stats ?? null;
  }

  get settings() {
    return {
      root: this.#root,
      octave: this.#octave,
      scale: this.#scale,
      mode: this.#mode,
      range: this.#range,
    };
  }

  setRoot(note) {
    if (NOTE_NAMES.includes(note)) this.#root = note;
    return this.#root;
  }

  setOctave(octave) {
    this.#octave = Math.min(6, Math.max(1, Number(octave) || DEFAULT_OCTAVE));
    return this.#octave;
  }

  setInstrumentOctave(instrument, octave) {
    const id = normalizeInstrument(instrument);
    const next = Math.min(6, Math.max(1, Math.round(Number(octave) || DEFAULT_OCTAVE)));
    this.#octaves[id] = next;
    return next;
  }

  get octaves() {
    return { ...this.#octaves };
  }

  setScale(scale) {
    if (SCALES[scale]) this.#scale = scale;
    return this.#scale;
  }

  setMode(mode) {
    if (PLAY_MODES.includes(mode)) this.#mode = mode;
    return this.#mode;
  }

  /** X (0…1) → frequencies for the current harmony. Chord tones come from
   * the scale. `instrument` resolves that instrument's register map entry
   * exactly like #resolve does — without it the global octave applies. */
  frequenciesForX(x, mode = this.#mode, instrument = null) {
    return resolveGesture({
      x,
      y: 0,
      mode,
      root: this.#root,
      scale: this.#scale,
      octave: (instrument && this.#octaves[normalizeInstrument(instrument)]) ?? this.#octave,
      range: this.#range,
    }).frequencies;
  }

  describe(touch) {
    return this.#resolve(touch);
  }

  /**
   * Everything actually sounding right now — live fingers and loop voices
   * alike. Rows carry the sounding midis, the gesture's harmonic root (a
   * chord touch names its own root) and the shared chord-group id, so a
   * listener can rebuild the current harmony without re-resolving touches.
   */
  soundingNotes() {
    const rows = [];
    for (const [id, active] of this.#active) {
      rows.push({
        id,
        instrument: active.instrument,
        midis: active.midis ?? [],
        rootMidi: active.rootMidi,
        degree: active.degree,
        group: active.chordGroup ?? null,
      });
    }
    return rows;
  }

  #resolve(touch) {
    const instrument = normalizeInstrument(touch.instrument);
    return resolveGesture({
      x: touch.x,
      y: touch.y,
      mode: touch.mode ?? this.#mode,
      root: this.#root,
      scale: this.#scale,
      octave: this.#octaves[instrument] ?? this.#octave,
      range: this.#range,
      instrument: touch.instrument,
      direction: touch.direction,
      degree: touch.degree,
      midi: touch.midi,
    });
  }

  /**
   * Per-mode loudness shaping on top of the base velocity. Pad chords sit
   * under the mix while a single pad note rides above; a lone kalimba pluck
   * reads thin, and organ chords stack several voices into a loud block.
   */
  #velocity(gesture, y) {
    const mode = gesture.mode === 'chords' ? 'chords' : 'single';
    const shape = MODE_VELOCITY[gesture.instrument]?.[mode] ?? 1;
    const base = gesture.mode === 'chords' ? 0.82 : 0.35 + clamp01(y) * 0.55;
    return Math.min(1, base * shape);
  }

  /**
   * Nodes already exist. This does not play a chord or a pluck: a test note
   * here is what barked when audio started or when a string voice was built.
   */
  warmUp() {
    for (const voice of Object.values(this.#voices)) voice.warmUp();
    return Object.keys(this.#voices).length;
  }

  #isChord(gesture) {
    return gesture?.mode === 'chords' && !isMonoInstrument(gesture.instrument) && gesture.frequencies?.length > 1;
  }

  #monoState(instrument) {
    let s = this.#mono.get(instrument);
    if (!s) {
      s = { notes: new Map(), lead: null, serial: 0 };
      this.#mono.set(instrument, s);
    }
    return s;
  }

  #monoList(instrument) {
    const notes = [];
    for (const [id, note] of this.#monoState(instrument).notes) notes.push({ id, ...note });
    return notes;
  }

  /** Take the instrument's mono oscillator. Other held notes stay in the map. */
  #monoTake(instrument, id, frequencies, velocity, until, when) {
    const s = this.#monoState(instrument);
    s.serial += 1;
    const end = Number.isFinite(Number(until)) ? Number(until) : Infinity;
    s.notes.set(id, { frequencies, velocity, until: end, seq: s.serial });
    s.lead = id;
    this.#voices[instrument].trigger(frequencies, when, velocity);
  }

  /** After the lead note stops, sound the held note that ends latest, or go quiet. */
  #monoFallback(instrument, when) {
    const s = this.#monoState(instrument);
    const nextId = bassResumeId(this.#monoList(instrument), when);
    if (!nextId) {
      s.lead = null;
      this.#voices[instrument].release([], when);
      return;
    }
    const note = s.notes.get(nextId);
    s.lead = nextId;
    this.#voices[instrument].trigger(note.frequencies, when, note.velocity);
  }

  /** Cut one chord voice without its long release tail. */
  #chokeVoice(id, when) {
    const active = this.#active.get(id);
    if (!active?.chordGroup) return false;
    this.#voices[active.instrument]?.choke?.(active.frequencies, when, id);
    this.#chopped.set(id, { instrument: active.instrument, frequencies: active.frequencies });
    this.#noteVoiceActivity(active.instrument);
    this.#active.delete(id);
    return true;
  }

  /** A new live chord cuts other fingers on the same instrument. Loop notes follow the roll. */
  #chokeOthers(instrument, group, when) {
    for (const [otherId, active] of [...this.#active.entries()]) {
      if (active.instrument !== instrument || !active.chordGroup || active.chordGroup === group) continue;
      if (String(otherId).startsWith('loop:')) continue;
      this.#chokeVoice(otherId, when);
    }
  }

  /**
   * Lease bookkeeping for one attack: owner/kind/gen come from the id
   * namespace, `attackedAt` is the (possibly future) render time, and
   * `untilSteps` — the recorder's span in 16th steps — arms the watchdog
   * deadline only for `loop:` voices. Live fingers carry no deadline.
   */
  #leaseFields(id, touch, when) {
    const owner = leaseOwnerOf(id);
    const kind = leaseKindOf(id);
    return {
      owner,
      kind,
      gen: this.#ownerGen.get(owner) ?? 0,
      attackedAt: when,
      deadlineSteps: kind === 'loop' && touch?.untilSteps != null && Number.isFinite(Number(touch.untilSteps)) ? Number(touch.untilSteps) : null,
    };
  }

  /**
   * @param {{ id?: string, x: number, y: number, mode?: string, instrument?: string, direction?: string, time?: number, chordGroup?: string, untilSteps?: number }} touch
   * @returns {ReturnType<typeof resolveGesture>}
   */
  attack(touch = {}) {
    const id = touch.id ?? 'default';
    const when = touch.time ?? this.#tone.immediate();
    const gesture = this.#resolve(touch);
    const voice = this.#voices[gesture.instrument];
    if (touch.chordGroup || this.#isChord(gesture)) {
      const group = touch.chordGroup || id;
      if (!touch.chordGroup) this.#chokeOthers(gesture.instrument, group, when);
      const mine = this.#active.get(id);
      if (mine?.chordGroup) this.#chokeVoice(id, when);
      else if (mine) this.release(id, when);
      this.#chopped.delete(id);
      voice.trigger(gesture.frequencies, when, this.#velocity(gesture, touch.y), { id });
      this.#noteVoiceActivity(gesture.instrument);
      this.#active.set(id, {
        instrument: gesture.instrument,
        frequencies: gesture.frequencies,
        midis: gesture.soundingMidis,
        rootMidi: gesture.harmonicRoot,
        degree: gesture.degree,
        direction: gesture.direction,
        y: clamp01(touch.y),
        chordGroup: group,
        ...this.#leaseFields(id, touch, when),
      });
      return gesture;
    }
    if (isMonoInstrument(gesture.instrument)) {
      const mine = this.#active.get(id);
      if (mine && !isMonoInstrument(mine.instrument)) this.release(id, when);
      const velocity = this.#velocity(gesture, touch.y);
      this.#monoTake(gesture.instrument, id, gesture.frequencies, velocity, touch.until, when);
      this.#active.set(id, {
        instrument: gesture.instrument,
        frequencies: gesture.frequencies,
        midis: gesture.soundingMidis,
        rootMidi: gesture.harmonicRoot,
        degree: gesture.degree,
        direction: gesture.direction,
        y: clamp01(touch.y),
        ...this.#leaseFields(id, touch, when),
      });
      return gesture;
    }
    this.release(id, when);
    voice.trigger(gesture.frequencies, when, this.#velocity(gesture, touch.y), { id });
    this.#noteVoiceActivity(gesture.instrument);
    this.#active.set(id, {
      instrument: gesture.instrument,
      frequencies: gesture.frequencies,
      midis: gesture.soundingMidis,
      rootMidi: gesture.harmonicRoot,
      degree: gesture.degree,
      direction: gesture.direction,
      y: clamp01(touch.y),
      ...this.#leaseFields(id, touch, when),
    });
    return gesture;
  }

  /**
   * Voice-activity feed for the bus's convolver parking (effects.js): an
   * instrument wakes its convolver on the first held voice and reports idle
   * — with its release tail — when the last held voice lifts. Bass has no
   * send; mono voices are skipped by the kind check.
   */
  #noteVoiceActivity(instrument) {
    const voice = this.#voices[instrument];
    if (!voice || voice.kind !== 'sustain' || !this.#bus) return;
    if (voice.idle) this.#bus.noteInstrumentIdle?.(instrument, voice.releaseSec ?? 0);
    else this.#bus.noteInstrumentActive?.(instrument);
  }

  /** Re-pitches a held touch when the finger slides to another note or chord. */
  move(touch = {}) {
    const id = touch.id ?? 'default';
    const gesture = this.#resolve(touch);
    const chopped = this.#chopped.get(id);
    if (chopped) {
      if (chopped.instrument === gesture.instrument && samePitchSet(chopped.frequencies, gesture.frequencies)) return gesture;
      this.#chopped.delete(id);
      return this.attack(touch);
    }
    const current = this.#active.get(id);
    if (!current) return this.attack(touch);
    const sameNotes = current.instrument === gesture.instrument && samePitchSet(current.frequencies, gesture.frequencies);
    if (sameNotes) return gesture;
    if (
      isMonoInstrument(gesture.instrument) &&
      current.instrument === gesture.instrument &&
      this.#monoState(gesture.instrument).notes.has(id)
    ) {
      const when = touch.time ?? this.#tone.immediate();
      const velocity = this.#velocity(gesture, touch.y);
      const held = this.#monoState(gesture.instrument).notes.get(id);
      held.frequencies = gesture.frequencies;
      held.velocity = velocity;
      this.#active.set(id, {
        instrument: gesture.instrument,
        frequencies: gesture.frequencies,
        midis: gesture.soundingMidis,
        rootMidi: gesture.harmonicRoot,
        degree: gesture.degree,
        direction: gesture.direction,
        y: clamp01(touch.y),
        owner: current.owner,
        kind: current.kind,
        gen: current.gen,
        attackedAt: current.attackedAt,
        deadlineSteps: current.deadlineSteps,
      });
      const mono = this.#monoState(gesture.instrument);
      if (mono.lead === id) this.#voices[gesture.instrument].trigger(gesture.frequencies, when, velocity);
      return gesture;
    }
    return this.attack(touch);
  }

  /** Drop a chord voice immediately. Used when a newer chord of the same instrument starts. */
  choke(id = 'default', time) {
    const active = this.#active.get(id);
    this.#chopped.delete(id);
    if (!active) return false;
    if (isMonoInstrument(active.instrument)) return this.release(id, time);
    const when = time ?? this.#tone.immediate();
    const voice = this.#voices[active.instrument];
    if (voice?.choke) voice.choke(active.frequencies, when, id);
    else voice?.release(active.frequencies, when, id);
    this.#noteVoiceActivity(active.instrument);
    this.#active.delete(id);
    return true;
  }

  release(id = 'default', time) {
    this.#chopped.delete(id);
    const active = this.#active.get(id);
    if (!active) {
      for (const s of this.#mono.values()) s.notes.delete(id);
      return false;
    }
    const when = time ?? this.#tone.immediate();
    if (isMonoInstrument(active.instrument)) {
      const mono = this.#monoState(active.instrument);
      this.#active.delete(id);
      mono.notes.delete(id);
      if (mono.lead === id) this.#monoFallback(active.instrument, when);
      return true;
    }
    this.#voices[active.instrument]?.release(active.frequencies, when, id);
    this.#noteVoiceActivity(active.instrument);
    this.#active.delete(id);
    return true;
  }

  /** Drop every voice whose id starts with `prefix` (a guest disconnecting, for example). */
  releaseMatching(prefix, time) {
    const when = time ?? this.#tone.immediate();
    const leadCleared = new Set();
    const touched = new Set();
    for (const id of [...this.#active.keys()]) {
      if (!String(id).startsWith(prefix)) continue;
      const active = this.#active.get(id);
      if (active?.owner !== undefined) this.bumpGen(active.owner);
      this.#active.delete(id);
      this.#chopped.delete(id);
      if (isMonoInstrument(active?.instrument)) {
        const mono = this.#monoState(active.instrument);
        mono.notes.delete(id);
        if (mono.lead === id) {
          mono.lead = null;
          leadCleared.add(active.instrument);
        }
        continue;
      }
      this.#voices[active.instrument]?.release(active.frequencies, when, id);
      if (active?.instrument) touched.add(active.instrument);
    }
    for (const inst of touched) this.#noteVoiceActivity(inst);
    for (const inst of leadCleared) this.#monoFallback(inst, when);
  }

  releaseAll() {
    for (const id of [...this.#active.keys()]) this.release(id);
    for (const voice of Object.values(this.#voices)) {
      if (voice.kind === 'sustain') voice.release([], this.#tone.immediate());
    }
    for (const inst of Object.keys(this.#voices)) this.#noteVoiceActivity(inst);
  }

  /** Drop every oscillator, including ones the finger map no longer knows about. */
  silence() {
    for (const active of this.#active.values()) this.bumpGen(active.owner);
    this.#active.clear();
    this.#mono.clear();
    this.#chopped.clear();
    for (const voice of Object.values(this.#voices)) voice.silence?.();
    for (const inst of Object.keys(this.#voices)) this.#noteVoiceActivity(inst);
  }

  /**
   * Voice-lease contract: every sounding voice as a normalized row the
   * watchdog can reason about without Tone.js internals (see leaseKindOf).
   */
  leases() {
    const rows = [];
    for (const [id, active] of this.#active) {
      rows.push({
        leaseId: id,
        // loop:{player}:{voiceId} → the recorder-local voiceId, else the id.
        voiceId: active.kind === 'loop' ? String(id).split(':').slice(2).join(':') : id,
        owner: active.owner,
        kind: active.kind,
        gen: active.gen,
        stale: active.gen !== (this.#ownerGen.get(active.owner) ?? 0),
        attackedAt: active.attackedAt,
        deadlineSteps: active.deadlineSteps,
      });
    }
    return rows;
  }

  /** Current owner generation — leases written before the last bump are stale. */
  genOf(owner) {
    return this.#ownerGen.get(owner) ?? 0;
  }

  /** Invalidate the owner's lease lineage: post-bump strays report stale. */
  bumpGen(owner) {
    this.#ownerGen.set(owner, (this.#ownerGen.get(owner) ?? 0) + 1);
  }

  /**
   * The owner's live voices — `{owner}:` fingers and `preview:{owner}` rolls.
   * Recorded `loop:{owner}:` voices survive a departing player by design.
   */
  releaseOwner(owner) {
    const n = this.#active.size;
    this.releaseMatching(`${owner}:`);
    this.releaseMatching(`preview:${owner}`);
    this.bumpGen(owner);
    return n - this.#active.size;
  }

  /**
   * Dynamic lite: caps the active voices (pad 8, organ 8, kalimba 5, synth 6)
   * and shortens the pad tail to 1.4 s. The pools stay built — a cap above
   * the pool size just clamps, so Full restores by lifting the caps back.
   */
  setLite(on) {
    const lite = Boolean(on);
    const caps = lite
      ? { pad: 8, organ: 8, kalimba: 5, synth: 6 }
      : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
    for (const [instrument, n] of Object.entries(caps)) {
      const result = this.#voices[instrument]?.setPolyphony?.(n);
      // Prune #active for voices the shrink just released: the finger's row
      // drops the freed slot's pitch, and an emptied row disappears so the
      // watchdog and soundingNotes() see the truth.
      for (const { id, frequency } of result?.dropped ?? []) {
        const active = this.#active.get(id);
        if (!active) continue;
        const at = active.frequencies.indexOf(frequency);
        if (at >= 0) {
          active.frequencies.splice(at, 1);
          active.midis?.splice(at, 1);
        }
        if (!active.frequencies.length) {
          this.#active.delete(id);
          this.#chopped.delete(id);
        }
      }
      this.#noteVoiceActivity(instrument);
    }
    this.#voices.pad?.setRelease?.(lite ? 1.4 : 2.2);
    return lite;
  }

  /** Drill preset rides the live osc — same-step on+up must keep it gliding. */
  eightGlides() {
    return this.#voices['808']?.legato === true;
  }

  dispose() {
    this.releaseAll();
    for (const voice of Object.values(this.#voices)) voice.dispose();
  }
}

/** Snap a transport time onto the nearest step boundary. */
export function quantizeToStep(seconds, stepSeconds) {
  if (!(stepSeconds > 0)) return 0;
  return Math.round(seconds / stepSeconds) * stepSeconds;
}

/**
 * One player's live loop. Events are quantised onto the Tone.Transport
 * 16th-note grid and played by a single scheduleRepeat('16n') tick that reads
 * the #byStep index, so the layer stays locked to the drum machine without
 * setTimeout. Edits rewrite the index — the transport timeline is never
 * touched. Each new take stacks; clear wipes only this player.
 */
export class PerformanceRecorder {
  #synth;
  #sampler;
  #tone;
  #engine;
  #playerId;
  #events = [];
  #byKey = new Map();
  /** step → event[] in #events order — the armed grid tick performs through this. */
  #byStep = new Map();
  /** voiceId → { ons, up, seq } — per-voice lookups skip the O(n) #events scan. */
  #byVoice = new Map();
  /** Insertion order per voiceId — the numeric notes() tie-break (was localeCompare). */
  #voiceSeq = 0;
  /** Last built notes() rows; null marks them stale after any #events change. */
  #notesCache = null;
  #takes = new Map();
  #attackStep = new Map();
  #chordTakes = new Map();
  #chordGen = new Map();
  /** Finger take → the note strip currently being held. A new pitch starts a new strip. */
  #line = new Map();
  #recording = false;
  /** 0 or 1 ids: the loop's single grid tick (armed iff #events is non-empty). */
  #scheduled = [];
  /* Counted 16n index for the armed repeat — tempo-dependent projections
     skip steps; counting never does. #realTicks watches transport.ticks
     only for backward jumps (restarts/seeks — the count's reseed signal). */
  #tickCount = null;
  #realTicks = null;

  #loopSteps = LOOP_STEPS;
  /** Personal recording snap: 1 = 1/16, 2 = 1/8, 4 = 1/4. Per-recorder —
   *  a guest's snapSteps never reaches the host's own recorder. */
  #snapSteps = 1;
  /** Take base → unmodded quantized attack position (raw step space) — the
   *  staccato release guard compares the raw release position to it. */
  #takeAttack = new Map();
  /** Segment id → unmodded absolute attack position — the live overlay
   *  grows off it and the strictly-positive close formula clamps spans
   *  off it. Written for the take base, every ~n slide segment and
   *  micro-segments; pruned when the take commits or is forgotten. */
  #segAttack = new Map();
  /** Monotonic counter — bumps whenever closed-note rows could differ so
   *  views can skip cluster rebuilds on a version match. */
  #notesVersion = 0;
  #placed = 0;
  /** Unique voice ids for recorded sample hits (`hit:player:n`). */
  #hitSeq = 0;
  /** Unique voice ids for hold-grown copies (`dup:player:n`). */
  #dupSeq = 0;
  /** Gate pads still held: sampleId → [{ voiceId, onAbs, onPos, on }] — the 'up' is written on release. */
  #openHits = new Map();
  /** Live 'on' events per sampleId — O(1) sampleHasHits without a notes() scan. */
  #sampleCounts = new Map();
  /** Events a loop shrink cut off the grid — a regrow restores them verbatim. */
  #dropped = [];
  /** Take base → loop snapshot at its first note-on, for per-take undo. */
  #takePre = new Map();
  /** Takes that closed while others were still open: { base, events }. */
  #closedLog = [];
  /**
   * Voice ids the latest committed take wrote — resolved live through
   * #byVoice, so undo (ids gone) disarms it and redo (same ids back)
   * re-arms it.
   */
  #lastTake = null;
  /** Monotonic commit counter — the wire forwards it so views re-arm 'last'. */
  #takeSeq = 0;
  /** Called with the pre-take event list each time a take completes. */
  #onTake;

  constructor(engine, synth, { playerId = 'host', loopSteps = LOOP_STEPS, onTake, sampler } = {}) {
    this.#tone = engine.tone;
    this.#engine = engine;
    this.#synth = synth;
    this.#sampler = sampler || null;
    this.#playerId = playerId;
    this.#loopSteps = normalizeLoopSteps(loopSteps);
    this.#onTake = typeof onTake === 'function' ? onTake : null;
  }

  get playerId() {
    return this.#playerId;
  }

  get isRecording() {
    return this.#recording;
  }

  /** True when the loop holds at least one recorded hit of this sample pad. */
  hasSample(sample) {
    return this.#sampleCounts.has(String(sample));
  }

  get length() {
    return this.#events.length;
  }

  get scheduledCount() {
    return this.#scheduled.length;
  }

  /**
   * The last committed take still has live voices — the 'last' nudge scope
   * is armed. Resolved through #byVoice: undo removes the voices (disarms),
   * redo restores the same ids (re-arms), a partial delete keeps survivors.
   */
  get hasLastTake() {
    if (!this.#lastTake) return false;
    for (const voiceId of this.#lastTake) {
      if (this.#byVoice.has(voiceId)) return true;
    }
    return false;
  }

  /** Bumped on every committed take — lets the wire re-arm 'last' for views. */
  get takeSeq() {
    return this.#takeSeq;
  }

  /** Bumped on every closed-note change — a cheap "did the rows move" check. */
  get notesVersion() {
    return this.#notesVersion;
  }

  /** The player's loop carries at least one note of this instrument. */
  hasNotesFor(instrument) {
    const target = storedInstrument(instrument);
    for (const event of this.#events) {
      if (event.type === 'on' && storedInstrument(event.instrument) === target) return true;
    }
    return false;
  }

  /**
   * Does a recorded voice still exist? A lease's voiceId may carry the
   * `~`/`@`/`@@` descendant suffixes `#perform` mints — they all answer for
   * their base voice. The watchdog uses this to tell a loop voice from an
   * orphan with no score left behind it.
   */
  hasVoice(voiceId) {
    if (!voiceId) return false;
    if (this.#byVoice.has(voiceId)) return true;
    const base = String(voiceId).split(/[@~]/)[0];
    if (this.#byVoice.has(base)) return true;
    for (const key of this.#byVoice.keys()) {
      if (key.startsWith(`${base}~`) || key.startsWith(`${base}@`)) return true;
    }
    return false;
  }

  /** Seconds one full loop takes at the live transport tempo. */
  get loopSeconds() {
    return this.#loopSteps * this.stepSeconds;
  }

  /** Length of one 16th note at the current tempo, in seconds. */
  get stepSeconds() {
    return 15 / (this.#tone.getTransport().bpm.value || 120);
  }

  /**
   * The loop position on the clock the playhead and the player's ears
   * share. transport.ticks reads now() = currentTime + lookAhead, which
   * stamps every onset ~0.2–0.4 of a step (Lite) ahead of the aimed grid.
   * audibleTime() goes one layer further than immediate(): the speaker
   * plays samples rendered baseLatency+outputLatency ago, so the heard
   * beat sits behind the render clock — stamps and the playhead both live
   * on what is heard, not what is being mixed.
   */
  #posNow() {
    const transport = this.#tone.getTransport();
    const ticksPerStep = (transport.PPQ || 192) / 4;
    const at = this.#engine?.audibleTime ? this.#engine.audibleTime() : this.#tone.immediate();
    try {
      const pos = transport.getTicksAtTime(at) / ticksPerStep;
      // Dead-region guard: when `at` sits inside a stopped window or before a
      // restart, getTicksAtTime resolves to the frozen pre-stop position —
      // ordering the heard stamp ABOVE the live render position, which the
      // trailing audible clock can never legitimately do. Fold that case back
      // onto the live timeline by backing the lag off the render position, so
      // a pre-start stamp goes negative and the capture clamps land it on 0.
      const now = this.#tone.immediate();
      const nowPos = transport.getTicksAtTime(now) / ticksPerStep;
      if (pos > nowPos) {
        const ticksPerSecond =
          transport.frequency?.getValueAtTime?.(now) ?? ((transport.bpm?.value || 120) * (transport.PPQ || 192)) / 60;
        return nowPos - ((now - at) * ticksPerSecond) / ticksPerStep;
      }
      return pos;
    } catch {
      // getTicksAtTime throws on a transport whose tick timeline has no
      // event yet (fresh rig, just-rebuilt context) — before any history
      // the position is simply 0.
      return 0;
    }
  }

  /**
   * A guest's touch lands one network hop late. The packet carries their
   * measured RTT/2 (ms); shifting the stamp position back by that many
   * steps lands the note where their playhead was when they tapped.
   * Read as a ticks delta so a mid-ramp tempo can't misprice the span.
   */
  #lagSteps(lagMs) {
    const ms = Math.min(600, Math.max(0, Number(lagMs) || 0));
    if (!ms) return 0;
    const transport = this.#tone.getTransport();
    const ticksPerStep = (transport.PPQ || 192) / 4;
    const now = this.#tone.immediate();
    try {
      return (transport.getTicksAtTime(now) - transport.getTicksAtTime(now - ms / 1000)) / ticksPerStep;
    } catch {
      return 0;
    }
  }

  /**
   * Where a guest's press actually lands. `clientStep` is the guest's own
   * reading of the host transport at send time — the position their
   * playhead showed — and beats the wire-hop estimate whenever it agrees:
   * jittered packets that reach the host early or late no longer drag the
   * stamp with them. The ±1.5-step corridor around the lag-compensated
   * position rejects a stale or broken guest clock (transport restart,
   * pre-warmup send) and falls back silently.
   */
  #capturePos(lagMs, clientStep) {
    const fallback = Math.max(0, this.#posNow() - this.#lagSteps(lagMs));
    let pos = fallback;
    if (Number.isFinite(clientStep) && Math.abs(clientStep - fallback) <= 1.5) {
      pos = Math.max(0, clientStep);
    }
    if (globalThis.__captureTrace) {
      (globalThis.__captureTrace = globalThis.__captureTrace === true ? [] : globalThis.__captureTrace).push({
        lag: lagMs, cs: clientStep ?? null, fallback, pos,
      });
      if (globalThis.__captureTrace.length > 60) globalThis.__captureTrace.shift();
    }
    return pos;
  }

  get loopSteps() {
    return this.#loopSteps;
  }

  /** The player's private snap grid: 1 (1/16), 2 (1/8) or 4 (1/4) steps. */
  getSnapSteps() {
    return this.#snapSteps;
  }

  setSnapSteps(steps) {
    const n = Math.round(Number(steps));
    this.#snapSteps = n === 2 || n === 4 ? n : 1;
  }

  /**
   * Grow or set the note loop. Existing notes stay on their steps and the
   * repeat becomes the new length, so a longer loop does not retrigger them
   * every old bar. `duplicate` is the held-press grow: the old bars are
   * stamped into the added span instead of recalling the stash.
   */
  setLoopSteps(steps, { duplicate = false } = {}) {
    const next = normalizeLoopSteps(steps);
    const previous = this.#loopSteps;
    if (next === previous) return previous;
    this.#loopSteps = next;
    const sounding = new Set();
    for (const event of this.#events) {
      if (event.type === 'on' && event.step < next) sounding.add(event.voiceId);
    }
    // Shrinking must not strand a note-on without its note-off: an 'up' that
    // fell beyond the new end wraps back into the loop instead of dropping.
    // What the shrink cuts is stashed, not lost — a later regrow (2→4→2→4
    // bars) puts the clipped bars back exactly as they were.
    // Events are immutable — a step rewrite lands on a fresh object so the
    // undo snapshots sharing the old one never move under them.
    const kept = [];
    for (const event of this.#events) {
      if (!(event.type === 'on' ? event.step < next : sounding.has(event.voiceId))) {
        this.#dropped.push(event);
        this.#countSample(event, -1);
        continue;
      }
      if (event.type === 'up' && event.step >= next) {
        const starts = (this.#byVoice.get(event.voiceId)?.ons ?? [])
          .filter((item) => item.step < next)
          .map((item) => item.step);
        const start = Math.min(...starts);
        let step = event.step % next;
        if (step === start) step = (start + 1) % next;
        kept.push(step === event.step ? event : { ...event, step });
        continue;
      }
      kept.push(event);
    }
    this.#events = kept;
    if (next > previous) {
      // An 'up' that fires before its voice's last 'on' wrapped the old
      // seam: in the longer loop the same span ends at previous + step —
      // a chord that stopped on the loop edge must not ring across the
      // added bars. (up === on is a degenerate one-step strip: leave it.)
      const lastOn = new Map();
      for (const event of this.#events) {
        if (event.type === 'on') lastOn.set(event.voiceId, event.step);
      }
      this.#events = this.#events.map((event) =>
        event.type === 'up' && event.step < (lastOn.get(event.voiceId) ?? -1)
          ? { ...event, step: event.step + previous }
          : event,
      );
    }
    this.#byKey = new Map(this.#events.map((event) => [`${event.voiceId}:${event.step}:${event.type}`, event]));
    this.#byVoice.clear();
    for (const event of this.#events) this.#indexEvent(event);
    this.#rebuildStepIndex();
    this.#invalidateNotes();
    // Chord takes key #attackStep by the finger id, which never appears as an
    // event voiceId — keep steps for every take that is still open.
    const openTakes = new Set([...this.#line.keys(), ...this.#line.values(), ...this.#chordTakes.keys()]);
    for (const voiceId of [...this.#attackStep.keys()]) {
      if (!sounding.has(voiceId) && !openTakes.has(voiceId)) {
        this.#attackStep.delete(voiceId);
        this.#takeAttack.delete(voiceId);
        this.#segAttack.delete(voiceId);
      }
    }
    for (const [finger, members] of this.#chordTakes) {
      const kept = members.filter((id) => this.#byVoice.has(id));
      if (kept.length) this.#chordTakes.set(finger, kept);
      else this.#chordTakes.delete(finger);
    }
    // A regrow returns stashed voices whole: one comes back only when every
    // one of its events fits the new length, so a partial regrow never
    // resurrects a strip cut in half. A held grow stamps copies over the new
    // span instead — and the stash is dropped: its voices sit on the same
    // steps the copies now own and would double up on the next regrow.
    if (next > previous && duplicate) {
      this.#dropped = [];
      this.#stampLoopCopies(previous, next);
    } else if (next > previous && this.#dropped.length) {
      const byVoice = new Map();
      for (const event of this.#dropped) {
        const list = byVoice.get(event.voiceId) || [];
        list.push(event);
        byVoice.set(event.voiceId, list);
      }
      const rest = [];
      for (const events of byVoice.values()) {
        if (events.every((event) => event.step < next)) {
          for (const event of events) this.#put(event);
        } else rest.push(...events);
      }
      this.#dropped = rest;
    }
    this.#syncTick();
    // Dropped or moved events can no longer stop a voice that is still
    // sounding, so cut every loop voice — kept notes re-attack on their next
    // step anyway.
    this.#synth.releaseMatching(`loop:${this.#playerId}:`);
    this.#sampler?.releaseMatching(`loop:${this.#playerId}:`);
    return this.#loopSteps;
  }

  /**
   * The held grow: stamp every finished voice once per extra old-length
   * block (2→4 bars copies once, 1→4 stamps three times). Copies get fresh
   * voice ids — and each chord member a fresh shared group — so they edit,
   * move and chop independently of the originals. Voices with no 'up' are
   * open takes (a finger still down): a copy could never get its note-off,
   * so it would sit as a mute strip forever — skip those.
   */
  #stampLoopCopies(from, to) {
    const entries = [...this.#byVoice.values()];
    const groups = new Map();
    const members = new Map();
    for (const entry of entries) {
      if (!entry.up) continue;
      const events = [...entry.ons, entry.up];
      const sourceGroup = events.find((event) => event.group)?.group;
      for (let offset = from; offset < to; offset += from) {
        let group;
        let voiceId;
        if (sourceGroup) {
          const key = `${sourceGroup}+${offset}`;
          group = groups.get(key);
          if (!group) {
            group = `dup:${this.#playerId}:${this.#dupSeq}`;
            this.#dupSeq += 1;
            groups.set(key, group);
          }
          const index = members.get(group) ?? 0;
          members.set(group, index + 1);
          voiceId = `${group}~${index}`;
        } else {
          voiceId = `dup:${this.#playerId}:${this.#dupSeq}`;
          this.#dupSeq += 1;
        }
        for (const event of events) {
          this.#put({ ...event, voiceId, group, step: (event.step + offset) % to });
        }
      }
    }
  }

  get events() {
    const step = this.stepSeconds;
    return this.#events.map((event) => ({
      ...event,
      at: event.step * step,
    }));
  }

  start() {
    this.#recording = true;
  }

  stop() {
    if (this.#recording) this.#closeOpenTakes();
    this.#recording = false;
  }

  /**
   * A finger still down when recording stops leaves an 'on' with no 'up', and
   * the loop would replay that note forever. End every open take now.
   */
  #closeOpenTakes() {
    const pos = this.#posNow();
    for (const voiceId of [...this.#line.keys()]) {
      const segment = this.#line.get(voiceId) ?? voiceId;
      const last = this.#byVoice.get(segment)?.ons.at(-1);
      if (last && this.#closeSingleTake(voiceId, this.#closeStep(segment, pos), last)) this.#commitTake(voiceId);
      else this.#takePre.delete(voiceId);
    }
    this.#line.clear();
    for (const voiceId of [...this.#chordTakes.keys()]) {
      const member = this.#chordTakes.get(voiceId)?.[0];
      const on = member && this.#byVoice.get(member)?.ons[0];
      if (on && this.#closeChordTake(voiceId, this.#closeStep(voiceId, pos), on)) this.#commitTake(voiceId);
      else {
        this.#chordTakes.delete(voiceId);
        this.#takePre.delete(voiceId);
      }
    }
    this.#chordTakes.clear();
    for (const sample of [...this.#openHits.keys()]) this.captureRelease(sample);
  }

  /**
   * A sampler pad tap. One hit = one one-step strip (on + up) so it reads in
   * the roll and loops forever. Each hit is its own undo step; while a finger
   * take is still open the hit joins the closed-log so that take's undo keeps
   * it. Never writes pitch data — `sample` says which pad sounded.
   */
  captureHit(sample, lagMs, clientStep) {
    if (!this.#recording || !sample) return false;
    // pos can sit below 0 while the transport counts in (or when the
    // audible clock trails the render clock): a negative quantize wraps
    // the tap to step loopSteps-1 instead of 0 — clamp before the floor.
    const pos = this.#capturePos(lagMs, clientStep);
    // Same anticipation window as note events — an early hit lands on the
    // coming step instead of dropping a whole 1/16 back. The player's
    // snap grid coarsens it: 1/8 lands on even, 1/4 on every 4th step.
    const s = this.#snapSteps;
    let step = (Math.floor(pos / s + 0.35 + 1e-6) * s) % this.#loopSteps;
    if (step < 0) step += this.#loopSteps;
    const voiceId = `hit:${this.#playerId}:${this.#hitSeq}`;
    this.#hitSeq += 1;
    const pre = this.exportEvents();
    const event = {
      voiceId,
      step,
      type: 'on',
      x: 0.5,
      y: 0.5,
      mode: 'single',
      instrument: SAMPLER_INSTRUMENT,
      direction: 'down',
      sample: String(sample),
    };
    this.#put(event);
    if (sampleMode(sample) === 'gate') {
      // Gate pads quantize only the START: the 'up' is written by
      // captureRelease at the real release position, kept as step + frac.
      // onAbs stores the QUANTIZED (unmodded) start — the same anticipation
      // the 'on' event got — while onPos keeps the raw press position so
      // captureRelease measures the real held span off the press. A raw
      // floor here would let an anticipated 'on' sit after its computed
      // 'up' — a wrap-length note.
      let opens = this.#openHits.get(String(sample));
      if (!opens) this.#openHits.set(String(sample), (opens = []));
      opens.push({ voiceId, onAbs: Math.floor(pos / s + 0.35 + 1e-6) * s, onPos: pos, on: event });
    } else {
      this.#put({ ...event, step: (step + 1) % this.#loopSteps, type: 'up' });
    }
    if (this.#takePre.size) this.#closedLog.push({ base: voiceId, events: this.#takeEvents(voiceId) });
    this.#lastTake = new Set([voiceId]);
    this.#takeSeq += 1;
    this.#onTake?.(pre);
    return 'note';
  }

  /**
   * Finger lifted off a gate pad while recording: close every open hit of
   * that sample at the unquantized position — the step the release fell in
   * carries `frac` (0..1 of a step), so playback cuts exactly where the
   * finger let go. One-shots never reach this.
   */
  captureRelease(sample, lagMs, clientStep) {
    const opens = this.#openHits.get(String(sample));
    if (!opens?.length) return false;
    this.#openHits.delete(String(sample));
    const pos = this.#capturePos(lagMs, clientStep);
    for (const hit of opens) {
      // A tap shorter than the anticipation gap still needs a real 'up'.
      // The span is the REAL held time measured from the raw press position,
      // hung off the quantized start so 'up' can never precede 'on'.
      const held = pos - (hit.onPos ?? hit.onAbs);
      // The 'up' hangs off the QUANTIZED attack (onAbs), not the raw press —
      // a snapped attack can sit ahead of the playhead yet 'up' still lands
      // strictly after 'on', so the real held span is written verbatim.
      const span = Math.min(Math.max(0.02, held), this.#loopSteps - 0.02);
      const absUp = hit.onAbs + span;
      const upStep = ((Math.floor(absUp) % this.#loopSteps) + this.#loopSteps) % this.#loopSteps;
      const frac = absUp - Math.floor(absUp);
      this.#put({ ...hit.on, step: upStep, type: 'up', frac });
      // The take's loop voice dies with the finger — same rule as
      // #silenceTake for notes; waiting for the recorded 'up' step would
      // leave a gate pad ringing (and lit) almost a whole extra cycle.
      this.#sampler?.release(`loop:${this.#playerId}:${hit.voiceId}`);
    }
    return 'note';
  }

  /**
   * Keep one note-on per voice per grid step (the last finger position in that
   * step wins). The event joins the loop on the next bar and repeats every bar.
   * `gesture` is the caller's own describe() result, sparing a re-resolve.
   */
  capture(event, gesture) {
    if (!this.#recording) return false;
    // Same <0 clamp as captureHit: a pre-step-0 press must quantize to
    // step 0, not wrap to the strip's far end.
    const pos = this.#capturePos(event.lagMs, event.clientStep);
    // Anticipation window: a press up to 35% early lands on the coming
    // step — floor(pos + 0.35) for 'down' AND 'move' so a quick tap-drag
    // can't write a false back-slide off the 'down'. The release keeps
    // round(): pos is monotonic inside a gesture, so 'up' never precedes
    // the 'on' that opened the take. Onsets quantize onto the player's
    // snap grid (1=1/16, 2=1/8, 4=1/4); the release stays unquantized.
    const s = this.#snapSteps;
    const attackAbs = event.type === 'up' ? null : Math.floor(pos / s + 0.35 + 1e-6) * s;
    let step = (event.type === 'up' ? Math.round(pos + 1e-6) : attackAbs) % this.#loopSteps;
    if (step < 0) step += this.#loopSteps;

    if (event.type === 'down') {
      this.#takes.set(event.id, (this.#takes.get(event.id) ?? 0) + 1);
    }
    const take = this.#takes.get(event.id) ?? 1;
    const voiceId = `${event.id}#${take}`;
    if (event.type === 'down' && !this.#takePre.has(voiceId)) {
      this.#takePre.set(voiceId, { events: this.exportEvents(), index: this.#closedLog.length });
    }

    // The caller may already hold the resolved gesture (attack/move both
    // describe the touch) — a second describe() here would repeat the work.
    const heard = gesture ?? (typeof this.#synth.describe === 'function' ? this.#synth.describe(event) : null);
    const degree = heard?.degree ?? event.degree;
    const pitched = { ...event, degree };

    // A re-press whose previous note-off never arrived must not orphan it.
    if (event.type === 'down' && take > 1) {
      const stale = `${event.id}#${take - 1}`;
      if (this.#chordTakes.has(stale)
        && this.#closeChordTake(stale, this.#closeStep(stale, pos), pitched)) this.#commitTake(stale);
      if (this.#line.has(stale)) {
        const seg = this.#line.get(stale) ?? stale;
        if (this.#closeSingleTake(stale, this.#closeStep(seg, pos), pitched)) this.#commitTake(stale);
      }
    }

    // The 'up' closes whichever kind of take is open — its own mode may
    // differ after a Notes/Chords flip while the finger is held.
    if (event.type === 'up') {
      const segId = this.#chordTakes.has(voiceId)
        ? voiceId
        : (this.#line.get(voiceId) ?? voiceId);
      const closed = this.#chordTakes.has(voiceId)
        ? this.#closeChordTake(voiceId, this.#closeStep(segId, pos), pitched)
        : this.#closeSingleTake(voiceId, this.#closeStep(segId, pos), pitched);
      if (closed) this.#commitTake(voiceId);
      // A restore wiped this take's events: nothing to close and the finger
      // is gone, so its stashed undo target is dead weight.
      else this.#takePre.delete(voiceId);
      return closed;
    }

    const chord = this.#chordDegrees(event, heard);
    if (chord) {
      if (this.#line.has(voiceId)) {
        const seg = this.#line.get(voiceId) ?? voiceId;
        this.#closeSingleTake(voiceId, this.#closeStep(seg, pos), pitched);
      }
      return this.#captureChord(event, step, voiceId, chord, attackAbs, pos);
    }
    if (this.#chordTakes.has(voiceId)) {
      this.#closeChordTake(voiceId, this.#closeStep(voiceId, pos), pitched);
    }

    const segment = this.#line.get(voiceId) ?? voiceId;
    const ons = this.#byVoice.get(segment)?.ons ?? [];
    const last = ons[ons.length - 1];
    if (last && storedPitchKey(last) === storedPitchKey(pitched)) {
      if (last.step === step) this.#put(this.#noteEvent(segment, step, 'on', pitched));
      return false;
    }
    if (last && last.step !== step) {
      this.#put(this.#noteEvent(segment, step, 'up', last));
      const next = `${voiceId}~n${step}`;
      this.#line.set(voiceId, next);
      this.#attackStep.set(next, step);
      this.#segAttack.set(next, attackAbs);
      this.#put(this.#noteEvent(next, step, 'on', pitched));
      return 'note';
    }
    if (!this.#attackStep.has(segment)) this.#attackStep.set(segment, step);
    if (!this.#segAttack.has(segment)) this.#segAttack.set(segment, attackAbs);
    if (!this.#takeAttack.has(voiceId)) this.#takeAttack.set(voiceId, attackAbs);
    this.#line.set(voiceId, segment);
    this.#put(this.#noteEvent(segment, step, 'on', pitched));
    return 'note';
  }

  #noteEvent(voiceId, step, type, event) {
    return {
      voiceId,
      step,
      type,
      x: event.x,
      y: event.y,
      mode: 'single',
      instrument: storedInstrument(event.instrument),
      direction: event.direction === 'up' ? 'up' : 'down',
      degree: storedDegree(event.degree),
    };
  }

  /**
   * Events one finger's take wrote: its base voice, `~` slide segments and
   * `@` chord members all share the `${id}#${take}` prefix. Other takes —
   * including one from a later `down` of the same finger — never match.
   */
  #takeEvents(base) {
    // Rows come back grouped per voice: undo restores through the keyed merge
    // in #commitTake, so cross-voice order is irrelevant — per-voice order holds.
    const events = [];
    for (const [voiceId, entry] of this.#byVoice) {
      if (voiceId !== base && !voiceId.startsWith(`${base}~`) && !voiceId.startsWith(`${base}@`)) continue;
      events.push(...entry.ons);
      if (entry.up) events.push(entry.up);
    }
    return events;
  }

  /**
   * A take completed: hand its undo target to the view. The pre-state is the
   * snapshot from the take's first note-on plus everything takes that closed
   * while it was open wrote — so undoing this take keeps those notes and
   * drops only this finger's own events.
   */
  #commitTake(base) {
    const stash = this.#takePre.get(base);
    this.#takePre.delete(base);
    if (stash) {
      const merged = new Map(stash.events.map((event) => [`${event.voiceId}:${event.step}:${event.type}`, event]));
      for (const closed of this.#closedLog.slice(stash.index)) {
        for (const event of closed.events) {
          merged.set(`${event.voiceId}:${event.step}:${event.type}`, event);
        }
      }
      this.#onTake?.([...merged.values()]);
    }
    const takeEvents = this.#takeEvents(base);
    this.#closedLog.push({ base, events: takeEvents });
    this.#lastTake = new Set(takeEvents.map((event) => event.voiceId));
    this.#takeSeq += 1;
    if (!this.#takePre.size) this.#closedLog.length = 0;
    // Take bookkeeping is dead weight once it commits — prune its
    // absolute-attack records (base + ~n segments) so nothing leaks.
    for (const id of [...this.#segAttack.keys()]) {
      if (id === base || id.startsWith(`${base}~`)) this.#segAttack.delete(id);
    }
  }

  /**
   * A wipe or an undo replaces the loop wholesale while fingers stay down.
   * Rebase every open take's undo target to the new world — its old snapshot
   * would otherwise resurrect events the restore just removed.
   */
  #rebaseTakeStashes() {
    if (!this.#takePre.size) return;
    const events = this.exportEvents();
    this.#closedLog.length = 0;
    for (const stash of this.#takePre.values()) {
      stash.events = events;
      stash.index = 0;
    }
  }

  /**
   * Write the note-off for whatever strip this finger's take is playing. `pitched`
   * describes where the note ended, so a release pitch differing from the last
   * recorded position is stored as its own tiny segment — same as the old 'up' path.
   */
  #closeSingleTake(voiceId, up, pitched) {
    this.#silenceTake(voiceId);
    const segment = this.#line.get(voiceId) ?? voiceId;
    const ons = this.#byVoice.get(segment)?.ons ?? [];
    const last = ons[ons.length - 1];
    // A restore mid-take wipes the take's events: a stranded 'up' must not
    // write a note-off for a note that is not there.
    if (!last) {
      this.#line.delete(voiceId);
      this.#takeAttack.delete(voiceId);
      this.#segAttack.delete(voiceId);
      this.#segAttack.delete(segment);
      return false;
    }
    // #closeStep guarantees upStep !== the segment's attack step — the old
    // equality fallback is subsumed by the strictly-positive formula.
    const upStep = up.upStep;
    if (storedPitchKey(last) !== storedPitchKey(pitched) && last.step !== upStep) {
      this.#put(this.#noteEvent(segment, upStep, 'up', last));
      const next = `${voiceId}~n${upStep}`;
      this.#line.set(voiceId, next);
      this.#attackStep.set(next, upStep);
      this.#segAttack.set(next, up.upAbs);
      this.#put(this.#noteEvent(next, upStep, 'on', pitched));
      this.#put(this.#noteEvent(next, (upStep + 1) % this.#loopSteps, 'up', pitched));
      this.#line.delete(voiceId);
      this.#takeAttack.delete(voiceId);
      this.#segAttack.delete(segment);
      return 'note';
    }
    if (storedPitchKey(last) !== storedPitchKey(pitched)) {
      this.#put(this.#noteEvent(segment, last.step, 'on', pitched));
    }
    this.#put(this.#noteEvent(segment, upStep, 'up', pitched));
    this.#line.delete(voiceId);
    this.#takeAttack.delete(voiceId);
    this.#segAttack.delete(segment);
    return 'note';
  }

  #closeChordTake(voiceId, up, event) {
    this.#silenceTake(voiceId);
    const members = this.#chordTakes.get(voiceId) || [];
    // After a mid-take restore only members whose 'on' is still there can
    // take a note-off; a wiped take leaves nothing to close.
    const sounding = members.filter((member) => this.#byVoice.get(member)?.ons.length);
    if (!sounding.length) {
      this.#chordTakes.delete(voiceId);
      this.#takeAttack.delete(voiceId);
      this.#segAttack.delete(voiceId);
      return false;
    }
    const upStep = up.upStep;
    const instrument = normalizeInstrument(event.instrument);
    for (const member of sounding) {
      const on = this.#byVoice.get(member)?.ons[0];
      this.#put({
        voiceId: member,
        step: upStep,
        type: 'up',
        x: event.x,
        y: event.y,
        mode: 'single',
        instrument: on?.instrument ?? instrument,
        direction: event.direction === 'up' ? 'up' : 'down',
        degree: on?.degree,
        group: on?.group,
      });
    }
    this.#chordTakes.delete(voiceId);
    this.#takeAttack.delete(voiceId);
    this.#segAttack.delete(voiceId);
    return 'chord';
  }

  #chordDegrees(event, gesture) {
    if (event.mode !== 'chords' || isMonoInstrument(normalizeInstrument(event.instrument))) return null;
    const heard = gesture ?? (typeof this.#synth.describe === 'function' ? this.#synth.describe(event) : null);
    if (!heard || heard.mode !== 'chords' || isMonoInstrument(heard.instrument)) return null;
    const degrees = chordToneDegrees(heard);
    return degrees.length > 1 ? degrees : null;
  }

  #captureChord(event, step, voiceId, degrees, attackAbs = null, pos = step) {
    if (event.type === 'up') return this.#closeChordTake(voiceId, this.#closeStep(voiceId, pos), event);
    const instrument = normalizeInstrument(event.instrument);
    const current = this.#chordTakes.get(voiceId) || [];
    const currentDegrees = [];
    for (const id of current) {
      const on = this.#byVoice.get(id)?.ons[0];
      if (on?.degree != null) currentDegrees.push(on.degree);
    }
    if (current.length && sameDegreeSet(currentDegrees, degrees)) return false;
    // The chord shape changed mid-hold: give the previous members their
    // note-offs before this take starts tracking the new set.
    if (current.length) this.#closeChordTake(voiceId, this.#closeStep(voiceId, pos), event);
    const sounding = this.#degreesCovering(instrument, step);
    if (!sameDegreeSet(sounding, degrees)) this.#chopChords(instrument, step);
    const generation = (this.#chordGen.get(voiceId) ?? 0) + 1;
    this.#chordGen.set(voiceId, generation);
    const group = `${voiceId}@${generation}`;
    const members = degrees.map((degree, index) => {
      const id = `${group}~${index}`;
      this.#put({
        voiceId: id,
        step,
        type: 'on',
        x: event.x,
        y: event.y,
        mode: 'single',
        instrument,
        direction: event.direction === 'up' ? 'up' : 'down',
        degree,
        group,
      });
      return id;
    });
    this.#chordTakes.set(voiceId, members);
    this.#attackStep.set(voiceId, step);
    if (attackAbs !== null) {
      this.#takeAttack.set(voiceId, attackAbs);
      this.#segAttack.set(voiceId, attackAbs);
    }
    return 'chord';
  }

  /** True when `step` falls inside a note that is still sounding. The end step itself is free. */
  #soundsAt(start, end, step) {
    if (end == null) return true;
    if (end === start) return false;
    if (end > start) return step > start && step < end;
    return step > start || step < end;
  }

  #degreesCovering(instrument, step) {
    const degrees = [];
    for (const entry of this.#byVoice.values()) {
      // Only the first chord 'on' per voice counts — later ones share its span.
      const event = entry.ons.find((item) => item.group
        && normalizeInstrument(item.instrument) === instrument);
      if (!event) continue;
      const active = event.step === step || this.#soundsAt(event.step, entry.up ? entry.up.step : null, step);
      if (!active || event.degree == null) continue;
      degrees.push(event.degree);
    }
    return degrees;
  }

  /** End still-sounding chord notes of this instrument where the new chord attacks. */
  #chopChords(instrument, step) {
    const voices = [];
    for (const [voiceId, entry] of this.#byVoice) {
      if (entry.ons.some((event) => event.group
        && normalizeInstrument(event.instrument) === instrument)) voices.push(voiceId);
    }
    for (const voiceId of voices) {
      const entry = this.#byVoice.get(voiceId);
      const on = entry?.ons[0];
      if (!on) continue;
      const up = entry.up;
      const loopId = `loop:${this.#playerId}:${voiceId}`;
      if (on.step === step) {
        this.#synth.choke(loopId);
        this.#forgetVoice(voiceId);
        continue;
      }
      if (!this.#soundsAt(on.step, up ? up.step : null, step)) continue;
      this.#synth.choke(loopId);
      this.#setReleaseStep(voiceId, step);
    }
  }

  /** Cut the single grid tick — the timeline keeps nothing for an empty loop. */
  #disarmLoop() {
    this.#tickCount = null;
    if (!this.#scheduled.length) return;
    this.#tone.getTransport().clear(this.#scheduled[0]);
    this.#scheduled = [];
  }

  #setReleaseStep(voiceId, step) {
    const entry = this.#byVoice.get(voiceId);
    const ons = entry?.ons ?? [];
    if (!ons.length) return;
    const start = Math.min(...ons.map((event) => event.step));
    if (start === step) {
      this.#forgetVoice(voiceId);
      return;
    }
    const up = entry.up;
    if (up?.step === step) return;
    if (up) {
      this.#moveEventStep(up, step);
      return;
    }
    const template = ons[0];
    this.#put({
      voiceId,
      step,
      type: 'up',
      x: template.x,
      y: template.y,
      mode: template.mode,
      instrument: template.instrument,
      direction: template.direction,
      degree: template.degree,
      group: template.group,
      sample: template.sample,
    });
  }

  #cutByNewChord(event) {
    if (!event.group) return false;
    const instrument = normalizeInstrument(event.instrument);
    return this.#events.some((other) =>
      other.type === 'on'
      && other.group
      && other.group !== event.group
      && other.step === event.step
      && normalizeInstrument(other.instrument) === instrument,
    );
  }

  /** Keep #sampleCounts in step with sampler 'on' events entering/leaving #events. */
  #countSample(event, delta) {
    if (event.type !== 'on' || event.sample == null) return;
    if (storedInstrument(event.instrument) !== SAMPLER_INSTRUMENT) return;
    const key = String(event.sample);
    const next = (this.#sampleCounts.get(key) ?? 0) + delta;
    if (next > 0) this.#sampleCounts.set(key, next);
    else this.#sampleCounts.delete(key);
  }

  /** Track an event under its voiceId — mirrors #events for O(1) voice lookups. */
  #indexEvent(event) {
    let entry = this.#byVoice.get(event.voiceId);
    if (!entry) {
      entry = { ons: [], up: null, seq: this.#voiceSeq++ };
      this.#byVoice.set(event.voiceId, entry);
    }
    if (event.type === 'on') entry.ons.push(event);
    else entry.up = event;
  }

  /** Drop a single event from its step bucket (voice-removal paths). */
  #unindexEvent(event) {
    const bucket = this.#byStep.get(event.step);
    if (!bucket) return;
    const index = bucket.indexOf(event);
    if (index >= 0) bucket.splice(index, 1);
    if (!bucket.length) this.#byStep.delete(event.step);
  }

  /**
   * Swap one live event for a new object across every index. Events are
   * immutable so undo snapshots sharing them stay frozen; the slot in
   * #events order is kept so export stays stable.
   */
  #replaceEvent(oldEvent, next) {
    const index = this.#events.indexOf(oldEvent);
    if (index < 0) return null;
    this.#events[index] = next;
    this.#byKey.delete(`${oldEvent.voiceId}:${oldEvent.step}:${oldEvent.type}`);
    this.#byKey.set(`${next.voiceId}:${next.step}:${next.type}`, next);
    const bucket = this.#byStep.get(oldEvent.step);
    if (next.step === oldEvent.step) {
      if (bucket) {
        const at = bucket.indexOf(oldEvent);
        if (at >= 0) bucket[at] = next;
      }
    } else {
      if (bucket) {
        const at = bucket.indexOf(oldEvent);
        if (at >= 0) bucket.splice(at, 1);
        if (!bucket.length) this.#byStep.delete(oldEvent.step);
      }
      const target = this.#byStep.get(next.step);
      if (target) target.push(next);
      else this.#byStep.set(next.step, [next]);
    }
    const entry = this.#byVoice.get(next.voiceId);
    if (entry) {
      const at = entry.ons.indexOf(oldEvent);
      if (at >= 0) entry.ons[at] = next;
      if (entry.up === oldEvent) entry.up = next;
    }
    this.#invalidateNotes();
    return next;
  }

  /**
   * Re-point an event at another step — the replacement keeps the slot in
   * #events order so undo snapshots and export stay stable.
   */
  #moveEventStep(event, step) {
    if (event.step === step) return;
    this.#replaceEvent(event, { ...event, step });
  }

  /** Rebuild the step index after bulk step rewrites (setLoopSteps). */
  #rebuildStepIndex() {
    this.#byStep.clear();
    for (const event of this.#events) {
      const bucket = this.#byStep.get(event.step);
      if (bucket) bucket.push(event);
      else this.#byStep.set(event.step, [event]);
    }
  }

  #put(event) {
    this.#invalidateNotes();
    const key = `${event.voiceId}:${event.step}:${event.type}`;
    const existing = this.#byKey.get(key);
    if (existing) {
      // Same key, updated payload — replace, never mutate: older snapshots
      // hold this very object.
      const next = {
        ...existing,
        x: event.x,
        y: event.y,
        mode: event.mode,
        instrument: event.instrument,
        direction: event.direction,
        degree: event.degree,
        group: event.group,
      };
      if (event.midi !== undefined) next.midi = storedMidi(event.midi);
      const sampleChanged = event.sample !== undefined && event.sample !== existing.sample;
      if (sampleChanged) next.sample = event.sample;
      if (event.frac !== undefined) next.frac = event.frac;
      if (sampleChanged) this.#countSample(existing, -1);
      const applied = this.#replaceEvent(existing, next);
      if (sampleChanged) this.#countSample(applied ?? existing, 1);
      return;
    }
    this.#byKey.set(key, event);
    this.#indexEvent(event);
    this.#events.push(event);
    this.#countSample(event, 1);
    const bucket = this.#byStep.get(event.step);
    if (bucket) bucket.push(event);
    else this.#byStep.set(event.step, [event]);
    this.#armLoop();
  }

  /**
   * The loop's only transport event: a 16th-note tick anchored at tick 0.
   * Tone re-syncs a repeat on every transport start/seek, and the index is
   * keyed by absolute step — a dense loop keeps one live timeline entry while
   * notes come and go freely.
   */
  #armLoop() {
    if (this.#scheduled.length) return;
    const eventId = this.#tone.getTransport().scheduleRepeat((time) => this.#tick(time), '16n', 0);
    this.#scheduled.push(eventId);
  }

  /** Armed iff the loop holds events: scheduledCount is 0 or 1, never 2×events. */
  #syncTick() {
    if (this.#events.length) this.#armLoop();
    else this.#disarmLoop();
  }

  /**
   * Grid tick → perform every event on this step. Each scheduleRepeat
   * callback IS one 16th — counting callbacks can never skip, while
   * getTicksAtTime(time) under a mid-ramp tempo change can project a step
   * ahead and jump over an 'up', leaving its loop voice ringing forever.
   * The count reseeds from the projection only on a real discontinuity:
   * transport.ticks going backwards by more than a step (restart/seek).
   * Forward tick bursts — the clock reflecting two events delivered in one
   * pass — and the few-tick wobble a bpm re-basing produces are delivery
   * artifacts, not jumps, so they must never reseed.
   */
  #tick(time) {
    const transport = this.#tone.getTransport();
    const ticksPerStep = (transport.PPQ || 192) / 4;
    let real;
    try {
      real = transport.ticks;
    } catch {
      real = this.#realTicks ?? 0;
    }
    const restarted = real < (this.#realTicks ?? real) - ticksPerStep;
    this.#realTicks = real;
    if (this.#tickCount == null || restarted) {
      try {
        this.#tickCount = Math.round(transport.getTicksAtTime(time) / ticksPerStep);
      } catch {
        this.#tickCount = Math.round(real / ticksPerStep);
      }
    } else {
      this.#tickCount += 1;
    }
    let step = this.#tickCount % this.#loopSteps;
    if (step < 0) step += this.#loopSteps;
    const events = this.#byStep.get(step);
    if (!events) return;
    // 'up' events always perform before 'on' events on the same step: an
    // on-before-up ordering on the shared mono bass would release the NEW
    // attack 0.5 ms after it fired. Bucket order inside each class is kept.
    // Exception: a legato 808 (drill) flips it — its 'on' glides the still-
    // held mono voice, then the old note's 'up' only frees the stack slot.
    const gliding = this.#synth.eightGlides?.() === true;
    for (const event of events) {
      if (event.type !== 'up' && gliding && normalizeInstrument(event.instrument) === '808') {
        this.#perform(event, time);
      }
    }
    for (const event of events) if (event.type === 'up') this.#perform(event, time);
    for (const event of events) {
      if (event.type !== 'up' && !(gliding && normalizeInstrument(event.instrument) === '808')) {
        this.#perform(event, time);
      }
    }
  }

  /** Schedule the loop again after the audio clock was parked. */
  rearm() {
    this.#rearmAll();
  }

  #rearmAll() {
    this.#disarmLoop();
    this.#syncTick();
  }

  /** Audio-clock time when this mono strip ends, matching the roll length. */
  #monoUntil(event, time) {
    if (!isMonoInstrument(normalizeInstrument(event.instrument))) return undefined;
    return time + this.#eventUntilSteps(event) * this.stepSeconds;
  }

  /**
   * This 'on's recorded span in 16th steps (release frac included) — the
   * watchdog deadline. The step count is fixed at record time; the seconds
   * are resolved against the live bpm so a tempo drop never amputates it.
   */
  #eventUntilSteps(event) {
    const up = this.#byVoice.get(event.voiceId)?.up;
    let span = 1;
    if (up && up.step !== event.step) {
      span = up.step - event.step + (up.frac || 0);
      if (span <= 0) span += this.#loopSteps;
    }
    return Math.max(1, Math.min(this.#loopSteps, span));
  }

  /** A note-on only sounds once its note-off exists; an open take has none yet. */
  #hasUp(voiceId) {
    return this.#byVoice.get(voiceId)?.up != null;
  }

  /** Closed-note rows changed — drop the cache and bump the version. */
  #invalidateNotes() {
    this.#notesCache = null;
    this.#notesVersion += 1;
  }

  /**
   * Strictly-positive take close — one formula replacing the 0.15 staccato
   * windows and the up===attack equality fallbacks. The 'up' lands at least
   * one step after the segment's absolute attack and at most loopSteps−1
   * steps later: without the upper clamp a hold ≥ loopSteps would wrap
   * upAbs onto the attack step, and #tick would fire on+up in the same
   * bucket (killing the sustain). upStep ≠ attackStep is now invariant
   * for any hold from 0 to ∞.
   */
  #closeStep(segment, pos) {
    const segAbs =
      this.#segAttack.get(segment) ?? this.#takeAttack.get(segment) ?? Math.floor(pos);
    const minUp = segAbs + 1;
    const maxUp = segAbs + Math.max(1, this.#loopSteps - 1);
    const upAbs = Math.min(maxUp, Math.max(minUp, Math.round(pos + 1e-6)));
    return {
      upAbs,
      upStep: ((upAbs % this.#loopSteps) + this.#loopSteps) % this.#loopSteps,
    };
  }

  /** Finger up: the take's loop voices die now, not when the recorded 'up' step comes around. */
  #silenceTake(voiceId) {
    this.#synth.release(`loop:${this.#playerId}:${voiceId}`);
    this.#synth.releaseMatching(`loop:${this.#playerId}:${voiceId}~`);
    this.#synth.releaseMatching(`loop:${this.#playerId}:${voiceId}@`);
  }

  #perform(event, time) {
    const id = `loop:${this.#playerId}:${event.voiceId}`;
    if (event.instrument === SAMPLER_INSTRUMENT) {
      // 'up' with a frac cuts inside the step — gate hits keep their real
      // recorded length; only the start was quantized. A one-shot's 'up'
      // only draws the roll strip: the voice rings to its buffer end.
      if (event.type === 'up') {
        if (sampleMode(event.sample) === 'gate')
          this.#sampler?.release(id, time + (event.frac || 0) * this.stepSeconds);
      }
      // Beat-locked pads replay at the hit's own loop position — a bar-3
      // trigger continues the loop's third bar, wherever it was tapped.
      else
        this.#sampler?.trigger(event.sample, {
          time,
          id,
          phase: event.step * this.stepSeconds,
          cycle: this.#loopSteps * this.stepSeconds,
          // A gate pad's lease deadline is its recorded span; a one-shot
          // rings to its buffer end instead, so it carries no steps bound.
          untilSteps: sampleMode(event.sample) === 'gate' ? this.#eventUntilSteps(event) : null,
        });
      return;
    }
    if (event.type === 'up') {
      const at = time + (event.frac || 0) * this.stepSeconds;
      if (this.#cutByNewChord(event)) this.#synth.choke(id, at);
      else this.#synth.release(id, at);
      return;
    }
    // A note with no 'up' yet — the finger is still down or the off was lost —
    // would ring the whole cycle, so the live take does not preview.
    if (!this.#hasUp(event.voiceId)) return;
    this.#synth.attack({
      id,
      x: event.x,
      y: event.y,
      mode: event.mode,
      instrument: event.instrument,
      direction: event.direction,
      degree: event.degree,
      midi: event.midi,
      time,
      until: this.#monoUntil(event, time),
      untilSteps: this.#eventUntilSteps(event),
      chordGroup: event.group || undefined,
    });
  }

  /**
   * One strip per pitch. A bass or pad slide used to keep every step on the
   * first note, so a later C disappeared behind the opening D#.
   */
  /**
   * Committed rows only — a still-open segment is not a note yet: the live
   * overlay paints it via openTakes() instead. endStep stays mod-space
   * (up.step + frac), so every consumer's span math is honest and the
   * cache is always trustworthy.
   */
  notes() {
    if (this.#notesCache) return this.#notesCache.slice();
    const rows = [];
    for (const [voiceId, group] of this.#byVoice) {
      const segments = [];
      for (const on of group.ons) {
        const key = storedPitchKey(on);
        const previous = segments[segments.length - 1];
        if (previous?.key === key) continue;
        if (previous) previous.end = on.step;
        segments.push({ on, key, end: null });
      }
      if (!segments.length) continue;
      // The 'up' may carry a sub-step frac — gate hits end off-grid.
      segments[segments.length - 1].end = group.up ? group.up.step + (group.up.frac || 0) : null;
      const split = segments.length > 1;
      for (const segment of segments) {
        const step = segment.on.step;
        let endStep = segment.end;
        // end == null → the segment's take is still open: skip — the
        // overlay owns it until the 'up' lands.
        if (endStep == null) continue;
        if (endStep === step) endStep = (step + 1) % this.#loopSteps;
        rows.push({
          voiceId: split ? `${voiceId}@@${step}` : voiceId,
          x: segment.on.x,
          y: segment.on.y,
          instrument: segment.on.instrument,
          mode: segment.on.mode,
          degree: segment.on.degree,
          midi: segment.on.midi,
          sample: segment.on.sample,
          group: segment.on.group,
          step,
          endStep,
          seq: group.seq,
        });
      }
    }
    // Numeric creation order breaks step ties — localeCompare profiled hot here.
    rows.sort((a, b) => a.step - b.step || a.seq - b.seq);
    const built = rows.map(({ seq, ...note }) => note);
    this.#notesCache = built;
    return built.slice();
  }

  /**
   * Cheap snapshot of every still-open segment for the live overlay.
   * Singles expose their current ~n segment; chord takes aggregate to one
   * row per finger (never overlapping member overlays); gate pads one row
   * per held hit. attackAbs lives in #posNow's absolute step domain so the
   * UI grows the bar by posNow - attackAbs without touching #events.
   */
  openTakes() {
    const takes = [];
    const noteRow = (id, segId, kind) => {
      const step = this.#attackStep.get(segId);
      const attackAbs = this.#segAttack.get(segId) ?? this.#takeAttack.get(id);
      if (step === undefined || attackAbs === undefined) return;
      const on = this.#byVoice.get(segId)?.ons.at(-1);
      if (!on) return;
      takes.push({ id, segId, step, attackAbs, kind, instrument: on.instrument, x: on.x });
    };
    for (const [voiceId, segment] of this.#line) noteRow(voiceId, segment, 'note');
    for (const voiceId of this.#chordTakes.keys()) {
      const step = this.#attackStep.get(voiceId);
      const attackAbs = this.#segAttack.get(voiceId) ?? this.#takeAttack.get(voiceId);
      if (step === undefined || attackAbs === undefined) continue;
      const member = this.#chordTakes.get(voiceId)?.[0];
      const on = member && this.#byVoice.get(member)?.ons[0];
      takes.push({
        id: voiceId,
        segId: voiceId,
        step,
        attackAbs,
        kind: 'chord',
        instrument: on?.instrument,
        x: on?.x,
      });
    }
    for (const opens of this.#openHits.values()) {
      for (const hit of opens) {
        takes.push({
          id: hit.voiceId,
          segId: hit.voiceId,
          step: ((hit.onAbs % this.#loopSteps) + this.#loopSteps) % this.#loopSteps,
          attackAbs: hit.onAbs,
          kind: 'hit',
          instrument: hit.on?.instrument ?? SAMPLER_INSTRUMENT,
          x: hit.on?.x,
        });
      }
    }
    return takes;
  }

  /**
   * Live event objects for undo — immutable by contract, so a snapshot
   * keeps exactly what it captured while the loop edits around it.
   * No audio nodes, no buffers, no copies.
   */
  exportEvents() {
    return this.#events.slice();
  }

  restoreEvents(events) {
    // Voices mid-note right now keep playing if the restore brings them back
    // unchanged — an undo must not silence notes it did not touch.
    const sounding = this.#soundingVoices();
    this.#disarmLoop();
    // Sample hits in the snapshot pull the lazy pad buffers — the first
    // replayed hit sounds instead of waiting out a fetch.
    if ((events || []).some((event) => event.instrument === SAMPLER_INSTRUMENT)) {
      this.#sampler?.ensureLoaded();
    }
    this.#events = [];
    this.#byKey.clear();
    this.#byStep.clear();
    this.#byVoice.clear();
    this.#invalidateNotes();
    this.#sampleCounts.clear();
    this.#attackStep.clear();
    this.#takeAttack.clear();
    this.#segAttack.clear();
    this.#chordTakes.clear();
    this.#chordGen.clear();
    this.#line.clear();
    this.#openHits.clear();
    for (const event of events || []) {
      const original = Math.round(Number(event.step) || 0);
      const step = Math.max(0, Math.min(this.#loopSteps - 1, original));
      const next = {
        voiceId: String(event.voiceId),
        type: event.type === 'up' ? 'up' : 'on',
        x: event.x,
        y: event.y,
        mode: event.mode,
        instrument: event.instrument,
        direction: event.direction === 'up' ? 'up' : 'down',
        degree: storedDegree(event.degree),
        midi: storedMidi(event.midi),
        group: event.group || undefined,
        sample: event.sample,
        frac: Number.isFinite(Number(event.frac)) ? Number(event.frac) : undefined,
      };
      // Steps past the live loop end (a snapshot taken at a longer length)
      // park in the stash — a regrow puts them back, no collapse onto the
      // last step.
      if (original >= this.#loopSteps) {
        this.#dropped.push({ ...next, step: original });
        continue;
      }
      this.#put({ ...next, step });
    }
    this.#rebaseTakeStashes();
    for (const [voiceId, sig] of sounding) {
      const entry = this.#byVoice.get(voiceId);
      if (entry && this.#voiceSig(entry) === sig) continue;
      this.#synth.release(`loop:${this.#playerId}:${voiceId}`);
      this.#synth.releaseMatching(`loop:${this.#playerId}:${voiceId}~`);
      this.#synth.releaseMatching(`loop:${this.#playerId}:${voiceId}@`);
      this.#sampler?.release(`loop:${this.#playerId}:${voiceId}`);
    }
  }

  /** voiceId → signature for voices sounding on the current loop step. */
  #soundingVoices() {
    let step = Math.round(this.#posNow() + 1e-6) % this.#loopSteps;
    if (step < 0) step += this.#loopSteps;
    const map = new Map();
    for (const [voiceId, entry] of this.#byVoice) {
      if (!entry.ons.length || !entry.up) continue;
      const start = Math.min(...entry.ons.map((event) => event.step));
      if (!this.#soundsAt(start, entry.up.step, step)) continue;
      map.set(voiceId, this.#voiceSig(entry));
    }
    return map;
  }

  /** Everything that decides what a sounding voice does next — and how it rings. */
  #voiceSig(entry) {
    const ons = entry.ons
      .map((event) => `${event.step}~${event.degree ?? ''}~${event.midi ?? ''}~${event.sample ?? ''}~${event.x ?? ''}`)
      .sort();
    return `${ons.join('|')}→${entry.up ? `${entry.up.step}~${entry.up.frac ?? ''}` : ''}`;
  }

  /**
   * A note that was not recorded. One step long, written into the step index
   * like every other loop event. Pass `duration` for longer strips.
   */
  addNote({ step, x, y, instrument, mode = 'single', direction = 'down', degree, midi, sample, duration } = {}) {
    const voiceId = `placed:${this.#playerId}:${this.#placed}`;
    this.#placed += 1;
    const start = Math.max(0, Math.min(this.#loopSteps - 1, Math.round(Number(step) || 0)));
    const span = Math.max(1, Math.min(this.#loopSteps - 1, Math.round(Number(duration) || 1)));
    const end = (start + span) % this.#loopSteps;
    const next = {
      x,
      y: Number.isFinite(Number(y)) ? Number(y) : 0.55,
      mode: mode === 'chords' ? 'chords' : 'single',
      instrument: storedInstrument(instrument),
      direction: direction === 'up' ? 'up' : 'down',
      degree: storedDegree(degree),
      midi: storedMidi(midi),
      sample,
    };
    this.#put({ voiceId, step: start, type: 'on', ...next });
    this.#put({ voiceId, step: end, type: 'up', ...next });
    return voiceId;
  }

  /** Slide one recorded note in time and pitch. Pass `duration` to resize it, `sample` to re-lane a hit. */
  moveNote(voiceId, change = {}) {
    const segment = segmentVoice(voiceId);
    if (segment) return this.#moveSegment(segment, change);
    const { step, x, degree, midi, duration: durationArg, sample } = change;
    const entry = this.#byVoice.get(voiceId);
    const ons = entry?.ons ?? [];
    if (!ons.length) return false;
    const start = Math.min(...ons.map((event) => event.step));
    const up = entry?.up;
    let duration = (up?.step ?? start + 1) - start;
    if (duration <= 0) duration += this.#loopSteps;
    duration = Math.max(1, Math.min(this.#loopSteps - 1, duration));
    if (Number.isFinite(Number(durationArg))) {
      duration = Math.max(1, Math.min(this.#loopSteps - 1, Math.round(Number(durationArg))));
    }
    const template = ons[0];
    const nextStart = Math.max(0, Math.min(this.#loopSteps - 1, Math.round(Number(step) || 0)));
    const nextEnd = (nextStart + duration) % this.#loopSteps;
    const nextX = Number.isFinite(Number(x)) ? Number(x) : template.x;
    const nextDegree = degree === undefined ? template.degree : storedDegree(degree);
    const nextMidi = midi === undefined ? template.midi : storedMidi(midi);
    const nextSample = sample === undefined ? template.sample : String(sample);
    this.#forgetVoice(voiceId);
    this.#put({
      voiceId,
      step: nextStart,
      type: 'on',
      x: nextX,
      y: template.y,
      mode: template.mode,
      instrument: template.instrument,
      direction: template.direction,
      degree: nextDegree,
      midi: nextMidi,
      group: template.group,
      sample: nextSample,
    });
    this.#put({
      voiceId,
      step: nextEnd === nextStart ? (nextStart + 1) % this.#loopSteps : nextEnd,
      type: 'up',
      x: nextX,
      y: template.y,
      mode: template.mode,
      instrument: template.instrument,
      direction: template.direction,
      degree: nextDegree,
      midi: nextMidi,
      group: template.group,
      sample: nextSample,
    });
    return true;
  }

  #forgetVoice(voiceId) {
    const entry = this.#byVoice.get(voiceId);
    const removed = entry ? [...entry.ons] : [];
    if (entry?.up) removed.push(entry.up);
    this.#events = this.#events.filter((event) => event.voiceId !== voiceId);
    this.#byVoice.delete(voiceId);
    this.#invalidateNotes();
    for (const event of removed) {
      this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
      this.#unindexEvent(event);
      this.#countSample(event, -1);
    }
    this.#attackStep.delete(voiceId);
    this.#takeAttack.delete(voiceId);
    this.#segAttack.delete(voiceId);
    this.#syncTick();
    this.#synth.release(`loop:${this.#playerId}:${voiceId}`);
  }

  #moveSegment({ base, step: fromStep }, { step, x, degree, midi, duration: durationArg, sample } = {}) {
    const entry = this.#byVoice.get(base);
    const ons = entry?.ons ?? [];
    const index = ons.findIndex((event) => event.step === fromStep);
    if (index < 0) return false;
    this.#invalidateNotes();
    const target = ons[index];
    const next = ons[index + 1];
    const up = entry.up;
    const start = Math.max(0, Math.min(this.#loopSteps - 1, Math.round(Number(step) ?? fromStep)));
    this.#retarget(target, start);
    // #retarget swaps objects now — field edits must land on the live one.
    const live = ons[index] ?? target;
    const patch = {};
    if (x != null) patch.x = Number(x);
    if (degree !== undefined) patch.degree = storedDegree(degree);
    if (midi !== undefined) patch.midi = storedMidi(midi);
    const sampleChanged = sample !== undefined && String(sample) !== live.sample;
    if (sampleChanged) patch.sample = String(sample);
    if (Object.keys(patch).length) {
      if (sampleChanged) this.#countSample(live, -1);
      const applied = this.#replaceEvent(live, { ...live, ...patch });
      if (sampleChanged) this.#countSample(applied ?? live, 1);
    }
    if (!Number.isFinite(Number(durationArg))) return true;
    const duration = Math.max(1, Math.min(this.#loopSteps - 1, Math.round(Number(durationArg))));
    const end = (start + duration) % this.#loopSteps;
    if (next) this.#retarget(next, end === start ? (start + 1) % this.#loopSteps : end);
    else if (up) this.#retarget(up, end === start ? (start + 1) % this.#loopSteps : end);
    return true;
  }

  #retarget(event, step) {
    if (!event || event.step === step) return;
    const key = `${event.voiceId}:${step}:${event.type}`;
    const occupied = this.#byKey.get(key);
    if (occupied && occupied !== event) return;
    this.#moveEventStep(event, step);
  }

  /** Drop one recorded note and its note-off. The rest of the loop stays. */
  removeNote(voiceId) {
    this.#invalidateNotes();
    const segment = segmentVoice(voiceId);
    // A deliberate delete must not come back on a later regrow.
    this.#dropped = this.#dropped.filter((event) => event.voiceId !== (segment?.base ?? voiceId));
    if (segment) {
      const removed = [];
      this.#events = this.#events.filter((event) => {
        if (event.voiceId !== segment.base || event.type !== 'on' || event.step !== segment.step) return true;
        removed.push(event);
        return false;
      });
      const entry = this.#byVoice.get(segment.base);
      if (entry) entry.ons = entry.ons.filter((event) => event.step !== segment.step);
      for (const event of removed) {
        this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
        this.#unindexEvent(event);
        this.#countSample(event, -1);
      }
      const still = Boolean(entry?.ons.length);
      if (!still) {
        const ups = [];
        this.#events = this.#events.filter((event) => {
          if (event.voiceId !== segment.base || event.type !== 'up') return true;
          ups.push(event);
          return false;
        });
        if (entry) entry.up = null;
        for (const event of ups) {
          this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
          this.#unindexEvent(event);
        }
      }
      if (entry && !entry.ons.length && !entry.up) this.#byVoice.delete(segment.base);
      if (removed.length) this.#synth.release(`loop:${this.#playerId}:${segment.base}`);
      this.#syncTick();
      return removed.length > 0;
    }
    const removed = [];
    this.#events = this.#events.filter((event) => {
      if (event.voiceId !== voiceId) return true;
      removed.push(event);
      return false;
    });
    this.#byVoice.delete(voiceId);
    for (const event of removed) {
      this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
      this.#unindexEvent(event);
      this.#countSample(event, -1);
    }
    this.#attackStep.delete(voiceId);
    this.#takeAttack.delete(voiceId);
    this.#syncTick();
    this.#synth.release(`loop:${this.#playerId}:${voiceId}`);
    this.#sampler?.release(`loop:${this.#playerId}:${voiceId}`);
    return removed.length > 0;
  }

  /** Drop every note of one instrument. Other instruments and the drum grid stay. */
  clearInstrument(instrument) {
    const id = storedInstrument(instrument);
    this.#dropped = this.#dropped.filter((event) => storedInstrument(event.instrument) !== id);
    const voiceIds = new Set(
      this.#events.filter((event) => storedInstrument(event.instrument) === id).map((event) => event.voiceId),
    );
    if (!voiceIds.size) return 0;
    for (const voiceId of voiceIds) this.removeNote(voiceId);
    return voiceIds.size;
  }

  /** Drop every recorded hit of one sampler pad — the erase mode of the grid. */
  clearSample(sample) {
    const id = String(sample ?? '');
    // Erasing mid-hold: forget the open gate too, or the release would
    // write an 'up' for events that no longer exist.
    this.#openHits.delete(id);
    this.#dropped = this.#dropped.filter(
      (event) => !(storedInstrument(event.instrument) === SAMPLER_INSTRUMENT && event.sample === id),
    );
    const voiceIds = new Set(
      this.#events
        .filter((event) => storedInstrument(event.instrument) === SAMPLER_INSTRUMENT && event.sample === id)
        .map((event) => event.voiceId),
    );
    if (!voiceIds.size) return 0;
    for (const voiceId of voiceIds) this.removeNote(voiceId);
    return voiceIds.size;
  }

  /**
   * Voices a still-open take owns: the finger's base plus its `~`/`@`
   * descendants, and every open gate hit. A note under a held finger never
   * shifts — and its undo stash must not resurrect pre-shift positions.
   */
  #openVoiceIds() {
    const open = new Set();
    for (const hits of this.#openHits.values()) {
      for (const hit of hits) open.add(hit.voiceId);
    }
    const roots = new Set([...this.#line.keys(), ...this.#chordTakes.keys()]);
    if (roots.size) {
      for (const voiceId of this.#byVoice.keys()) {
        if (roots.has(voiceId)) {
          open.add(voiceId);
          continue;
        }
        for (const base of roots) {
          if (voiceId.startsWith(`${base}~`) || voiceId.startsWith(`${base}@`)) {
            open.add(voiceId);
            break;
          }
        }
      }
    }
    return open;
  }

  /**
   * Live voices a scope owns. 'last' resolves #lastTake through #byVoice
   * (undo removes it, redo restores the same ids); 'layer' is every voice
   * carrying `instrument` — storedInstrument keeps 'sampler' hits out of
   * the pad layer, the same rule clearInstrument uses.
   */
  #scopeVoices(scope, instrument) {
    const out = new Set();
    const open = this.#openVoiceIds();
    if (scope === 'last') {
      if (!this.#lastTake) return out;
      for (const voiceId of this.#lastTake) {
        if (this.#byVoice.has(voiceId) && !open.has(voiceId)) out.add(voiceId);
      }
      return out;
    }
    const target = storedInstrument(instrument);
    for (const [voiceId, entry] of this.#byVoice) {
      if (open.has(voiceId)) continue;
      if (entry.ons.some((event) => storedInstrument(event.instrument) === target)) out.add(voiceId);
    }
    return out;
  }

  /**
   * Rewrite the given events' steps (immutably — undo snapshots keep the
   * old objects) and rebuild every index wholesale in #events order, so a
   * slide's ons sequence survives a wrap intact. Rebases open takes — their
   * stash would otherwise resurrect pre-shift positions at commit — and
   * cuts the moved voices so a mid-play shift leaves no ringing tail.
   */
  #applyStepShifts(shifts) {
    if (!shifts.size) return 0;
    const movedVoices = new Set();
    this.#events = this.#events.map((event) => {
      const delta = shifts.get(event);
      if (!delta) return event;
      movedVoices.add(event.voiceId);
      const step = (((event.step + delta) % this.#loopSteps) + this.#loopSteps) % this.#loopSteps;
      return { ...event, step };
    });
    this.#byKey = new Map(this.#events.map((event) => [`${event.voiceId}:${event.step}:${event.type}`, event]));
    this.#byVoice.clear();
    for (const event of this.#events) this.#indexEvent(event);
    this.#rebuildStepIndex();
    this.#invalidateNotes();
    this.#rebaseTakeStashes();
    for (const voiceId of movedVoices) {
      const id = `loop:${this.#playerId}:${voiceId}`;
      this.#synth.release(id);
      this.#synth.releaseMatching(`${id}~`);
      this.#synth.releaseMatching(`${id}@`);
      this.#sampler?.release(id);
      this.#sampler?.releaseMatching(`${id}~`);
      this.#sampler?.releaseMatching(`${id}@`);
    }
    this.#syncTick();
    return movedVoices.size;
  }

  /**
   * Shift every note a scope owns by `delta` sixteenths (mod loopSteps).
   * 'last' moves the most recent committed take, 'layer' the whole
   * instrument layer. Returns the moved-voice count — 0 means the scope
   * was empty and the caller must not log an undoable edit.
   */
  nudge(delta, { scope = 'last', instrument } = {}) {
    const steps = Math.round(Number(delta) || 0);
    if (!steps) return 0;
    const voices = this.#scopeVoices(scope, instrument);
    if (!voices.size) return 0;
    const shifts = new Map();
    for (const event of this.#events) {
      if (voices.has(event.voiceId)) shifts.set(event, steps);
    }
    return this.#applyStepShifts(shifts);
  }

  /**
   * Soft-quantize the scope's attacks onto eighth notes: every cluster whose
   * attack sits on an odd sixteenth slides one step forward — the note
   * keeps its exact length and wrap shape. Chord members share `group`,
   * slide segments share the take base (`base~n{step}` — the 'n' is part
   * of the id), lone voices stand alone: a groove never tears mid-voice.
   */
  snapEighths({ scope = 'last', instrument } = {}) {
    return this.snapToGrid(2, { scope, instrument });
  }

  /**
   * Soft-quantize the scope's attacks onto an n-step grid (2 = 1/8,
   * 4 = 1/4): every cluster whose attack sits off the grid slides forward
   * to the next grid step — the note keeps its exact length and wrap
   * shape. Forward-only, so clusters landing on the same step keep their
   * order. Chord members share `group`, slide segments share the take base
   * (`base~n{step}` — the 'n' is part of the id), lone voices stand alone:
   * a groove never tears mid-voice. n=1 (1/16) is already the event grid —
   * nothing to snap.
   */
  snapToGrid(snapSteps, { scope = 'last', instrument } = {}) {
    const n = Math.round(Number(snapSteps));
    if (n !== 2 && n !== 4) return 0;
    const voices = this.#scopeVoices(scope, instrument);
    if (!voices.size) return 0;
    const clusters = new Map();
    for (const voiceId of voices) {
      const entry = this.#byVoice.get(voiceId);
      if (!entry?.ons.length) continue;
      const group = entry.ons.find((event) => event.group)?.group;
      const key = group ?? voiceId.replace(/~n\d+$/, '');
      const members = clusters.get(key);
      if (members) members.push(voiceId);
      else clusters.set(key, [voiceId]);
    }
    const shifts = new Map();
    for (const [key, members] of clusters) {
      // Anchor: the base voice's first attack — for a wrap slide the 'on'
      // before the seam, not the earliest segment by step number.
      const base = this.#byVoice.get(key);
      const anchor = base?.ons[0]?.step
        ?? Math.min(...members.flatMap((id) => (this.#byVoice.get(id)?.ons ?? []).map((event) => event.step)));
      if (!Number.isFinite(anchor)) continue;
      const delta = (n - (anchor % n)) % n;
      if (!delta) continue;
      const memberSet = new Set(members);
      for (const event of this.#events) {
        if (memberSet.has(event.voiceId)) shifts.set(event, delta);
      }
    }
    return this.#applyStepShifts(shifts);
  }

  /**
   * Time-shift whole voices on the 16th grid (mod loopSteps) — the rhythm
   * strip's cluster move. `@@` segment ids resolve to their base voice so
   * a slide always moves whole, never mid-voice; voices still open under
   * a finger stay put.
   */
  shiftVoices(voiceIds, delta) {
    const steps = Math.round(Number(delta) || 0);
    if (!steps) return 0;
    const open = this.#openVoiceIds();
    const bases = new Set();
    for (const id of voiceIds || []) {
      const base = segmentVoice(id)?.base ?? String(id);
      if (this.#byVoice.has(base) && !open.has(base)) bases.add(base);
    }
    if (!bases.size) return 0;
    const shifts = new Map();
    for (const event of this.#events) {
      if (bases.has(event.voiceId)) shifts.set(event, steps);
    }
    return this.#applyStepShifts(shifts);
  }

  /**
   * One duration across a cluster's resizable voices. Standalone voices
   * take it directly; a split slide resizes only when the call lands on
   * its FINAL `@@` segment (the note-off tail) — middle segments would
   * squash neighbours; one-shot sampler hits are never resized.
   */
  resizeVoices(voiceIds, duration) {
    const span = Math.max(1, Math.min(this.#loopSteps - 1, Math.round(Number(duration) || 1)));
    const open = this.#openVoiceIds();
    const done = new Set();
    let changed = 0;
    for (const id of voiceIds || []) {
      const seg = segmentVoice(String(id));
      const base = seg?.base ?? String(id);
      if (done.has(base) || open.has(base)) continue;
      done.add(base);
      const entry = this.#byVoice.get(base);
      const ons = entry?.ons ?? [];
      if (!ons.length) continue;
      if (storedInstrument(ons[0].instrument) === SAMPLER_INSTRUMENT && sampleMode(ons[0].sample) !== 'gate') {
        continue;
      }
      if (ons.length > 1) {
        // Split slide: only the final segment may carry a resize.
        const last = ons[ons.length - 1];
        if (seg && seg.step !== last.step) continue;
        if (this.moveNote(`${base}@@${last.step}`, { step: last.step, duration: span })) changed += 1;
      } else {
        if (seg) continue;
        const start = Math.min(...ons.map((event) => event.step));
        if (this.moveNote(base, { step: start, duration: span })) changed += 1;
      }
    }
    return changed;
  }

  /** Drop a batch of notes — raw or `@@` segment ids — in one call. */
  removeVoices(voiceIds) {
    let removed = 0;
    for (const id of voiceIds || []) if (this.removeNote(String(id))) removed += 1;
    return removed;
  }

  clear() {
    this.#disarmLoop();
    this.#events = [];
    this.#byKey.clear();
    this.#byStep.clear();
    this.#byVoice.clear();
    this.#invalidateNotes();
    this.#sampleCounts.clear();
    this.#takes.clear();
    this.#attackStep.clear();
    this.#takeAttack.clear();
    this.#segAttack.clear();
    this.#chordTakes.clear();
    this.#chordGen.clear();
    this.#line.clear();
    this.#openHits.clear();
    this.#dropped = [];
    this.#lastTake = null;
    this.#takeSeq = 0;
    this.#synth.releaseMatching(`loop:${this.#playerId}:`);
    this.#sampler?.releaseMatching(`loop:${this.#playerId}:`);
    this.#rebaseTakeStashes();
  }
}
