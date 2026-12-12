# research-v2 · 01 — DoggoJam context, harmony & the auto-bass generator

> Self-contained digest for the next round of work. The package is
> `research-v2/01..04-*.md` + four screenshots `05..08-*.png` + a rendered
> demo `09-bass-demo.wav`. Embedded code is verbatim from the repo at the
> line numbers shown; where narrative and code disagree, code wins.

## Orientation — what DoggoJam is

DoggoJam is a real-time collaborative jam: phones are XY **controllers**,
one **host** browser tab renders all audio (Tone.js 15.0.4, loaded lazily from
CDN) and is the single source of truth for loops, harmony, levels and
transport. A Socket.io relay carries touches and control edits only — no
audio state lives server-side.

- **Rig modes.** Full = device-rate AudioContext @ 256-frame quanta
  (`renderSizeHint`); Lite = hard 24 kHz context with no convolvers /
  choruses / drives and a leaner voice rig; "soft" lite = `setLite()` parks
  wet FX at runtime on the full rig (bass cutoff stays live); the engine also
  auto-adapts (widened lookAhead → soft lite) under render pressure.
- **Shared loop.** One length 16/32/64 sixteenth steps (1/2/4 bars) is shared
  by every player's note recorder *and* the drum grid
  (`normalizeLoopSteps`). Loop contents are broadcast so the Notes editor
  is identical on host and guests.
- **Auto-bass** is host-only: `rollAutoBass()` lazy-imports
  `src/audio/auto-bass.js`, generates a four-chord line in the shared loop
  space, and writes it into the host's own `PerformanceRecorder` via
  `addNote()` — so generated strips play, look, export and delete exactly
  like hand-recorded ones. Re-rolling deletes the previous ids
  (`state.autoBassIds`).

## `src/audio/auto-bass.js` — full file (comment-stripped for size)

```js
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

function missingCost(interval, index) {
  if (index === 0) return 2.5;
  if (interval === 3 || interval === 4 || interval === 2 || interval === 5) return 0.9;
  if (interval === 7 || interval === 6) return 0.5;
  return 0.3;
}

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

function coveredSteps(note, steps) {
  const start = clamp(Math.round(note.step) || 0, 0, steps - 1);
  let end = Number(note.endStep);
  if (!Number.isFinite(end)) end = start + 1;
  if (end <= start) end += steps;
  const covered = [];
  for (let s = start; s < Math.min(end, start + steps); s += 1) covered.push(s % steps);
  return covered;
}

function tonicChord(root, scale) {
  const rootPc = Math.max(0, NOTE_INDEX[root] ?? 0);
  const steps = SCALE_STEPS[scale] ?? SCALE_STEPS.major;
  const tones = new Set([0, 2, 4].map((i) => mod12(rootPc + (steps[i] ?? 0))));
  return { rootPc, tones, name: chordLabel(60 + rootPc, [...tones].map((pc) => 60 + pc)), pcs: new Map() };
}

const SCALE_STEPS = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], pentatonic: [0, 2, 4, 7, 9] };
const NOTE_INDEX = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };

function notePc(note, root, scale) {
  if (Number.isFinite(note.midi)) return mod12(note.midi);
  if (!Number.isFinite(note.degree)) return null;
  const rootMidi = noteNameToMidi(root, 3);
  return mod12(scaleDegreeToMidi(rootMidi, scale, note.degree));
}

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

export function chordAtStep(spans, step) {
  for (const span of spans || []) {
    if (step >= span.from && step < span.to) return span.chord;
  }
  return spans?.[0]?.chord ?? null;
}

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

export function generateBassLine({ bars = 2, spans = [], bassHome = () => 24, root = 'C', scale = 'major', rng = Math.random } = {}) {
  const steps = Math.max(BAR, bars * BAR);
  const chordAt = (at) => chordAtStep(spans, at % steps) ?? tonicChord(root, scale);
  const pick = (pairs) => {
    let roll = rng();
    for (const [value, weight] of pairs) {
      roll -= weight;
      if (roll <= 0) return value;
    }
    return pairs[pairs.length - 1][0];
  };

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

  const slots = new Array(steps).fill(null);
  for (let bar = 0; bar < bars; bar += 1) {
    for (let s = 0; s < BAR; s += 1) slots[bar * BAR + s] = groove[s];
  }
  for (const span of spans || []) {
    if (span.from > 0 && span.from < steps) slots[span.from] = 'root';
  }

  let lastMidi = null;
  const home = () => clamp(Math.round(bassHome() || 24), 24, 48);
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
  const bassOctave = Math.min(6, Math.max(1, Math.round((bassHome() || 24) / 12) - 1));
  for (const event of events) {
    event.degree = degreeForMidi(event.midi, root, bassOctave, scale);
    event.x = clamp((Math.max(0, event.degree) + 0.5) / 12, 0.04, 0.96);
    delete event.midi;
  }
  return events;
}

```

