# 05 — Auto Bass & Drums

> Self-contained digest: the bass composer (`src/audio/auto-bass.js` — every function present; long iterative bodies quoted with interiors marked `/* … */`), the drum presets it locks to, the host call site, the check-script invariants, and an empirical `generateBassLine` dump (seed 7, `mulberry32`).

## auto-bass.js — the contract (auto-bass.js:1-33)

```js
/**
 * Algorithmic bass composer — HOST only.
 * One tap = one roll: the detector reads the harmony of the whole loop —
 * every recorder's notes across every pitched instrument, plus whatever
 * fingers are holding right now — then the generator writes a complete
 * bass line into the host's loop as ordinary notes.
 *
 * Harmony is tracked in LAYERS: notes group by (player, instrument) and a
 * harmonic-role index decides which layer carries the chords — a busy
 * kalimba melody can no longer drag the pad's progression, and muted or
 * soloed-out instruments are skipped entirely. Each layer's sounding
 * pitch classes fold into metric-weighted windows (8ths when a chordal
 * layer exists, half-bars for pure monophonic loops) whose root sequence
 * a Viterbi pass smooths into chord spans — so a bar that holds C for a
 * beat then moves to F produces two spans and the bass marks the change
 * exactly where it happens.
 *
 * Rhythm can lock to the live drum grid: a 16-feature signature of the
 * kit blends against the eight canonical presets through a Gaussian RBF —
 * no preset-id checks — and a five-variant deck makes each repeated
 * Auto tap a musical re-roll instead of the same groove again.
 */
import {
  SAMPLER_INSTRUMENT, chordLabel, midiInScale, noteNameToMidi,
  scaleDegreeToMidi, storedInstrument,
} from './synth.js';
import { DRUM_PRESETS, tileCells } from './drums.js';
const BAR = 16;
```

## Chord detection (auto-bass.js:50-242)

Shapes + credited triads + miss costs, verbatim:

```js
const TEMPLATES = [
  [0], [0, 7], [0, 4, 7], [0, 3, 7], [0, 2, 7], [0, 5, 7], [0, 3, 6],
  [0, 4, 8], [0, 4, 7, 10], [0, 3, 7, 10], [0, 4, 7, 11], [0, 3, 6, 10],
  [0, 4, 7, 9], [0, 3, 7, 9], [0, 2, 4, 7], [0, 2, 3, 7],
  [0, 2, 4, 7, 10], [0, 2, 3, 7, 10], [0, 2, 4, 7, 11],
];
const TRIADS = [[0, 4, 7], [0, 3, 7], [0, 2, 7], [0, 5, 7], [0, 7]];
function missingCost(interval, index) {
  if (index === 0) return 2.5;
  if (interval === 3 || interval === 4 || interval === 2 || interval === 5) return 0.9;
  if (interval === 7 || interval === 6) return 0.5;
  return 0.3;
}
```

`detectChord` (auto-bass.js:96-124) — every candidate root × template scores `inside − outside − missing + 0.15·(len≤3)`; hints add ×1.5, `prevRoot` adds 0.8 hysteresis; the name is `chordLabel` of the winning tones:

```js
export function detectChord(pcs, hints = new Map(), prevRoot = null) {
  if (!pcs?.size) return null;
  /* …every candidate root (from pcs ∪ hints) × every TEMPLATE scores
     inside − outside − missing + 0.15·(len ≤ 3)… */
  const score = top.score + (hints.get(root) ?? 0) * 1.5 + (root === prevRoot ? 0.8 : 0);
  /* …winner: {rootPc, tones, name: chordLabel(60 + rootPc, tones@C4)}… */
}
```

Helpers (auto-bass.js:127-207, verbatim in part):

