# Part 5: Auto-bass composer and loop export (`auto-bass.js`, `export-loop.js`)


**Auto-bass** — a "composer into the loop": one tap detects the loop's
harmony and writes a finished bass line as *ordinary recorder notes*
(visible/editable/deletable like a player's own). No live generation.

- `loopChordSpans(bundles, {steps, root, scale, live, atStep})` — event-driven
  chord segmentation: the sounding pitch-class set is tracked per step
  (every player's loop folded onto the host grid + live touches in the
  current bar); a change anywhere opens a new segment; micro-segments
  (<3 steps) fold into neighbors; `detectChord` scores each segment against
  19 templates with coverage/outside penalties; recorded chord groups and
  live gestures hint the root. Returns `[{from, to, chord}]` tiling the loop.
- `generateBassLine({bars, spans, bassHome, root, scale, rng})` — one
  deterministic roll: a single 16-slot groove mask repeated per bar,
  re-voiced per span's chord; **every span boundary plants a root hit**
  exactly where harmony moves; odd-16th slots are approaches that lead
  ±1–2 semitones into the next hit; register is clamped C1–C4 with
  collapsible-edge handling. Output is {step, degree, duration, x, y} —
  degrees, so strips transpose with the key.
- `detectChord` — weighted template scorer; hysteresis handled by the
  caller's segment merging.

**Export** — offline-renders the whole loop (all recorders + drums) to a
file via Tone.Offline — a second full audio graph spun up for the bounce.

Optimization surface: detection is O(steps × templates) per tap (fine), but
the span/voicing pass allocates maps per step; export spins a complete
duplicate graph.



## `src/audio/auto-bass.js` — 409 lines

```js
/**
 * Algorithmic bass composer — HOST only.
 * One tap = one roll: the detector reads the harmony of the whole loop —
 * every recorder's notes across every pitched instrument, plus whatever
 * fingers are holding right now — then the generator writes a complete
 * bass line into the host's loop as ordinary notes. They look, play,
 * export and delete exactly like a musician's own strips.
 *
 * Harmony is tracked per bar: a recorded chord group names its root
 * through its lowest degree, a held chord gesture names it through
 * harmonicRoot, and everything else is template-matched. Rhythm is a
 * single groove repeated over the loop — only the voicing follows each
 * bar's chord, so the line grooves instead of wandering.
 */
import {
  SAMPLER_INSTRUMENT,
  chordLabel,
  midiInScale,
  noteNameToMidi,
  normalizeInstrument,
  scaleDegreeToMidi,
  storedInstrument,
} from './synth.js';

const BAR = 16;

function mod12(value) {
  return ((value % 12) + 12) % 12;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * Chord shapes the detector tries under each candidate root, simplest
 * first. Matching uses the interval list of CHORD_SYMBOLS so the reported
 * name is exactly what the pad's chord captions would say.
 */
const TEMPLATES = [
  [0],
  [0, 7],
  [0, 4, 7],
  [0, 3, 7],
  [0, 2, 7],
  [0, 5, 7],
  [0, 3, 6],
  [0, 4, 8],
  [0, 4, 7, 10],
  [0, 3, 7, 10],
  [0, 4, 7, 11],
  [0, 3, 6, 10],
  [0, 4, 7, 9],
  [0, 3, 7, 9],
  [0, 2, 4, 7],
  [0, 2, 3, 7],
  [0, 2, 4, 7, 10],
  [0, 2, 3, 7, 10],
  [0, 2, 4, 7, 11],
];

/** Cost of a template interval nobody sounds — a missing root hurts most. */
function missingCost(interval, index) {
  if (index === 0) return 2.5;
  if (interval === 3 || interval === 4 || interval === 2 || interval === 5) return 0.9;
  if (interval === 7 || interval === 6) return 0.5;
  return 0.3;
}

/**
 * Best single-chord explanation of the sounding pitch classes.
 * `pcs` maps each sounding pitch class to its weight; `hints` maps pitch
 * classes a chord gesture or a recorded chord group names as its root — a
 * real chord root outweighs guessing from the set alone. `prevRoot` is
 * the hysteresis bonus that keeps the chord from flickering.
 */
export function detectChord(pcs, hints = new Map(), prevRoot = null) {
  if (!pcs?.size) return null;
  let best = null;
  const roots = new Set([...pcs.keys(), ...hints.keys()]);
  for (const root of roots) {
    let top = null;
    for (const intervals of TEMPLATES) {
      const tonePcs = new Set(intervals.map((i) => mod12(root + i)));
      let inside = 0;
      let missing = 0;
      intervals.forEach((interval, index) => {
        if ((pcs.get(mod12(root + interval)) ?? 0) > 0) inside += index === 0 ? 2 : 1;
        else missing += missingCost(interval, index);
      });
      let outside = 0;
      for (const [pc, weight] of pcs) {
        if (!tonePcs.has(pc)) outside += Math.min(2, weight) * 0.7;
      }
      // Simpler readings win ties: a 9th heard as a triad + neighbors stays plain.
      const score = inside - outside - missing + (intervals.length <= 3 ? 0.15 : 0);
      if (!top || score > top.score) top = { score, tonePcs };
    }
    const score = top.score + (hints.get(root) ?? 0) * 1.5 + (root === prevRoot ? 0.8 : 0);
    if (!best || score > best.score) best = { score, rootPc: root, tones: top.tonePcs, pcs };
  }
  if (!best) return null;
  const midis = [...best.tones].map((pc) => 60 + pc);
  return { ...best, name: chordLabel(60 + best.rootPc, midis) };
}

/** Steps a loop note sounds through, wrapped inside its recorder's own length. */
function coveredSteps(note, steps) {
  const start = clamp(Math.round(note.step) || 0, 0, steps - 1);
  let end = Number(note.endStep);
  if (!Number.isFinite(end)) end = start + 1;
  // An 'up' earlier than the 'on' wraps the loop end — and a same-step up
  // means the strip rings the whole cycle.
  if (end <= start) end += steps;
  const covered = [];
  for (let s = start; s < Math.min(end, start + steps); s += 1) covered.push(s % steps);
  return covered;
}

/** Session tonic when nothing is sounding: the scale's own root triad. */
function tonicChord(root, scale) {
  const rootPc = Math.max(0, NOTE_INDEX[root] ?? 0);
  const steps = SCALE_STEPS[scale] ?? SCALE_STEPS.major;
  const tones = new Set([0, 2, 4].map((i) => mod12(rootPc + (steps[i] ?? 0))));
  return { rootPc, tones, name: chordLabel(60 + rootPc, [...tones].map((pc) => 60 + pc)), pcs: new Map() };
}

const SCALE_STEPS = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], pentatonic: [0, 2, 4, 7, 9] };
const NOTE_INDEX = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };

/** Pitch class a stored loop note carries — a raw midi wins over a degree. */
function notePc(note, root, scale) {
  if (Number.isFinite(note.midi)) return mod12(note.midi);
  if (!Number.isFinite(note.degree)) return null;
  const rootMidi = noteNameToMidi(root, 3);
  return mod12(scaleDegreeToMidi(rootMidi, scale, note.degree));
}

/**
 * The loop's harmony as chord SPANS, not one chord per bar: the sounding
 * pitch-class set is tracked step by step, a change anywhere in it opens
 * a new segment, and each segment gets its own chord — so a bar that
 * holds C for a beat then moves to F produces two spans and the bass can
 * mark the change exactly where it happens.
 * `bundles` are { notes, steps } from every recorder — each folds onto the
 * host grid by its own loop length. `live` rows count into the whole bar
 * the transport sits in — a held chord is the harmony right now. Bass and
 * sampler rows never feed the detector: the bass is the answer, not the
 * question. Returns [{from, to, chord}] covering [0, steps), never empty.
 */
export function loopChordSpans(bundles, { steps = 32, root = 'C', scale = 'major', live = [], atStep = 0 } = {}) {
  const gain = (map, key, w) => map.set(key, (map.get(key) ?? 0) + w);
  const stepPcs = Array.from({ length: steps }, () => new Set());
  const stepHints = Array.from({ length: steps }, () => new Map());

  for (const bundle of bundles || []) {
    const bundleSteps = Math.max(BAR, Math.round(bundle.steps || steps));
    if (bundleSteps % BAR) continue;
    const folds = Math.max(1, Math.round(steps / bundleSteps));
    const groupBest = new Map();
    for (const note of bundle.notes || []) {
      const inst = storedInstrument(note.instrument);
      if (inst === 'bass' || inst === SAMPLER_INSTRUMENT) continue;
      const pc = notePc(note, root, scale);
      if (pc == null) continue;
      const covered = coveredSteps(note, bundleSteps);
      const hosts = [];
      for (const s of covered) {
        for (let f = 0; f < folds; f += 1) {
          const hs = s + f * bundleSteps;
          if (hs < steps) hosts.push(hs);
        }
      }
      for (const hs of hosts) stepPcs[hs].add(pc);
      if (note.group) {
        const degree = Number.isFinite(note.degree) ? note.degree : 999;
        const known = groupBest.get(note.group);
        if (!known || degree < known.degree) groupBest.set(note.group, { degree, pc, hosts });
      }
    }
    for (const g of groupBest.values()) {
      for (const hs of g.hosts) gain(stepHints[hs], g.pc, 0.25);
    }
  }

  const liveBar = Math.floor((((atStep % steps) + steps) % steps) / BAR) * BAR;
  const liveGroups = new Map();
  for (const row of live || []) {
    if (row?.instrument === 'bass') continue;
    for (const midi of row.midis || []) {
      for (let s = liveBar; s < Math.min(steps, liveBar + BAR); s += 1) stepPcs[s].add(mod12(midi));
    }
    if ((row.midis?.length ?? 0) > 1 && Number.isFinite(row.rootMidi)) {
      for (let s = liveBar; s < Math.min(steps, liveBar + BAR); s += 1) gain(stepHints[s], mod12(row.rootMidi), 1);
    }
    if (row?.group) {
      const degree = Number.isFinite(row.degree) ? row.degree : 999;
      const known = liveGroups.get(row.group);
      if (!known || degree < known.degree) liveGroups.set(row.group, { degree, midi: row.midis?.[0] });
    }
  }
  for (const g of liveGroups.values()) {
    if (!Number.isFinite(g.midi)) continue;
    for (let s = liveBar; s < Math.min(steps, liveBar + BAR); s += 1) gain(stepHints[s], mod12(g.midi), 1);
  }

  const sameSet = (a, b) => a.size === b.size && [...a].every((pc) => b.has(pc));

  // Raw segmentation: wherever the sounding pc set changes, a new region
  // opens. Micro-regions (<3 steps) are passing motion — they fold into
  // the longer neighbor instead of getting their own chord.
  const regions = [];
  for (let s = 1; s < steps; s += 1) {
    if (!sameSet(stepPcs[s], stepPcs[s - 1])) regions.push({ from: s });
  }
  if (!regions.length) regions.push({ from: 0 });
  else regions.unshift({ from: 0 });
  for (let i = 0; i < regions.length; i += 1) regions[i].to = regions[i + 1]?.from ?? steps;
  const merged = [];
  for (const region of regions) {
    if (region.to - region.from < 3 && merged.length) merged[merged.length - 1].to = region.to;
    else merged.push({ from: region.from, to: region.to });
  }
  while (merged.length > 1 && merged[0].to - merged[0].from < 3) {
    merged[1].from = merged[0].from;
    merged.shift();
  }

  // Detect each region: a pc's weight is how many of the region's steps it
  // actually sounds; silence inherits the previous region's chord.
  const spans = [];
  let carry = null;
  for (const region of merged) {
    const pcs = new Map();
    const hints = new Map();
    for (let s = region.from; s < region.to; s += 1) {
      for (const pc of stepPcs[s]) gain(pcs, pc, 1);
      for (const [pc, w] of stepHints[s]) gain(hints, pc, w);
    }
    const chord = detectChord(pcs, hints, carry?.rootPc ?? null) ?? carry ?? tonicChord(root, scale);
    carry = chord;
    if (spans.length && spans[spans.length - 1].chord.rootPc === chord.rootPc) spans[spans.length - 1].to = region.to;
    else spans.push({ from: region.from, to: region.to, chord });
  }
  if (!spans.length) spans.push({ from: 0, to: steps, chord: tonicChord(root, scale) });
  return spans;
}

/** The chord sounding at `step`, from a loopChordSpans list. */
export function chordAtStep(spans, step) {
  for (const span of spans || []) {
    if (step >= span.from && step < span.to) return span.chord;
  }
  return spans?.[0]?.chord ?? null;
}

/** Scale degree that lands exactly on `midi` — every generated note is diatonic, so this always hits. */
export function degreeForMidi(midi, root = 'C', octave = 1, scale = 'major') {
  const rootMidi = noteNameToMidi(root, Math.min(6, Math.max(1, Math.round(octave) || 1)));
  let best = 0;
  let bestDist = Infinity;
  for (let degree = -24; degree <= 48; degree += 1) {
    const dist = Math.abs(scaleDegreeToMidi(rootMidi, scale, degree) - midi);
    if (dist < bestDist) {
      best = degree;
      bestDist = dist;
    }
    if (dist === 0) break;
  }
  return best;
}

/**
 * The whole line in one roll. `chords` is one entry per bar (from
 * loopChordSpans); `bassHome()` gives the register root midi (C1 by
 * default). Returns flat { step, midi, duration, x, y, degree } events —
 * degree is stored, never midi, so the strips transpose with the session
 * key exactly like recorded ones.
 */
export function generateBassLine({ bars = 2, spans = [], bassHome = () => 24, root = 'C', scale = 'major', rng = Math.random } = {}) {
  const steps = Math.max(BAR, bars * BAR);
  /** Slots voice against the span their step falls in; no detection means the session tonic. */
  const chordAt = (at) => chordAtStep(spans, at % steps) ?? tonicChord(root, scale);
  const pick = (pairs) => {
    let roll = rng();
    for (const [value, weight] of pairs) {
      roll -= weight;
      if (roll <= 0) return value;
    }
    return pairs[pairs.length - 1][0];
  };

  /** One 16-slot groove for the whole loop — repetition is the safe part. */
  const groove = new Array(BAR).fill(null);
  groove[0] = 'root';
  for (const s of [4, 8, 12]) {
    if (rng() < 0.8) groove[s] = pick([['root', 0.45], ['fifth', 0.3], ['chord', 0.25]]);
  }
  for (const s of [2, 6, 10, 14]) {
    if (rng() < 0.3) groove[s] = pick([['chord', 0.45], ['fifth', 0.2], ['octave', 0.15], ['approach', 0.2]]);
  }
  if (!groove.slice(1).some(Boolean)) groove[8] = 'root';
  for (let s = 1; s < BAR; s += 1) {
    if (s % 2 === 1 && !groove[s] && groove[(s + 1) % BAR] && rng() < 0.12) groove[s] = 'approach';
  }

  /** Flat slot map: the same groove under every bar's own chord. */
  const slots = new Array(steps).fill(null);
  for (let bar = 0; bar < bars; bar += 1) {
    for (let s = 0; s < BAR; s += 1) slots[bar * BAR + s] = groove[s];
  }
  // Chord changes drive the rhythm: every span boundary that lands past
  // the first step gets a root hit exactly where the harmony moves — the
  // bass marks the turn, and approaches before it already lead there.
  for (const span of spans || []) {
    if (span.from > 0 && span.from < steps) slots[span.from] = 'root';
  }

  let lastMidi = null;
  const home = () => clamp(Math.round(bassHome() || 24), 24, 48);
  // Never sink under the bass octave: C1 is the floor, two steps below the
  // root is the deepest an approach note may reach.
  const low = Math.max(24, home() - 2);
  const high = Math.min(home() + 15, 60);
  const voiced = (pc) => {
    const h = home();
    const anchor = lastMidi ?? h;
    let best = null;
    for (let m = low; m <= high; m += 1) {
      if (mod12(m) !== pc) continue;
      const dist = Math.abs(m - anchor);
      if (!best || dist < best.dist) best = { midi: m, dist };
    }
    return best?.midi ?? h;
  };
  const pcForRole = (role, chord) => {
    switch (role) {
      case 'root':
        return chord.rootPc;
      case 'fifth': {
        const fifth = mod12(chord.rootPc + 7);
        return midiInScale(60 + fifth, root, scale) || chord.tones.has(fifth) ? fifth : chord.rootPc;
      }
      case 'octave':
        return lastMidi != null ? mod12(lastMidi) : chord.rootPc;
      default: {
        const bag = [];
        for (const pc of chord.tones) bag.push(...Array(pc === chord.rootPc ? 2 : 1).fill(pc));
        return bag[Math.floor(rng() * bag.length)] ?? chord.rootPc;
      }
    }
  };
  const approachMidi = (at) => {
    let dist = 1;
    while (dist <= steps && !slots[(at + dist) % steps]) dist += 1;
    const nextAt = (at + dist) % steps;
    const target = voiced(pcForRole(slots[nextAt] ?? 'root', chordAt(nextAt)));
    // Approach from the side the line is coming from — never chromatic. If
    // the register edge eats the step (target already at the floor), come
    // at the note from the other side; both sides eaten means no approach.
    let dir = lastMidi != null && lastMidi > target ? 1 : -1;
    for (let side = 0; side < 2; side += 1) {
      let midi = target + dir;
      for (let i = 0; i < 6 && !midiInScale(midi, root, scale); i += 1) midi += dir;
      midi = clamp(midi, low, high);
      if (midi !== target) return midi;
      dir = -dir;
    }
    return null;
  };

  const events = [];
  for (let at = 0; at < steps; at += 1) {
    const role = slots[at];
    if (!role) continue;
    const chord = chordAt(at);
    let midi;
    if (role === 'approach') {
      midi = approachMidi(at);
      if (midi == null) continue;
    }
    else if (role === 'octave' && lastMidi != null) {
      const shifted = lastMidi + (lastMidi <= home() + 2 ? 12 : -12);
      midi = shifted >= low && shifted <= high ? shifted : voiced(pcForRole(role, chord));
    } else {
      midi = voiced(pcForRole(role, chord));
    }
    let dist = 1;
    while (dist <= steps && !slots[(at + dist) % steps]) dist += 1;
    const cap = at % 2 === 1 ? 1 : at % 4 === 0 ? 6 : 3;
    const duration = Math.max(1, Math.min(dist, cap));
    events.push({
      step: at,
      midi,
      duration,
      y: at % 4 === 0 ? 0.9 : 0.55,
    });
    lastMidi = midi;
  }
  // Degrees resolve against the player's real bass octave — the raw one,
  // not the register clamp — so a moved octave slider can't shift the line.
  const bassOctave = Math.min(6, Math.max(1, Math.round((bassHome() || 24) / 12) - 1));
  for (const event of events) {
    event.degree = degreeForMidi(event.midi, root, bassOctave, scale);
    event.x = clamp((Math.max(0, event.degree) + 0.5) / 12, 0.04, 0.96);
    delete event.midi;
  }
  return events;
}
```


## `src/audio/export-loop.js` — 386 lines

```js
/**
 * Loop export. MIDI is the layout. WAV is an offline mix of the same
 * instrument, drum, and master chain, including the limiter. Not a recording
 * of the live speakers. Sampler pads render only when `spec.includeSamples`
 * is set — the meme sounds are not cleared for commercial use, so the
 * default WAV is built without them (no PadSampler is even created).
 */

import { DrumMachine, TRACKS } from './drums.js';
import { createDrumBus, createInstrumentBus, createMasterFx, clampFx } from './effects.js';
import { PerformanceRecorder, SAMPLER_INSTRUMENT, TouchSynth, normalizeInstrument, resolveGesture } from './synth.js';
import { PadSampler } from './sampler.js';

export const REPEAT_GUARD = 128;
const PPQ = 480;
const DRUM_NOTES = {
  kick: 36,
  snare: 38,
  hat: 42,
  clap: 39,
  openhat: 46,
  tom: 45,
  cowbell: 56,
  rimshot: 37,
};
const INSTRUMENT_CHANNEL = {
  pad: 0,
  bass: 1,
  organ: 2,
  kalimba: 3,
  synth: 4,
};

export function loopSeconds(bpm, steps) {
  const tempo = Math.min(200, Math.max(40, Number(bpm) || 96));
  const length = Math.max(1, Math.round(Number(steps) || 1));
  return (length / 4) * (60 / tempo);
}

export function readRepeats(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > REPEAT_GUARD) return null;
  return number;
}

function encodeVarLen(value) {
  let rest = Math.max(0, value);
  const bytes = [rest & 0x7f];
  rest >>= 7;
  while (rest > 0) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>= 7;
  }
  return bytes.reverse();
}

function pushBytes(target, bytes) {
  for (const byte of bytes) target.push(byte & 0xff);
}

function chunk(type, body) {
  const out = [...type.split('').map((char) => char.charCodeAt(0))];
  const size = body.length;
  out.push((size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff);
  out.push(...body);
  return out;
}

function noteMidis(note, { root, scale, octaves }) {
  const exact = Number(note.midi);
  if (Number.isFinite(exact)) return [Math.round(exact)];
  const instrument = normalizeInstrument(note.instrument);
  const gesture = resolveGesture({
    x: note.x,
    y: note.y,
    mode: note.mode,
    instrument,
    degree: note.degree,
    root,
    scale,
    octave: octaves?.[instrument],
  });
  return (gesture.soundingMidis || []).filter((midi) => Number.isFinite(midi)).map((midi) => Math.round(midi));
}

function stepSpan(start, end, steps) {
  let duration = end - start;
  if (!(duration > 0)) duration = steps - start;
  return Math.max(1, Math.min(steps, duration));
}

/**
 * One SMF of the loop, repeated `repeats` times.
 * Notes of every instrument, plus drum steps on channel 10.
 */
export function buildLoopMidi({
  bpm = 96,
  steps = 32,
  repeats = 1,
  notes = [],
  drums = {},
  root = 'C',
  scale = 'major',
  octaves = {},
} = {}) {
  const times = readRepeats(repeats) ?? 1;
  const length = Math.max(1, Math.round(steps));
  const ticksPerStep = PPQ / 4;
  const loopTicks = length * ticksPerStep;
  const tempo = Math.min(200, Math.max(40, Number(bpm) || 96));
  const events = [];
  const add = (tick, bytes) => events.push({ tick: Math.max(0, tick), bytes });

  for (let copy = 0; copy < times; copy += 1) {
    const origin = copy * loopTicks;
    for (const note of notes) {
      // Sample hits carry no pitch — they stay out of the MIDI layout.
      if (note.instrument === SAMPLER_INSTRUMENT) continue;
      const start = Math.max(0, Math.min(length - 1, Math.round(Number(note.step) || 0)));
      const end = Number.isFinite(Number(note.endStep)) ? Math.round(Number(note.endStep)) : start + 1;
      const span = stepSpan(start, end, length);
      const channel = INSTRUMENT_CHANNEL[normalizeInstrument(note.instrument)] ?? 0;
      for (const midi of noteMidis(note, { root, scale, octaves })) {
        const pitch = Math.max(0, Math.min(127, midi));
        add(origin + start * ticksPerStep, [0x90 | channel, pitch, 96]);
        add(origin + (start + span) * ticksPerStep, [0x80 | channel, pitch, 0]);
      }
    }
    for (const track of TRACKS) {
      const row = drums[track.id] || [];
      const pitch = DRUM_NOTES[track.id];
      if (pitch == null) continue;
      for (let step = 0; step < length; step += 1) {
        const slot = row[step];
        if (!slot?.on) continue;
        const hits = slot.division === 3 ? 3 : 1;
        for (let hit = 0; hit < hits; hit += 1) {
          const tick = origin + step * ticksPerStep + Math.floor((hit * ticksPerStep) / hits);
          add(tick, [0x99, pitch, 110]);
          add(tick + Math.max(1, Math.floor(ticksPerStep / (hits * 2))), [0x89, pitch, 0]);
        }
      }
    }
  }

  events.sort((a, b) => a.tick - b.tick);
  const track = [];
  const micros = Math.round(60000000 / tempo);
  pushBytes(track, [0x00, 0xff, 0x51, 0x03, (micros >>> 16) & 0xff, (micros >>> 8) & 0xff, micros & 0xff]);
  let cursor = 0;
  for (const event of events) {
    pushBytes(track, encodeVarLen(event.tick - cursor));
    pushBytes(track, event.bytes);
    cursor = event.tick;
  }
  pushBytes(track, encodeVarLen(Math.max(0, times * loopTicks - cursor)));
  pushBytes(track, [0xff, 0x2f, 0x00]);
  const header = chunk('MThd', [0x00, 0x00, 0x00, 0x01, (PPQ >>> 8) & 0xff, PPQ & 0xff]);
  return new Uint8Array([...header, ...chunk('MTrk', track)]);
}

export function wavBytes(audioBuffer) {
  const raw = typeof audioBuffer.get === 'function' ? audioBuffer.get() : audioBuffer;
  const channels = raw.numberOfChannels;
  const rate = raw.sampleRate;
  const frames = raw.length;
  const bytesPerSample = 2;
  const block = channels * bytesPerSample;
  const dataSize = frames * block;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const write = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * block, true);
  view.setUint16(32, block, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataSize, true);
  const data = [];
  for (let channel = 0; channel < channels; channel += 1) data.push(raw.getChannelData(channel));
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const sample = Math.max(-1, Math.min(1, data[channel][frame] || 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return buffer;
}

/**
 * Offline render of `repeats` loops as a ToneAudioBuffer. Same bus order
 * as the live host: instruments and drums into the master gain,
 * compressor, stutter/cutoff/8-bit/wah, limiter.
 */
export async function renderLoopAudio(tone, spec) {
  const times = readRepeats(spec.repeats);
  if (!times) throw new Error('Repeats must be a whole number from 1 to 128.');
  const seconds = loopSeconds(spec.bpm, spec.steps) * times;
  const rendered = await tone.Offline(async () => {
    const context = tone.getContext();
    if (Number(context.lookAhead) > 0) context.lookAhead = 0;
    tone.getTransport().bpm.value = Math.min(200, Math.max(40, Number(spec.bpm) || 96));
    const limiter = new tone.Limiter(-2).toDestination();
    const compressor = new tone.Compressor({
      threshold: -16,
      ratio: 2.2,
      attack: 0.012,
      release: 0.22,
      knee: 8,
    });
    const masterFx = createMasterFx(tone, spec.bpm);
    masterFx.setDivision(spec.masterFx?.division || '16n');
    masterFx.setCutoff(spec.masterFx?.cutoff || 0);
    masterFx.setCrush(spec.masterFx?.grit || 0);
    masterFx.setWah(spec.masterFx?.wah || 0);
    compressor.connect(masterFx.input);
    masterFx.output.connect(limiter);
    const master = new tone.Gain(clampFx(spec.masterFx?.volume ?? 0.78)).connect(compressor);
    const engine = { tone };
    const bus = createInstrumentBus(tone);
    const drumsFx = createDrumBus(tone);
    const sampler = spec.includeSamples ? new PadSampler(engine, { params: spec.sampleParams }) : null;
    await Promise.all([bus.ready, drumsFx.ready, sampler?.ready]);
    const synth = new TouchSynth(engine, bus, { root: spec.root, scale: spec.scale });
    for (const [id, octave] of Object.entries(spec.octaves || {})) synth.setInstrumentOctave(id, octave);
    const drums = new DrumMachine(engine);
    drums.setLength(spec.steps);
    drums.setPitch(spec.drumPitch || 0);
    drums.output.connect(drumsFx.input);
    drumsFx.output.connect(master);
    bus.mix.connect(master);
    sampler?.output.connect(master);
    for (const [instrument, levels] of Object.entries(spec.effects || {})) {
      if (instrument === 'drums') {
        for (const [id, level] of Object.entries(levels)) drumsFx.setEffect(id, level);
      } else {
        for (const [id, level] of Object.entries(levels)) bus.setEffect(instrument, id, level);
      }
    }
    for (const [instrument, level] of Object.entries(spec.levels || {})) bus.setLevel(instrument, level);
    const voices = ['pad', 'bass', 'organ', 'kalimba', 'synth', 'drums'];
    const anySolo = voices.some((id) => spec.solo?.[id]);
    for (const id of voices) {
      const heard = !spec.mute?.[id] && (!anySolo || spec.solo?.[id]);
      if (id === 'drums') drumsFx.setAudible(heard);
      else bus.setAudible(id, heard);
    }
    for (const track of TRACKS) {
      const row = spec.drums?.[track.id] || [];
      for (let step = 0; step < spec.steps; step += 1) {
        const slot = row[step];
        drums.setStep(track.id, step, Boolean(slot?.on), slot?.division === 3 ? 3 : 1);
      }
    }
    const players = new Map();
    for (const bundle of spec.players || []) {
      const recorder = new PerformanceRecorder(engine, synth, {
        playerId: bundle.playerId,
        loopSteps: spec.steps,
        sampler,
      });
      recorder.restoreEvents(bundle.events || []);
      players.set(bundle.playerId, recorder);
    }
    tone.getTransport().bpm.value = spec.bpm;
    drums.start();
    tone.getTransport().start(0);
    return { drums, synth, bus, drumsFx, masterFx, limiter, compressor, master, players };
  }, seconds, 2, 44100);
  return rendered;
}

export async function renderLoopWav(tone, spec) {
  return wavBytes(await renderLoopAudio(tone, spec));
}

function toInt16(data) {
  const out = new Int16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, data[i] || 0));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

/**
 * MP3 encode of the rendered buffer through lamejs. The library is not in
 * the bundle — the caller lazy-loads the CDN script first, so this expects
 * `globalThis.lamejs` to be ready and says so when it is not.
 */
export function mp3Bytes(audioBuffer, kbps = 192) {
  const lame = globalThis.lamejs;
  if (!lame?.Mp3Encoder) throw new Error('MP3 encoder is not loaded yet.');
  const raw = typeof audioBuffer.get === 'function' ? audioBuffer.get() : audioBuffer;
  const channels = Math.min(2, Math.max(1, raw.numberOfChannels));
  const encoder = new lame.Mp3Encoder(channels, raw.sampleRate, kbps);
  const left = toInt16(raw.getChannelData(0));
  const right = channels > 1 ? toInt16(raw.getChannelData(1)) : null;
  const parts = [];
  let size = 0;
  const push = (data) => {
    if (!data?.length) return;
    const bytes = new Uint8Array(data);
    parts.push(bytes);
    size += bytes.length;
  };
  const CHUNK = 1152 * 64;
  for (let i = 0; i < left.length; i += CHUNK) {
    const slice = left.subarray(i, i + CHUNK);
    push(right ? encoder.encodeBuffer(slice, right.subarray(i, i + CHUNK)) : encoder.encodeBuffer(slice));
  }
  push(encoder.flush());
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Save on desktop, share sheet on phones. The <a download> click is a
 * no-op on most mobile browsers, so when the platform can send files
 * (navigator.share level 2 — secure contexts only) the file goes out
 * through the system sheet instead: "Save to Files" on iOS, the share
 * targets on Android. HTTP LAN sessions and desktop browsers fall back
 * to the anchor download.
 */
export async function exportFile(bytes, filename, mime) {
  const file = typeof File === 'function' ? new File([bytes], filename, { type: mime }) : null;
  // Share only on phones/tablets — desktop Chrome also answers canShare,
  // and a share pane there would replace the instant download users have.
  const mobile =
    /android|iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (mobile) {
    if (file && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      } catch (error) {
        if (error?.name === 'AbortError') return 'aborted';
        // Most likely the render outlived the tap's user activation — the
        // caller keeps the bytes and arms a "tap to save" retry instead of
        // silently clicking the anchor, which is dead on mobile anyway.
        return 'retry';
      }
    }
    // No file sharing (plain http on a LAN): open the blob so the file can
    // be saved from the preview — better than the ignored anchor click.
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const tab = window.open(url, '_blank');
    if (tab) {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return 'opened';
    }
    URL.revokeObjectURL(url);
  }
  saveBlob(bytes, filename, mime);
  return 'downloaded';
}

export function saveBlob(bytes, filename, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return blob;
}
```