## Host wiring — `src/views/host.js`

State the roller reads (loop lengths, drum step count, scale, octaves,
the re-roll id list):

```js
  const state = {
    grid: Object.fromEntries(
      TRACKS.map(({ id }) => [id, Array.from({ length: STEPS }, () => ({ on: false, division: 1 }))]),
    ),
    mode: 'chords',
    root: 'C',
    scale: 'major',
    instrument: 'pad',
    fxFor: 'pad',
    bpm: 120,
    peers: new Map(),
    effects: defaultFxState(),
    levels: defaultLevels(),
    octaves: defaultOctaves(),
    mute: { pad: false, bass: false, organ: false, kalimba: false, synth: false, drums: false },
    solo: { pad: false, bass: false, organ: false, kalimba: false, synth: false, drums: false },
    masterFx: { division: '16n', cutoff: 0, hipass: 0, grit: 0, wah: 0, hold: false, volume: DEFAULT_MASTER_GAIN },
    padMode: 'notes',
    autoBassIds: new Set(),
    rollView: null,
    samplerEdit: '',
    sampleParams: defaultSampleParams(),
    activeTouches: new Set(),
    audioReady: false,
    audioError: null,
    booting: false,
    lastRemote: null,
    drumSteps: STEPS,
    noteSteps: LOOP_STEPS,
    drumPreset: 'break',
    drumWrite: 'single',
    drumRepeat: DRUM_PRESETS.break.repeat ?? 1,
    drumPitch: 0,
  };
```

`rollAutoBass()` + the Auto button listener (host.js:1841-1915):

```js
  let autoBassModule = null;
  let autoBassLoading = false;
  async function rollAutoBass() {
    if (!audio) return;
    const recorder = recorderFor('host');
    if (!recorder) return;
    if (!autoBassModule) {
      if (autoBassLoading) return;
      autoBassLoading = true;
      try {
        autoBassModule = await loadAutoBass();
      } finally {
        autoBassLoading = false;
      }
    }
    const { generateBassLine, loopChordSpans } = autoBassModule;
    const steps = recorder.loopSteps;
    const bundles = [...audio.loops.values()].map((r) => ({ notes: r.notes(), steps: r.loopSteps }));
    const at = transportAbsoluteStep();
    const spans = loopChordSpans(bundles, {
      steps,
      root: state.root,
      scale: state.scale,
      live: audio.synth.soundingNotes(),
      atStep: at >= 0 ? at : 0,
    });
    const line = generateBassLine({
      bars: Math.max(1, Math.round(steps / 16)),
      spans,
      bassHome: () => instrumentHomeMidi(state.root, state.octaves.bass),
      root: state.root,
      scale: state.scale,
    });
    rememberEdit('host', ['host']);
    const live = new Set(recorder.notes().map((note) => String(note.voiceId).split('@@')[0]));
    for (const id of state.autoBassIds) if (live.has(id)) recorder.removeNote(id);
    const ids = line.map((event) =>
      recorder.addNote({
        step: event.step,
        x: event.x,
        y: event.y,
        instrument: 'bass',
        mode: 'single',
        degree: event.degree,
        duration: event.duration,
      }),
    );
    for (const id of ids) state.autoBassIds.add(id);
    ensureTransport();
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    const heard = [];
    for (const span of spans) {
      if (heard.at(-1) !== span.chord.name) heard.push(span.chord.name);
    }
    setLabel(`${heard.join(' → ')} · auto`);
    log(`auto bass rolled ${line.length} notes over ${heard.join(' → ')} — tap to re-roll`, 'bass');
  }

  el.autoBass?.addEventListener('click', rollAutoBass);

```

## Harmony & loop vocabulary the generator reads — `src/audio/synth.js`

Scales + play modes (synth.js:12-25):

```js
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

```

Per-instrument home octaves — bass lives at C1 (synth.js:60-78):