```js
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
function tonicChord(root, scale) { /* session tonic triad (I = root+3rd+5th) */ }
const SCALE_STEPS = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], pentatonic: [0, 2, 4, 7, 9] };
const NOTE_INDEX = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };
function notePc(note, root, scale) {
  if (Number.isFinite(note.midi)) return mod12(note.midi);
  if (!Number.isFinite(note.degree)) return null;
  const rootMidi = noteNameToMidi(root, 3);
  return mod12(scaleDegreeToMidi(rootMidi, scale, note.degree));
}
function noteMidi(note, root, scale) { /* same precedence — midi wins over degree */ }
/* metricWeight: bar=1.0, eighths=.75, quarters=.55, even=.4, odd=.3.
   stayBonus (Viterbi 'hold this root'): .35 bar / .55 eighths / 1.1 quarters / 1.45 else. */
const ROLE_PRIOR = { pad: 1.0, organ: 0.95, synth: 0.72, kalimba: 0.62 };
function layerRoleIndex(stats) {
  return (
    0.2 * stats.polyRate + 0.16 * stats.triadRate + 0.1 * Math.min(1, stats.avgPoly / 4) +
    0.16 * stats.explicitRate + 0.1 * stats.durScore + 0.06 * stats.strongRatio +
    0.08 * stats.occRate + 0.04 * stats.regScore + 0.1 * stats.rolePrior
  );
}
```

`emissionForRoot` (auto-bass.js:209-231) = the detectChord scoring re-run *weighted* — `inside += (root?2:1)·min(1.5,w)`, `missing × missFactor`, `+ hints·1.5`. `chordForRoot` (auto-bass.js:233-242) filters trace pcs before naming:

```js
function chordForRoot(rootPc, pcs) {
  // Drop trace-weight pcs — a melody note leaking in at 0.08 shouldn't
  // rename a pad triad into a ninth chord or voice a chord tone into it.
  let wmax = 0;
  for (const w of pcs.values()) if (w > wmax) wmax = w;
  const strong = new Map([...pcs].filter(([, w]) => w >= wmax * 0.12));
  const best = emissionForRoot(rootPc, strong.size ? strong : pcs, new Map(), 1);
  const midis = [...best.tonePcs].map((pc) => 60 + pc);
  return { rootPc, tones: best.tonePcs, name: chordLabel(60 + rootPc, midis), pcs };
}
```

## loopChordSpans (auto-bass.js:258-512)

Signature verbatim; the five stages quoted in full detail, interiors `/* … */`:

```js
export function loopChordSpans(bundles, { steps = 32, root = 'C', scale = 'major', live = [], atStep = 0, audible = null } = {}) {
  const gain = (map, key, w) => map.set(key, (map.get(key) ?? 0) + w);
  const heard = audible ? new Set([...audible].map((id) => storedInstrument(id))) : null;

  /* (1) layers: group each bundle's notes by `${player}|${inst}` (bass and
     SAMPLER_INSTRUMENT skipped, `heard`-filtered); fold each note's covered
     steps onto the host grid by its own loop length; accumulate stepPcs:Set[]
     + stepLow[] + counters; chord-group members hint their lowest-degree pc. */
  const layers = new Map();
  const groupBests = [];
  for (const [bundleIndex, bundle] of (bundles || []).entries()) { /* …fold above… */ }

  /* (2) stats → role weight: per layer — polyRate, triadRate (set ⊆ a TRIAD),
     avgPoly, explicitRate (mode==='chords'||group), durScore, strongRatio,
     occRate, regScore, rolePrior → H = layerRoleIndex(). */
  const chordal = stats.filter((s) => s.polyRate >= 0.25 || s.explicitRate >= 0.35 || s.avgPoly >= 1.6);
  const chordalMode = chordal.length >= 1;
  const Hmax = Math.max(0, ...stats.map((s) => s.H));
  for (const s of stats) {
    s.weight = chordalMode
      ? chordal.includes(s) ? Math.exp(2.0 * (s.H - Hmax)) : 0.08
      : Math.exp(0.8 * (s.H - Hmax));
  }
  const chordalSet = new Set(chordal.map((s) => s.key));

  /* (3) live rows claim the transport's bar: whole-bar pcs + rootMidi hints
     + group roots; 'loop:' playback voices skipped (already in bundles). */
  const liveBar = Math.floor((((atStep % steps) + steps) % steps) / BAR) * BAR;
  /* …livePcs / liveHints / liveGroups fill liveBar..liveBar+BAR…
     stepHints[] collects each chord group's lowest-degree pc at 0.25 × layer weight. */

  /* (4) windows + Viterbi: win = 2 steps (8ths) in chordal mode, else 8
     (half-bars); missFactor 1 vs 0.3. Each window folds layer pcs
     (weight × metricWeight), chordal lowest-midi hints, live pcs/hints,
     group hints; anchorPc = strongest pc at the window's first step.
     Diatonic priors (pure-melody only) favour I IV V vi vii; anchor root
     +.45, anchor-as-tone +.2. Transition: stayBonus(step) for holding a
     root, +0.16 for a P4/P5 jump. Backtrace → path. */
  const win = chordalMode ? 2 : 8;
  const missFactor = chordalMode ? 1 : 0.3;
  /* …windows[] built, emit[][] scored, dp/back Viterbi run, path recovered… */

  /* (5) same-root windows merge into spans; chordForRoot names them; the
     empty case falls back to one tonic span covering [0, steps). */
  const out = spans.map((s) => ({ from: s.from, to: s.to, chord: chordForRoot(s.rootPc, s.pcs) }));
  if (!out.length) out.push({ from: 0, to: steps, chord: tonicChord(root, scale) });
  return out;
}
```

