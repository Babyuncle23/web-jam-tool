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