```js
export const DEFAULT_OCTAVE = 3;

export function defaultOctaves() {
  return {
    pad: DEFAULT_OCTAVE + 1,
    bass: DEFAULT_OCTAVE - 2,
    organ: DEFAULT_OCTAVE,
    kalimba: DEFAULT_OCTAVE + 1,
    synth: DEFAULT_OCTAVE + 1,
  };
}

export function instrumentHomeMidi(root, octave) {
  const name = NOTE_NAMES.includes(root) ? root : 'C';
  const register = Math.min(6, Math.max(1, Math.round(Number(octave)) || DEFAULT_OCTAVE));
  return noteNameToMidi(name, register);
}
```

Extension degrees + chord-symbol tables (synth.js:131-160):

```js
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
```

`storedDegree`/`storedMidi` + `resolveGesture` — x→degree, y→extension/direction (synth.js:280-367):

```js
function storedDegree(degree) {
  if (degree == null || degree === '') return undefined;
  const number = Number(degree);
  if (!Number.isFinite(number)) return undefined;
  return Math.min(48, Math.max(-24, Math.round(number)));
}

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

  const bass = safeInstrument === 'bass';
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
```

`chordToneDegrees` — which pad notes a bass note belongs to (synth.js:369-376):

```js
export function chordToneDegrees(gesture) {
  if (!gesture || gesture.instrument === 'bass' || gesture.mode !== 'chords') {
    return [gesture?.degree ?? 0];
  }
  const offsets = EXTENSION_DEGREES[gesture.extension] ?? EXTENSION_DEGREES.triad;
  return offsets.map((offset) => gesture.degree + offset);
}
```

`soundingNotes` — what a touched voice actually plays (synth.js:898-918):

```js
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
```

`PerformanceRecorder.notes()` — the read model auto-bass inspects
(chord anchors, note shape {step,duration,instrument,degree,midi,group,sample})
(synth.js:2149-2195) — and `addNote()`, the write path the roller uses
(synth.js:2289-2309):

```js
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
      segments[segments.length - 1].end = group.up ? group.up.step + (group.up.frac || 0) : null;
      const split = segments.length > 1;
      for (const segment of segments) {
        const step = segment.on.step;
        let endStep = segment.end;
        if (endStep == null || endStep === step) endStep = (step + 1) % this.#loopSteps;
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
    rows.sort((a, b) => a.step - b.step || a.seq - b.seq);
    this.#notesCache = rows.map(({ seq, ...note }) => note);
    return this.#notesCache.slice();
  }

```

```js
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
```

## Invariants — what `scripts/auto-bass-check.mjs` asserts

A **pure node check** (no page, no Puppeteer): `node:assert/strict` drives
`detectChord` / `loopChordSpans` / `degreeForMidi` / `generateBassLine`
directly with synthetic loop notes and a seeded `mulberry32` rng. The bass
register is hardcoded — `bassHome: () => 24` in every call — NOT read back
from `instrumentHomeMidi`; the host passes the dynamic version
(`() => instrumentHomeMidi(state.root, state.octaves.bass)`), the test pins
the C1 contract: first-roll register `midi ∈ [19,60]`, deep-pass floor
`midi ≥ 24`.

- `detectChord`: silence → `null`; {C E G} → `C Maj`; {A C E} → Am; Dm7 named
  correctly; the C6/Am7 ambiguity resolves via the chord-gesture root hint;
  a melody note over a held triad stays outside weight.
- `loopChordSpans`: empty loop → one tonic span covering all steps; silence
  inherits the previous chord; per-bar chords land on their bars; a mid-bar
  change opens its own span at the change step; an off-grid change's span
  opens within ±5 of its real start; `instrument:'bass'` notes never feed
  the detector; a guest's 1-bar loop folds onto both host bars; a live held
  chord claims the transport's current bar; `group`-ed degree chords name
  their root through the lowest member.
- `degreeForMidi`: 24→0, 36→7, 26→1 (major), 31→4 (minor).
- `generateBassLine`: ≥8 notes; integer steps inside the loop;
  `duration ≥ 1`; `x ∈ [0.04,0.96]`; every midi in-scale; beat-1 pc of each
  bar equals that span's `rootPc`; both bars share the same rhythm mask;
  same seed → identical line (deterministic); a chord change plants the NEW
  root exactly on the boundary step (asserted for 5 seeds at a mid-bar
  boundary); strict non-overlap (`step + duration ≤ next.step`); odd-16th
  notes are approach notes ≤2 semitones from the next hit; minor-key rolls
  stay inside minor.