`auto-bass.js:515-536` — lookups: `chordAtStep` returns the chord of the span containing `step` (first span's chord as fallback); `degreeForMidi` scans `degree ∈ [-24, 48]`, converting each via `scaleDegreeToMidi` at `noteNameToMidi(root, clamp(octave,1,6))`, and returns the closest (exact hits short-circuit) — the inversion used when the written events are re-encoded as degrees.

## Rhythm analysis (auto-bass.js:541-664)

```js
const PRESET_BPM = { four: 120, break: 92, offbeat: 123, drill: 142, dnb: 174, jersey: 140, trap: 140, clear: 96 };
const PRESET_PARAMS = {
  four: { kickLock: 1, offbeatPump: 0.6, sustainCap: 0.7, staccato: 0.2, slideProb: 0.1, snareDodge: 0.4, ghostProb: 0.15 },
  break: { kickLock: 0.9, offbeatPump: 0.3, sustainCap: 0.55, staccato: 0.35, slideProb: 0.2, snareDodge: 0.5, ghostProb: 0.3 },
  offbeat: { kickLock: 0.8, offbeatPump: 0.9, sustainCap: 0.6, staccato: 0.3, slideProb: 0.15, snareDodge: 0.5, ghostProb: 0.2 },
  drill: { kickLock: 0.85, offbeatPump: 0.4, sustainCap: 0.5, staccato: 0.45, slideProb: 0.55, snareDodge: 0.6, ghostProb: 0.35 },
  dnb: { kickLock: 0.7, offbeatPump: 0.3, sustainCap: 0.8, staccato: 0.15, slideProb: 0.35, snareDodge: 0.3, ghostProb: 0.45 },
  jersey: { kickLock: 0.9, offbeatPump: 0.5, sustainCap: 0.5, staccato: 0.5, slideProb: 0.25, snareDodge: 0.4, ghostProb: 0.4 },
  trap: { kickLock: 0.8, offbeatPump: 0.35, sustainCap: 0.6, staccato: 0.4, slideProb: 0.5, snareDodge: 0.55, ghostProb: 0.3 },
  clear: { kickLock: 0, offbeatPump: 0.2, sustainCap: 0.85, staccato: 0.1, slideProb: 0.05, snareDodge: 0, ghostProb: 0.05 },
};

const TRESILLO = new Set([0, 3, 6, 8, 11, 14]); // 3+3+2 per 16 steps
const JERSEY_KICK = new Set([0, 4, 8, 11]);
const OFFBEATS = new Set([2, 6, 10, 14]);
const BACKBEAT = new Set([4, 12]);
const QUARTERS = new Set([0, 4, 8, 12]);
const GRID_TRACKS = ['kick', 'snare', 'hat', 'clap', 'openhat', 'tom', 'cowbell', 'rimshot'];
const GHOST_TRACKS = ['snare', 'clap', 'rimshot', 'hat'];
```

`extractRhythmFeatures` (auto-bass.js:568-609) — per-track counts over the live cells (`snares = snare+clap`, `hats = hat+openhat`, `trip` = any `{d:3}` cell). Each returned key is `count / len` (or `/ snares`, `/ hats`, `/ kicks` where the family is the denominator): `activity` = union grid coverage, `kick_dens`, `four_reg` = kick hits on QUARTERS per bar, `bb_24`/`bb_half`/`bb_2step` = snare share on BACKBEAT / step-8 / non-quarter non-8, `snare_tres`/`hat_tres` = tresillo share, `k_sync` = off-quarter kick share, `jers_k` = JERSEY_KICK share, `off_hat` = OFFBEATS hat share, `ghost_16`/`hat_16` = odd-16th counts per step, `trip_rate` = triple-cell share of all hits, `bpm_norm` = (clamp(bpm,40,200)−40)/160, `fast_ghost` = 1 iff bpm ≥145 and ghost_16 ≥ 0.4.

`auto-bass.js:611-664` — keys, centroids, RBF (verbatim):

```js
const FEATURE_KEYS = [
  'activity', 'kick_dens', 'four_reg', 'bb_24', 'bb_half', 'bb_2step', 'snare_tres', 'k_sync',
  'jers_k', 'hat_tres', 'off_hat', 'ghost_16', 'hat_16', 'trip_rate', 'bpm_norm', 'fast_ghost',
];
const RBF_SIGMA = 0.75;

let CENTROIDS = null;

function presetCentroids() {
  if (CENTROIDS) return CENTROIDS;
  /* …each preset's pattern is tiled to 32 cells via tileCells, features
     extracted at PRESET_BPM — the {id, features, params} centroid set… */
}

export function analyzeRhythmProfile(drums = null) {
  const features = extractRhythmFeatures(drums ?? {});
  const centroids = presetCentroids();
  const vec = FEATURE_KEYS.map((k) => features[k]);
  let sum = 0;
  const weights = centroids.map((c) => {
    const cv = FEATURE_KEYS.map((k) => c.features[k]);
    const d2 = vec.reduce((acc, v, i) => acc + (v - cv[i]) * (v - cv[i]), 0);
    const w = Math.exp(-d2 / (2 * RBF_SIGMA * RBF_SIGMA));
    sum += w;
    return w;
  });
  const params = {};
  for (const key of Object.keys(PRESET_PARAMS.break)) {
    params[key] = centroids.reduce((acc, c, i) => acc + c.params[key] * weights[i], 0) / (sum || 1);
  }
  let best = 0;
  for (let i = 1; i < centroids.length; i += 1) if (weights[i] > weights[best]) best = i;
  let style = centroids[best].id;
  // Dembow's tresillo is off-beat — a half-time backbeat (drill/trap) wins.
  if (features.snare_tres > 0.6 && features.bb_half < 0.5) style = 'dembow';
  if (features.activity <= 0.12) style = 'chill';
  return { features, style, params, weights };
}
```

## generateBassLine (auto-bass.js:667-863)

The drum-locked path verbatim; the legacy drum-free groove (one 16-slot tiled loop) is marked `/* … */`:

```js
const VARIANT_DECK = ['root', 'bounce', 'walk', 'sync', 'deep'];

export function generateBassLine({ bars = 2, spans = [], bassHome = () => 24, root = 'C', scale = 'major', rng = Math.random, drums = null, rollIndex = 0 } = {}) {
  const steps = Math.max(BAR, bars * BAR);
  const chordAt = (at) => chordAtStep(spans, at % steps) ?? tonicChord(root, scale);
  const pick = (pairs) => { /* weighted pick over [value, weight] pairs */ };

  const profile = drums ? analyzeRhythmProfile(drums) : null;
  const variant = drums ? VARIANT_DECK[Math.abs(Math.round(rollIndex)) % VARIANT_DECK.length] : 'classic';

  const slots = new Array(steps).fill(null);
  if (!drums) { /* …legacy 16-slot groove tiled per bar… */ } else {
    /* ---- drum-locked mask: the kit decides where the bass moves ---- */
    const p = profile.params;
    const dSteps = Math.max(BAR, Math.round(drums.steps) || steps);
    const cell = (track, s) => drums.grid?.[track]?.[s % dSteps];
    const on = (track, s) => Boolean(cell(track, s)?.on);
    const snareAt = (s) => on('snare', s) || on('clap', s);
    const tripAt = (s) => GRID_TRACKS.some((t) => cell(t, s)?.on && cell(t, s)?.division === 3);
    const free = (s) => s > 0 && s < steps && !slots[s];

    for (let s = 0; s < steps; s += 1) {
      if (s % 2 === 1) continue; // odd 16ths are approach-only — planted below.
      if (on('kick', s) && rng() < p.kickLock) slots[s] = 'root';
      else if (on('openhat', s) && rng() < p.offbeatPump) slots[s] = 'fifth';
      else if (tripAt(s) && rng() < Math.max(0.4, p.ghostProb)) slots[s] = 'chord';
      else if (snareAt(s) && rng() < 0.5 * (1 - p.snareDodge)) slots[s] = 'chord';
    }
    if (variant === 'bounce') {
      for (let s = 2; s < steps; s += 4) if (free(s) && rng() < 0.6) slots[s] = 'fifth';
    } else if (variant === 'walk') {
      for (const span of spans || []) {
        const a = span.from - 1;
        if (a > 0 && a % 2 === 1 && free(a)) slots[a] = 'approach';
      }
      for (let s = 1; s < steps; s += 2) if (free(s) && slots[s + 1] && rng() < 0.3) slots[s] = 'approach';
    } else if (variant === 'sync') {
      for (let s = 2; s < steps; s += 2) {
        if (slots[s] && free(s - 1) && rng() < 0.55) slots[s - 1] = 'approach';
      }
      for (let s = 4; s < steps; s += 8) if (slots[s] && s % BAR !== 0 && rng() < 0.4) slots[s] = null;
    } else if (variant === 'deep') {
      for (let s = 0; s < steps; s += 1) if (slots[s] && s % BAR !== 0 && rng() < 0.45) slots[s] = null;
    }
    // Ghost approaches ride between grid hits at the profile's ghost rate.
    for (let s = 1; s < steps; s += 2) {
      if (free(s) && slots[(s + 1) % steps] && rng() < p.ghostProb) slots[s] = 'approach';
    }
    if (!slots.some(Boolean)) slots[0] = 'root';
  }

  // Every span boundary past step 0 gets a root hit where the harmony moves.
  for (const span of spans || []) {
    if (span.from > 0 && span.from < steps) slots[span.from] = 'root';
  }
  if (!slots[0]) slots[0] = 'root';

  let lastMidi = null;
  const home = () => clamp(Math.round(bassHome() || 24), 24, 48);
  const low = Math.max(24, home());
  const high = Math.min(home() + 14, 60);
  const voiced = (pc) => { /* nearest midi of pc in [low, high] to lastMidi ?? home() */ };
  const pcForRole = (role, chord) => {
    switch (role) {
      case 'root': return chord.rootPc;
      case 'fifth': {
        const fifth = mod12(chord.rootPc + 7);
        return midiInScale(60 + fifth, root, scale) || chord.tones.has(fifth) ? fifth : chord.rootPc;
      }
      case 'octave': return lastMidi != null ? mod12(lastMidi) : chord.rootPc;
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
    // Approach from the side the line is coming from — never chromatic.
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

  // Duration caps breathe with the style — sustained for DnB/chill, tight
  // for drill/jersey — while never crossing the next attack.
  const capScale = profile ? (0.45 + 0.75 * (profile.params.sustainCap ?? 0.7)) * (1 - 0.5 * (profile.params.staccato ?? 0)) : 1;

  const events = [];
  for (let at = 0; at < steps; at += 1) {
    let role = slots[at];
    if (!role) continue;
    if (at % 2 === 1) role = 'approach'; // every odd-16th is an approach — the only legal kind.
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
    const cap = at % 2 === 1 ? 1 : Math.max(1, Math.round((at % 4 === 0 ? 6 : 3) * capScale));
    const duration = Math.max(1, Math.min(dist, cap));
    events.push({ step: at, midi, duration, y: at % 4 === 0 ? 0.9 : 0.55 });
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
  Object.defineProperty(events, 'meta', {
    value: { style: profile?.style ?? 'free', variant },
    enumerable: false,
  });
  return events;
}
```

## The drum kits it reads (drums.js)

`drums.js:10-31` — `tileCells`: one-bar presets tile; `span: 32` presets are two bars; `{s,d:3}` = triplet cell:

```js
export const STEPS = 32;
export const DRUM_STEPS_MAX = 64;
export const PRESET_STEPS = 16;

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
```

`drums.js:33-42, 153-244` — TRACKS (kick/snare/hat/clap main; openhat/tom/cowbell/rimshot extra) + `DRUM_PRESETS`, condensed to one line per preset body (patterns verbatim, id/label fields elided):

```js
  four:   { kick: [0,4,8,12], snare: [4,12], hat: [0,2,4,6,8,10,12,14] },
  break:  { kick: [0,3,10], snare: [4,12], hat: [2,6,8,10,14], clap: [4] },
  offbeat:{ kick: [0,8], snare: [4,12], hat: [2,6,10,14], clap: [12], openhat: [6,14], tom: [10] },
  drill:  { span:32, repeat:2, // hats run tresillo 3+3+2 + triplet roll per bar
            kick: [0,6,10,16,22,27], snare: [8,24,30], openhat: [14,26], rimshot: [3,19,28],
            hat: [0,3,6,8,11,14,{s:15,d:3}, 16,19,22,24,27,30,{s:31,d:3}] },
  dnb:    { kick: [0], snare: [4,10], hat: [0,2,4,6,8,10,12,14], clap: [7,9,13,15] }, // ghosts borrow clap
  jersey: { span:32, repeat:2, kick: [0,4,8,11,16,20,24,27,30] },
  trap:   { span:32, repeat:2, kick: [0,10,16,26,30], snare: [8,24], openhat: [4,20],
            // bar1 eighths → bar2 sixteenths; {s,d:3} = closed-hat roll
            hat: [0,2,4,6,{s:7,d:3},8,10,12,14,{s:15,d:3}, 16,17,18,19,20,21,{s:22,d:3},23,24,25,26,27,28,29,30,{s:31,d:3}] },
  clear:  { /* all tracks empty */ },
```

## The host call site (host.js:1859-1943)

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
      try { autoBassModule = await loadAutoBass(); } finally { autoBassLoading = false; }
    }
    const { generateBassLine, loopChordSpans } = autoBassModule;
    const steps = recorder.loopSteps;
    const bundles = [...audio.loops].map(([player, r]) => ({ player, notes: r.notes(), steps: r.loopSteps }));
    const at = transportAbsoluteStep();
    // The detector hears what the mix hears: muted and soloed-out layers are skipped.
    const anySolo = MIX_VOICES.some((id) => state.solo[id]);
    const audible = new Set(INSTRUMENT_IDS.filter((id) => !state.mute[id] && (!anySolo || state.solo[id])));
    const spans = loopChordSpans(bundles, {
      steps, root: state.root, scale: state.scale,
      live: audio.synth.soundingNotes(),
      atStep: at >= 0 ? at : 0,
      audible,
    });
    // Re-roll context: harmony path + live kit + tempo + key — any change
    // rewinds the variant deck; a same-context tap advances it.
    const drumsSig = TRACKS.map((t) => drumsPayload().grid[t.id]).join('');
    const contextKey = [state.root, state.scale, steps, state.drumSteps, state.bpm, drumsSig, spans.map((s) => `${s.from}:${s.chord.rootPc}`).join(',')].join('|');
    const live = new Set(recorder.notes().map((note) => String(note.voiceId).split('@@')[0]));
    const autoLeft = [...state.autoBassIds].filter((id) => live.has(id));
    if (contextKey !== state.autoBassContextKey || autoLeft.length === 0) {
      state.autoBassRollIdx = 0;
      state.autoBassContextKey = contextKey;
    }
    const line = generateBassLine({
      bars: Math.max(1, Math.round(steps / 16)),
      spans,
      bassHome: () => instrumentHomeMidi(state.root, state.octaves.bass),
      root: state.root, scale: state.scale,
      drums: { grid: state.grid, steps: state.drumSteps, bpm: state.bpm },
      rollIndex: state.autoBassRollIdx,
    });
    // One undo step covers the whole swap — old auto strips leave, new ones land.
    rememberEdit('host', ['host']);
    for (const id of autoLeft) recorder.removeNote(id);
    const ids = line.map((event) =>
      recorder.addNote({
        step: event.step, x: event.x, y: event.y,
        instrument: 'bass', mode: 'single',
        degree: event.degree, duration: event.duration,
      }),
    );
    for (const id of ids) state.autoBassIds.add(id);
    state.autoBassRollIdx += 1;
    ensureTransport();
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    const meta = line.meta ?? { style: 'free', variant: 'classic' };
    const heard = [];
    for (const span of spans) {
      if (heard.at(-1) !== span.chord.name) heard.push(span.chord.name);
    }
    setLabel(`${heard.join(' → ')} · ${meta.style} · ${meta.variant}`);
    log(`auto bass rolled ${line.length} notes over ${heard.join(' → ')} (${meta.style} · ${meta.variant}) — tap to re-roll`, 'bass');
  }
```

## auto-bass-check.mjs — invariants, summarized

- **`detectChord`**: silence → `null`; triads name roots; inversions keep their root (A C E → 9); ambiguous sets follow `hints`.
- **`loopChordSpans`**: empty loop → one tonic span; silence inherits the running chord; a mid-bar change opens its own span at the exact step; lone bass notes can't drag harmony; `audible` filters layers; `loop:` voices never hijack the live bar; spans tile `[0, steps)`.
- **`degreeForMidi`**: `24→0`, `36→7`, `26→1` (C major oct 1), `31→4` (C minor).
- **Line (drum-free + all kits + 60 seeds)**: ≥8 notes when moving; `duration ≥ 1`; `x ∈ [0.04,0.96]`; midis in scale, ≥36 under drums; no overlaps; approaches 1–2 diatonic semitones; a root lands on step 0 and **every span boundary**, voiced on the new chord; deterministic per seed; `< 5 ms/call`.
- **Profile**: all 8 kits self-classify (`clear`→'chill'); hand tresillo → 'dembow'; boom-bap edit → 'break'; ≥145 BPM + ghosts ≥0.4 → `fast_ghost` + 'dnb'; edited open hats lift `off_hat`.
- **Deck**: `['root','bounce','walk','sync','deep']` wraps after 5; ≥3 distinct masks; `.meta` non-enumerable.
- **Kick lock**: ≥7/8 kick hits land roots on a 4-floor kit.

## Empirical dump (Node, `mulberry32(7)`)

Method: `generateBassLine({ bars:2, spans, bassHome, root, scale, rng:mulberry32(7), drums:{grid,steps:32,bpm}, rollIndex })` — spans 8 steps/chord at 0/8/16/24; grids tiled from `DRUM_PRESETS`. Notation `step:NOTE·dur(role)` — role inferred (odd step→`apr`; ±12→`oct`; root→`rt`; root+7→`5th`; else `chr`).

**C→F→G→C (major, bassHome C2=36):**

```
trap@135 r0 root (11): 0:C2·3(rt) 3:F2·1(apr) 4:G2·4(5th) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 16:G2·4(rt) 24:C3·2(rt) 26:C3·2(rt) 29:B2·1(apr) 30:C3·2(rt)
trap@135 r1 bounce(18): 0:C2·2(rt) 2:G2·1(5th) 3:F2·1(apr) 4:G2·2(5th) 6:G2·2(5th) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 16:G2·1(rt) 17:E2·1(apr) 18:D2·2(5th) 22:D2·2(5th) 24:C2·1(rt) 25:D2·1(apr) 26:C2·2(rt) 29:D2·1(apr) 30:C2·1(rt) 31:D2·1(apr)
trap@135 r2 walk (15): 0:C2·3(rt) 3:F2·1(apr) 4:G2·3(5th) 7:G2·1(apr) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 15:F2·1(apr) 16:G2·4(rt) 23:B2·1(apr) 24:C3·1(rt) 25:B2·1(apr) 26:C3·2(rt) 30:C3·1(rt) 31:B2·1(apr)
trap@135 r3 sync (12): 0:C2·3(rt) 3:E2·1(apr) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 15:F2·1(apr) 16:G2·4(rt) 24:C3·1(rt) 25:B2·1(apr) 26:C3·2(rt) 29:B2·1(apr) 30:C3·2(rt)
trap@135 r4 deep ( 8): 0:C2·4(rt) 8:F2·4(rt) 15:F2·1(apr) 16:G2·4(rt) 24:C3·2(rt) 26:C3·2(rt) 29:B2·1(apr) 30:C3·2(rt)
drill@140 r0 root (10): 0:C2·4(rt) 5:D2·1(apr) 6:C2·2(rt) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 16:G2·4(rt) 22:G2·2(rt) 24:C3·4(rt) 31:B2·1(apr)
drill@140 r1 bounce(16): 0:C2·2(rt) 2:G2·2(5th) 5:B2·1(apr) 6:C3·2(rt) 8:F2·2(rt) 10:F2·2(rt) 13:D2·1(apr) 14:C2·2(5th) 16:G2·4(rt) 21:F2·1(apr) 22:G2·2(rt) 24:C3·2(rt) 26:G2·2(5th) 29:F2·1(apr) 30:G2·1(5th) 31:B2·1(apr)
drill@140 r2 walk (13): 0:C2·4(rt) 5:D2·1(apr) 6:C2·1(rt) 7:E2·1(apr) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 15:F2·1(apr) 16:G2·4(rt) 22:G2·1(rt) 23:B2·1(apr) 24:C3·4(rt) 31:B2·1(apr)
drill@140 r3 sync (11): 0:C2·4(rt) 5:D2·1(apr) 6:C2·2(rt) 8:F2·1(rt) 9:E2·1(apr) 10:F2·2(rt) 15:F2·1(apr) 16:G2·4(rt) 21:F2·1(apr) 22:G2·2(rt) 24:C3·4(rt)
drill@140 r4 deep ( 6): 0:C2·4(rt) 8:F2·4(rt) 16:G2·4(rt) 21:F2·1(apr) 22:G2·2(rt) 24:C3·4(rt)
```

**Walk variant (rollIndex=2) across kits — C→F→G→C:**

```
four  @124 (14): 0:C2·4(rt) 4:C2·3(rt) 7:E2·1(apr) 8:F2·4(rt) 12:F2·3(rt) 15:F2·1(apr) 16:G2·3(rt) 19:F2·1(apr) 20:G2·3(rt) 23:B2·1(apr) 24:C3·3(rt) 27:B2·1(apr) 28:C3·3(rt) 31:B2·1(apr)
break @105 (12): 0:C2·3(rt) 3:D2·1(apr) 4:C2·3(rt) 7:E2·1(apr) 8:F2·5(rt) 15:F2·1(apr) 16:G2·5(rt) 23:B2·1(apr) 24:C3·2(rt) 26:C3·1(rt) 27:B2·1(apr) 28:E2·4(chr)
trap  @135 (15): identical to r2 walk above
drill @140 (13): identical to r2 walk above
dnb   @170 ( 9): 0:C2·3(rt) 3:D2·1(apr) 4:C2·3(rt) 7:E2·1(apr) 8:F2·5(rt) 15:F2·1(apr) 16:G2·5(rt) 23:B2·1(apr) 24:C3·5(rt)
jersey@140 (13): 0:C2·3(rt) 3:D2·1(apr) 4:C2·3(rt) 7:E2·1(apr) 8:F2·4(rt) 15:F2·1(apr) 16:G2·3(rt) 19:F2·1(apr) 20:G2·3(rt) 23:B2·1(apr) 24:C3·4(rt) 29:B2·1(apr) 30:C3·2(rt)
```

**Am→F→C→G (A minor, bassHome A2=45):**

```
trap@135 r0 root (11): 0:A2·3(rt) 3:D3·1(apr) 4:E3·4(5th) 8:F3·1(rt) 9:E3·1(apr) 10:F3·2(rt) 16:C3·4(rt) 24:G3·2(rt) 26:G3·2(rt) 29:F3·1(apr) 30:G3·2(rt)
trap@135 r4 deep ( 8): 0:A2·4(rt) 8:F3·4(rt) 15:D3·1(apr) 16:C3·4(rt) 24:G3·2(rt) 26:G3·2(rt) 29:F3·1(apr) 30:G3·2(rt)
walk four@124(14): 0:A2·4(rt) 4:A2·3(rt) 7:E3·1(apr) 8:F3·4(rt) 12:F3·3(rt) 15:D3·1(apr) 16:C3·3(rt) 19:B2·1(apr) 20:C3·3(rt) 23:F3·1(apr) 24:G3·3(rt) 27:F3·1(apr) 28:G3·3(rt) 31:G3·1(apr)
walk dnb @170( 9): 0:A2·3(rt) 3:B2·1(apr) 4:A2·3(rt) 7:E3·1(apr) 8:F3·5(rt) 15:D3·1(apr) 16:C3·5(rt) 23:F3·1(apr) 24:G3·5(rt)
```

What the tables show: `rt` lands exactly on steps 0/8/16/24 voicing the *new* chord; `deep` strips to ~6–8 long hits; `bounce` fills off-quarters with fifths; `walk` plants `apr` the step before each boundary (3, 7, 15, 23); dnb's `sustainCap 0.8` stretches durations to ·4–5; minor runs the same machinery. Three durable facts: two pure passes (spans → drum-locked slots → voice-led diatonic events); output is **degrees, never midi** so notes transpose and undo like finger takes; the deck + context key make re-taps re-roll while any change rewinds to the safe `root` roll.
