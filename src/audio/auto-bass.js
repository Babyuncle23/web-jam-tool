/**
 * Algorithmic bass composer — HOST only.
 * One tap = one roll: the detector reads the harmony of the whole loop —
 * every recorder's notes across every pitched instrument, plus whatever
 * fingers are holding right now — then the generator writes a complete
 * bass line into the host's loop as ordinary notes. They look, play,
 * export and delete exactly like a musician's own strips.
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
 * kit (kick density, backbeat shape, tresillo, ghosts, triplets, BPM)
 * blends against the canonical drum presets through a Gaussian RBF —
 * no preset-id checks — and a five-variant deck makes each repeated
 * Auto tap a musical re-roll instead of the same groove again.
 *
 * One mono bass: the preset's per-timbre profile (BASS_NOTE_PROFILES)
 * layers on top of the blended drum
 * params — sub stays sparse and long, drill chains legato slide joints,
 * phonk runs a dense short drive, pluck plays syncopated staccato.
 */
import {
  NOTE_NAMES,
  SAMPLER_INSTRUMENT,
  SCALES,
  chordLabel,
  midiInScale,
  noteNameToMidi,
  scaleDegreeToMidi,
  storedInstrument,
} from './synth.js';
import { DRUM_PRESETS, DRUM_PRESET_BPM, tileCells } from './drums.js';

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

/** Triads the layer classifier credits — a melody passing over them is not a chordal layer. */
const TRIADS = [
  [0, 4, 7],
  [0, 3, 7],
  [0, 2, 7],
  [0, 5, 7],
  [0, 7],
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

const SCALE_STEPS = SCALES;
const NOTE_INDEX = Object.fromEntries(NOTE_NAMES.map((name, i) => [name, i]));

/** Pitch class a stored loop note carries — a raw midi wins over a degree. */
function notePc(note, root, scale) {
  if (Number.isFinite(note.midi)) return mod12(note.midi);
  if (!Number.isFinite(note.degree)) return null;
  const rootMidi = noteNameToMidi(root, 3);
  return mod12(scaleDegreeToMidi(rootMidi, scale, note.degree));
}

/** Absolute midi a stored note sounds at — same precedence as notePc. */
function noteMidi(note, root, scale) {
  if (Number.isFinite(note.midi)) return note.midi;
  if (!Number.isFinite(note.degree)) return null;
  return scaleDegreeToMidi(noteNameToMidi(root, 3), scale, note.degree);
}

/** How much a step's pitch classes count toward its window — bar lines lead, off-16ths whisper. */
function metricWeight(step) {
  if (step % BAR === 0) return 1.0;
  if (step % 8 === 0) return 0.75;
  if (step % 4 === 0) return 0.55;
  if (step % 2 === 0) return 0.4;
  return 0.3;
}

/**
 * Keeping the previous root gets cheaper to defend on strong positions —
 * a pc-set flicker between beats is usually a melody note, while a move
 * landing on the bar line is a real change.
 */
function stayBonus(step) {
  if (step % BAR === 0) return 0.35;
  if (step % 8 === 0) return 0.55;
  if (step % 4 === 0) return 1.1;
  return 1.45;
}

/** Instrument habits: pads and organs hold chords, kalimbas mostly pluck melodies. */
const ROLE_PRIOR = { pad: 1.0, organ: 0.95, synth: 0.72, kalimba: 0.62 };

/**
 * Harmonic role index of one (player, instrument) layer: how much of it
 * behaves like the chord instrument. Polyphony and explicit chord marks
 * dominate; occupation, duration, register and the instrument prior add
 * evidence; melody tells (single notes, short, high) pull it down.
 */
function layerRoleIndex(stats) {
  return (
    0.2 * stats.polyRate +
    0.16 * stats.triadRate +
    0.1 * Math.min(1, stats.avgPoly / 4) +
    0.16 * stats.explicitRate +
    0.1 * stats.durScore +
    0.06 * stats.strongRatio +
    0.08 * stats.occRate +
    0.04 * stats.regScore +
    0.1 * stats.rolePrior
  );
}

/** A window's best root scores like detectChord but weights each pc and softens misses when asked. */
function emissionForRoot(rootPc, pcs, hints, missFactor) {
  let top = null;
  for (const intervals of TEMPLATES) {
    const tonePcs = new Set(intervals.map((i) => mod12(rootPc + i)));
    let inside = 0;
    let missing = 0;
    intervals.forEach((interval, index) => {
      const w = pcs.get(mod12(rootPc + interval)) ?? 0;
      if (w > 0) inside += (index === 0 ? 2 : 1) * Math.min(1.5, w);
      else missing += missingCost(interval, index);
    });
    let outside = 0;
    for (const [pc, weight] of pcs) {
      if (!tonePcs.has(pc)) outside += Math.min(2, weight) * 0.7;
    }
    const score = inside - outside - missing * missFactor + (intervals.length <= 3 ? 0.15 : 0);
    if (!top || score > top.score) top = { score, tonePcs };
  }
  top.score += (hints.get(rootPc) ?? 0) * 1.5;
  return top;
}

/** Name + tone set for a span once Viterbi fixed its root. */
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

/**
 * The loop's harmony as chord SPANS, not one chord per bar: notes fold
 * into (player, instrument) layers, the chordal layers dominate the
 * sounding pitch-class set, and a Viterbi pass over metric-weighted
 * windows picks the root path — so a bar that holds C for a beat then
 * moves to F produces two spans and the bass can mark the change exactly
 * where it happens.
 * `bundles` are { player, notes, steps } from every recorder — each folds
 * onto the host grid by its own loop length. `live` rows count into the
 * whole bar the transport sits in — a held chord is the harmony right
 * now. Bass, sampler and `audible`-excluded rows never feed the detector,
 * and `loop:` playback voices are skipped (they already live in bundles).
 * Returns [{from, to, chord}] covering [0, steps), never empty.
 */
export function loopChordSpans(bundles, { steps = 32, root = 'C', scale = 'major', live = [], atStep = 0, audible = null } = {}) {
  const gain = (map, key, w) => map.set(key, (map.get(key) ?? 0) + w);
  const heard = audible ? new Set([...audible].map((id) => storedInstrument(id))) : null;

  /* ---------- layers: (player, instrument) groups of pitched notes ---------- */

  const layers = new Map();
  const groupBests = [];
  for (const [bundleIndex, bundle] of (bundles || []).entries()) {
    const bundleSteps = Math.max(BAR, Math.round(bundle.steps || steps));
    if (bundleSteps % BAR) continue;
    const folds = Math.max(1, Math.round(steps / bundleSteps));
    const player = bundle.player ?? bundleIndex;
    const groupBest = new Map();
    for (const note of bundle.notes || []) {
      const inst = storedInstrument(note.instrument);
      if (inst === 'bass' || inst === SAMPLER_INSTRUMENT) continue;
      if (heard && !heard.has(inst)) continue;
      const pc = notePc(note, root, scale);
      const midi = noteMidi(note, root, scale);
      if (pc == null || midi == null) continue;
      const covered = coveredSteps(note, bundleSteps);
      const hosts = [];
      for (const s of covered) {
        for (let f = 0; f < folds; f += 1) {
          const hs = s + f * bundleSteps;
          if (hs < steps) hosts.push(hs);
        }
      }
      const key = `${player}|${inst}`;
      let layer = layers.get(key);
      if (!layer) {
        layer = {
          inst,
          stepPcs: Array.from({ length: steps }, () => new Set()),
          stepLow: new Array(steps).fill(null),
          noteCount: 0,
          explicit: 0,
          onsets: 0,
          strongOnsets: 0,
          durSum: 0,
          midiSum: 0,
        };
        layers.set(key, layer);
      }
      layer.noteCount += 1;
      if (note.mode === 'chords' || note.group) layer.explicit += 1;
      layer.onsets += 1;
      if (Math.round(note.step) % 4 === 0) layer.strongOnsets += 1;
      layer.durSum += hosts.length;
      layer.midiSum += midi;
      for (const hs of hosts) {
        layer.stepPcs[hs].add(pc);
        if (layer.stepLow[hs] == null || midi < layer.stepLow[hs]) layer.stepLow[hs] = midi;
      }
      if (note.group) {
        const degree = Number.isFinite(note.degree) ? note.degree : 999;
        const gkey = `${key}|${note.group}`;
        const known = groupBest.get(gkey);
        if (!known || degree < known.degree) groupBest.set(gkey, { degree, pc, hosts, key });
      }
    }
    // A recorded chord group names its root through the lowest degree member.
    groupBests.push(groupBest);
  }

  /* ---------- layer stats → harmonic role → weights ---------- */

  const stats = [];
  for (const [key, layer] of layers) {
    let occ = 0;
    let poly = 0;
    let triad = 0;
    let pcSum = 0;
    for (let s = 0; s < steps; s += 1) {
      const set = layer.stepPcs[s];
      if (!set.size) continue;
      occ += 1;
      pcSum += set.size;
      if (set.size >= 2) poly += 1;
      if (set.size >= 3 && [...set].some((r) => TRIADS.some((t) => t.length >= set.size && [...set].every((pc) => t.some((i) => mod12(r + i) === pc))))) triad += 1;
    }
    const st = {
      polyRate: occ ? poly / occ : 0,
      triadRate: occ ? triad / occ : 0,
      avgPoly: occ ? pcSum / occ : 0,
      explicitRate: layer.noteCount ? layer.explicit / layer.noteCount : 0,
      durScore: layer.noteCount ? clamp(layer.durSum / layer.noteCount / 8, 0, 1) : 0,
      strongRatio: layer.onsets ? layer.strongOnsets / layer.onsets : 0,
      occRate: occ / steps,
      regScore: layer.noteCount ? clamp((72 - layer.midiSum / layer.noteCount) / 24, 0, 1) : 0.5,
      rolePrior: ROLE_PRIOR[layer.inst] ?? 0.7,
    };
    stats.push({ key, layer, H: layerRoleIndex(st), ...st });
  }
  const chordal = stats.filter((s) => s.polyRate >= 0.25 || s.explicitRate >= 0.35 || s.avgPoly >= 1.6);
  const chordalMode = chordal.length >= 1;
  const Hmax = Math.max(0, ...stats.map((s) => s.H));
  for (const s of stats) {
    s.weight = chordalMode
      ? chordal.includes(s)
        ? Math.exp(2.0 * (s.H - Hmax))
        : 0.08
      : Math.exp(0.8 * (s.H - Hmax));
  }
  const chordalSet = new Set(chordal.map((s) => s.key));

  /* ---------- live touches claim the transport's bar ---------- */

  const liveBar = Math.floor((((atStep % steps) + steps) % steps) / BAR) * BAR;
  const livePcs = Array.from({ length: steps }, () => new Set());
  const liveHints = Array.from({ length: steps }, () => new Map());
  const liveGroups = new Map();
  for (const row of live || []) {
    const inst = storedInstrument(row?.instrument);
    if (inst === 'bass' || inst === SAMPLER_INSTRUMENT) continue;
    if (heard && !heard.has(inst)) continue;
    // Loop playback voices are already in bundles — letting them re-claim
    // the bar would double-count whatever happens to sound at tap time.
    if (String(row?.id || '').startsWith('loop:')) continue;
    for (const midi of row.midis || []) {
      for (let s = liveBar; s < Math.min(steps, liveBar + BAR); s += 1) livePcs[s].add(mod12(midi));
    }
    if ((row.midis?.length ?? 0) > 1 && Number.isFinite(row.rootMidi)) {
      for (let s = liveBar; s < Math.min(steps, liveBar + BAR); s += 1) gain(liveHints[s], mod12(row.rootMidi), 1);
    }
    if (row?.group) {
      const degree = Number.isFinite(row.degree) ? row.degree : 999;
      const known = liveGroups.get(row.group);
      if (!known || degree < known.degree) liveGroups.set(row.group, { degree, midi: row.midis?.[0] });
    }
  }
  for (const g of liveGroups.values()) {
    if (!Number.isFinite(g.midi)) continue;
    for (let s = liveBar; s < Math.min(steps, liveBar + BAR); s += 1) gain(liveHints[s], mod12(g.midi), 1);
  }

  /* ---------- group hints per layer (weighted by layer weight) ---------- */

  const stepHints = Array.from({ length: steps }, () => new Map());
  const weightOf = new Map(stats.map((s) => [s.key, s.weight]));
  for (const groupBest of groupBests) {
    for (const g of groupBest.values()) {
      for (const hs of g.hosts) gain(stepHints[hs], g.pc, 0.25 * (weightOf.get(g.key) ?? 0));
    }
  }

  /* ---------- windows + Viterbi root path ---------- */

  const win = chordalMode ? 2 : 8;
  const missFactor = chordalMode ? 1 : 0.3;
  const windows = [];
  for (let from = 0; from < steps; from += win) {
    const to = Math.min(steps, from + win);
    const pcs = new Map();
    const hints = new Map();
    let anchorPc = null;
    let anchorWeight = -1;
    for (let s = from; s < to; s += 1) {
      const mw = metricWeight(s);
      for (const st of stats) {
        const layer = st.layer;
        for (const pc of layer.stepPcs[s]) {
          gain(pcs, pc, st.weight * mw);
          if (s === from) {
            const w = st.weight * (layer.stepLow[s] != null ? 1 : 0.5);
            if (w > anchorWeight) {
              anchorWeight = w;
              anchorPc = pc;
            }
          }
        }
        // The lowest sounding midi of a chordal layer is a strong root hint.
        if (chordalSet.has(st.key) && layer.stepLow[s] != null) {
          gain(hints, mod12(layer.stepLow[s]), 0.5 * st.weight * mw);
        }
      }
      for (const pc of livePcs[s]) {
        gain(pcs, pc, mw);
        if (s === from && mw > anchorWeight) {
          anchorWeight = mw;
          anchorPc = pc;
        }
      }
      for (const [pc, w] of liveHints[s]) gain(hints, pc, w);
      for (const [pc, w] of stepHints[s]) gain(hints, pc, w * mw);
    }
    windows.push({ from, to, pcs, hints, anchorPc });
  }

  // Diatonic priors keep pure-melody readings on the functional roots.
  const rootPc = Math.max(0, NOTE_INDEX[root] ?? 0);
  const prior = new Map(chordalMode ? [] : [0, 5, 7, 9, 10].map((i) => [mod12(rootPc + i), 0.35]));
  const roots = Array.from({ length: 12 }, (_, r) => r);
  const emit = windows.map((w) =>
    roots.map((r) => {
      const top = emissionForRoot(r, w.pcs, w.hints, missFactor);
      let score = top.score + (prior.get(r) ?? 0) + (r === rootPc ? 0.01 : 0);
      if (!chordalMode && w.from % BAR === 0 && w.anchorPc != null) {
        if (w.anchorPc === r) score += 0.45;
        else if ([3, 4, 7].includes(mod12(w.anchorPc - r))) score += 0.2;
      }
      return score;
    }),
  );
  const dp = [];
  const back = [];
  for (let i = 0; i < windows.length; i += 1) {
    dp.push(new Array(12));
    back.push(new Array(12).fill(0));
    for (const r of roots) {
      let best = emit[i][r];
      let from = 0;
      if (i > 0) {
        best = -Infinity;
        for (const prev of roots) {
          let trans = 0;
          if (prev === r) trans = stayBonus(windows[i].from);
          else {
            const gap = mod12(r - prev);
            if (gap === 5 || gap === 7) trans = 0.16;
          }
          const cand = dp[i - 1][prev] + emit[i][r] + trans;
          if (cand > best) {
            best = cand;
            from = prev;
          }
        }
      }
      dp[i][r] = best;
      back[i][r] = from;
    }
  }
  let last = 0;
  for (const r of roots) if (dp.at(-1)[r] > dp.at(-1)[last]) last = r;
  const path = new Array(windows.length);
  path[windows.length - 1] = last;
  for (let i = windows.length - 1; i > 0; i -= 1) path[i - 1] = back[i][path[i]];

  /* ---------- merge windows into spans ---------- */

  const spans = [];
  for (let i = 0; i < windows.length; i += 1) {
    const r = path[i];
    if (spans.length && spans[spans.length - 1].rootPc === r) {
      spans[spans.length - 1].to = windows[i].to;
      for (const [pc, w] of windows[i].pcs) gain(spans[spans.length - 1].pcs, pc, w);
    } else {
      spans.push({ from: windows[i].from, to: windows[i].to, rootPc: r, pcs: new Map(windows[i].pcs) });
    }
  }
  const out = spans.map((s) => ({ from: s.from, to: s.to, chord: chordForRoot(s.rootPc, s.pcs) }));
  if (!out.length) out.push({ from: 0, to: steps, chord: tonicChord(root, scale) });
  return out;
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

/* ============================ rhythm-grid analysis ============================ */

/** Per-preset genre tempo for the BPM feature — lives on DRUM_PRESETS itself. */
const PRESET_BPM = DRUM_PRESET_BPM;

/** Continuous bass behaviour each reference style pulls toward. */
export const PRESET_PARAMS = {
  four: { kickLock: 1, offbeatPump: 0.6, sustainCap: 0.7, staccato: 0.2, slideProb: 0.1, snareDodge: 0.4, ghostProb: 0.15, heavyBass: 0 },
  break: { kickLock: 0.9, offbeatPump: 0.3, sustainCap: 0.55, staccato: 0.35, slideProb: 0.2, snareDodge: 0.5, ghostProb: 0.3, heavyBass: 0 },
  offbeat: { kickLock: 0.8, offbeatPump: 0.9, sustainCap: 0.6, staccato: 0.3, slideProb: 0.15, snareDodge: 0.5, ghostProb: 0.2, heavyBass: 0 },
  // House pumps hard on the offbeat open hats; techno stays a staccato,
  // locked driving machine with a weaker pump (its hats run the 16ths).
  house: { kickLock: 1, offbeatPump: 0.9, sustainCap: 0.65, staccato: 0.3, slideProb: 0.12, snareDodge: 0.5, ghostProb: 0.2, heavyBass: 0 },
  techno: { kickLock: 1, offbeatPump: 0.55, sustainCap: 0.55, staccato: 0.5, slideProb: 0.1, snareDodge: 0.55, ghostProb: 0.15, heavyBass: 0 },
  drill: { kickLock: 0.85, offbeatPump: 0.06, sustainCap: 0.88, staccato: 0.08, slideProb: 0.65, snareDodge: 0.96, ghostProb: 0.05, heavyBass: 1 },
  dnb: { kickLock: 0.7, offbeatPump: 0.3, sustainCap: 0.8, staccato: 0.15, slideProb: 0.35, snareDodge: 0.3, ghostProb: 0.45, heavyBass: 0 },
  jersey: { kickLock: 0.9, offbeatPump: 0.5, sustainCap: 0.5, staccato: 0.5, slideProb: 0.25, snareDodge: 0.4, ghostProb: 0.4, heavyBass: 0 },
  trap: { kickLock: 0.9, offbeatPump: 0.04, sustainCap: 0.94, staccato: 0.04, slideProb: 0.45, snareDodge: 0.98, ghostProb: 0.04, heavyBass: 1 },
  clear: { kickLock: 0, offbeatPump: 0.2, sustainCap: 0.85, staccato: 0.1, slideProb: 0.05, snareDodge: 0, ghostProb: 0.05, heavyBass: 0 },
};

/**
 * Per-timbre personalities for `instrument: 'bass'` — they ride ON TOP of
 * the blended drum profile (PRESET_PARAMS), so a trap kit under 'spinz'
 * still reads heavier than a break kit under the same timbre.
 *   `set`   — absolute param overrides (post-blend).
 *   `mul`   — param multipliers.
 *   `mask`  — a mask pass that runs after the variant deck (see code).
 *   `durMul`/`durMax` — duration-pass scaling/cap.
 *   `slides` — drill's legato joints: the voicing pass stitches selected
 *             pairs with `duration = next.step - step` so the bass voice's
 *             glide path fires instead of a retriggered pitch drop.
 *   `tense` — extra pc bias toward tense diatonic degrees (phonk's II/VI).
 */
export const BASS_NOTE_PROFILES = {
  club: {
    // House bounce: dense offbeat pump glued to four-on-floor kicks,
    // octave hops, medium-tight durations.
    set: { kickLock: 0.95, offbeatPump: 0.85, staccato: 0.4, sustainCap: 0.55, ghostProb: 0.3, snareDodge: 0.5, slideProb: 0.05 },
    mask: 'club',
    durMul: 0.75,
    durMax: 4,
  },
  sub: {
    // Deep sparse sub: anchors on changes + main kicks only, long tails,
    // almost no ghost 16ths, hard snare dodge, no doubled sub-kicks.
    set: { ghostProb: 0.05, snareDodge: 0.97, slideProb: 0.1, sustainCap: 0.92, staccato: 0.1 },
    mask: 'sub',
    durMul: 1.6,
  },
  spinz: {
    // Classic trap bounce: kick-locked with syncopated lead-ins and an
    // octave accent at the 2nd/4th bar turnarounds.
    set: { ghostProb: 0.2, sustainCap: 0.75, slideProb: 0.3 },
    mask: 'spinz',
    durMul: 1.0,
  },
  drill: {
    // Air early in the bar, then signature legato slides into bar ends.
    set: { slideProb: 0.7, sustainCap: 0.9, ghostProb: 0.04, snareDodge: 0.96 },
    mask: 'drill',
    durMul: 1.0,
    slides: true,
  },
  phonk: {
    // NOT sparse: dense 8th/16th drive glued to the kick, tense diatonic
    // steps (II/VI), short clipped durations so odd harmonics stay clear.
    set: { kickLock: 0.95, staccato: 0.6, ghostProb: 0.35, sustainCap: 0.45, snareDodge: 0.55 },
    mask: 'phonk',
    durMul: 0.7,
    tense: true,
  },
  pluck: {
    // Syncopated 16th bounce (UKG/Jersey/house character), fifth/octave
    // leaps, percussive 1–2 step durations.
    set: { staccato: 0.85, sustainCap: 0.3, ghostProb: 0.5, offbeatPump: 0.9 },
    mask: 'pluck',
    durMul: 0.6,
    durMax: 2,
  },
};

const TRESILLO = new Set([0, 3, 6, 8, 11, 14]); // 3+3+2 per 16 steps
const JERSEY_KICK = new Set([0, 4, 8, 11]);
const OFFBEATS = new Set([2, 6, 10, 14]);
const ACCENT_BASS = new Set([6, 10, 14, 22, 26, 30]); // syncopated bass accents per 32-step cycle
const BACKBEAT = new Set([4, 12]);
const QUARTERS = new Set([0, 4, 8, 12]);
const GRID_TRACKS = ['kick', 'snare', 'hat', 'clap', 'openhat', 'tom', 'cowbell', 'rimshot'];
const GHOST_TRACKS = ['snare', 'clap', 'rimshot', 'hat'];

/**
 * Sixteen normalized [0..1] features of the live drum grid + BPM. Reads
 * the cells the drummer actually hears — presets tile through `tileCells`
 * the same way, so an edited or from-scratch beat measures identically.
 */
export function extractRhythmFeatures({ grid = {}, steps = 32, bpm = 120 } = {}) {
  const len = Math.max(BAR, Math.round(steps) || BAR);
  const cell = (track, s) => grid[track]?.[s % len];
  const on = (track, s) => Boolean(cell(track, s)?.on);
  const trip = (s) => GRID_TRACKS.some((t) => cell(t, s)?.on && cell(t, s)?.division === 3);
  const count = (track, pred = () => true) => {
    let n = 0;
    for (let s = 0; s < len; s += 1) if (on(track, s) && pred(s)) n += 1;
    return n;
  };
  const unionSteps = () => {
    let n = 0;
    for (let s = 0; s < len; s += 1) if (GRID_TRACKS.some((t) => on(t, s))) n += 1;
    return n;
  };
  const kicks = count('kick');
  const snares = count('snare') + count('clap');
  const hats = count('hat') + count('openhat');
  const totalOn = GRID_TRACKS.reduce((sum, t) => sum + count(t), 0) || 1;
  const backbeatHits = count('snare', (s) => BACKBEAT.has(s % BAR)) + count('clap', (s) => BACKBEAT.has(s % BAR));
  const halfHits = count('snare', (s) => s % BAR === 8) + count('clap', (s) => s % BAR === 8);
  const syncoSnare = count('snare', (s) => !QUARTERS.has(s % BAR) && s % BAR !== 8) + count('clap', (s) => !QUARTERS.has(s % BAR) && s % BAR !== 8);
  const tresSnare = count('snare', (s) => TRESILLO.has(s % BAR)) + count('clap', (s) => TRESILLO.has(s % BAR));
  return {
    activity: unionSteps() / len,
    kick_dens: kicks / len,
    four_reg: count('kick', (s) => QUARTERS.has(s % BAR)) / Math.max(1, 4 * Math.round(len / BAR)),
    bb_24: backbeatHits / Math.max(1, snares),
    bb_half: halfHits / Math.max(1, snares),
    bb_2step: syncoSnare / Math.max(1, snares),
    snare_tres: tresSnare / Math.max(1, snares),
    k_sync: Math.min(1, count('kick', (s) => s % 4 !== 0) / Math.max(1, kicks)),
    jers_k: count('kick', (s) => JERSEY_KICK.has(s % BAR)) / Math.max(1, kicks),
    hat_tres: count('hat', (s) => TRESILLO.has(s % BAR)) / Math.max(1, hats),
    off_hat: (count('hat', (s) => OFFBEATS.has(s % BAR)) + count('openhat', (s) => OFFBEATS.has(s % BAR))) / Math.max(1, hats),
    ghost_16: GHOST_TRACKS.reduce((sum, t) => sum + count(t, (s) => s % 2 === 1), 0) / len,
    hat_16: count('hat', (s) => s % 2 === 1) / len,
    trip_rate: Array.from({ length: len }, (_, s) => (trip(s) ? 1 : 0)).reduce((a, b) => a + b, 0) / totalOn,
    bpm_norm: (clamp(Number(bpm) || 120, 40, 200) - 40) / 160,
    fast_ghost: (Number(bpm) || 0) >= 145 && GHOST_TRACKS.reduce((sum, t) => sum + count(t, (s) => s % 2 === 1), 0) / len >= 0.4 ? 1 : 0,
  };
}

const FEATURE_KEYS = [
  'activity', 'kick_dens', 'four_reg', 'bb_24', 'bb_half', 'bb_2step', 'snare_tres', 'k_sync',
  'jers_k', 'hat_tres', 'off_hat', 'ghost_16', 'hat_16', 'trip_rate', 'bpm_norm', 'fast_ghost',
];
export const RBF_SIGMA = 0.6;

let CENTROIDS = null;

/** Reference feature vectors for the eight canonical kits, computed once. */
function presetCentroids() {
  if (CENTROIDS) return CENTROIDS;
  CENTROIDS = Object.values(DRUM_PRESETS).map((preset) => {
    const steps = 32;
    const grid = {};
    for (const track of GRID_TRACKS) {
      const cells = tileCells(preset.pattern?.[track] ?? [], steps, preset.span);
      grid[track] = Array.from({ length: steps }, (_, i) => ({ on: cells.has(i), division: cells.get(i) ?? 1 }));
    }
    const features = extractRhythmFeatures({ grid, steps, bpm: PRESET_BPM[preset.id] ?? 120 });
    return { id: preset.id, features, params: PRESET_PARAMS[preset.id] ?? PRESET_PARAMS.break };
  });
  return CENTROIDS;
}

/**
 * Blend the live grid's features against the preset centroids: Gaussian
 * RBF weights (sigma 0.6) mix the continuous bass params, the argmax
 * centroid names the style, and two direct modulators catch an explicit
 * Dembow tresillo or an essentially empty kit.
 */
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
    params[key] = centroids.reduce((acc, c, i) => acc + (c.params[key] ?? 0) * weights[i], 0) / (sum || 1);
  }
  let best = 0;
  for (let i = 1; i < centroids.length; i += 1) if (weights[i] > weights[best]) best = i;
  let style = centroids[best].id;
  // Dembow's tresillo is off-beat — a half-time backbeat (drill/trap) wins.
  if (features.snare_tres > 0.6 && features.bb_half < 0.5) style = 'dembow';
  if (features.activity <= 0.12) style = 'chill';
  return { features, style, params, weights };
}

/** The five re-roll variants each Auto tap cycles through. */
const VARIANT_DECK = ['root', 'bounce', 'walk', 'sync', 'deep'];

/**
 * The whole line in one roll. `chords` is one entry per bar (from
 * loopChordSpans); `bassHome()` gives the register root midi (C2 by
 * default). Returns flat { step, duration, x, y, degree } events —
 * degree is stored, never midi, so the strips transpose with the session
 * key exactly like recorded ones. A non-enumerable `.meta = { style,
 * variant }` rides along for callers that want the roll's readout.
 *
 * `drums` ({ grid, steps, bpm }) locks hits to the live kit through the
 * RBF profile and picks the groove from the 5-variant deck by `rollIndex`;
 * left null, the original one-bar groove tiles the loop unchanged.
 *
 * `bassPreset` (one of BASS_PRESET_IDS) and `drumKit` ('kit1' | 'kit2')
 * shape the line further: the preset's timbre profile retunes the blended
 * params + mask + durations, and kit2 pushes club grooves a touch harder
 * on the offbeat pump.
 */
export function generateBassLine({ bars = 2, spans = [], bassHome = () => 24, root = 'C', scale = 'major', rng = Math.random, drums = null, rollIndex = 0, instrument = 'bass', bassPreset = null, drumKit = 'kit1' } = {}) {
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

  const profile = drums ? analyzeRhythmProfile(drums) : null;
  const variant = drums ? VARIANT_DECK[Math.abs(Math.round(rollIndex)) % VARIANT_DECK.length] : 'classic';
  const timbre = BASS_NOTE_PROFILES[bassPreset] ?? BASS_NOTE_PROFILES.club;
  /** Blended drum params + kit/timbre retuning — every downstream read goes through `p`. */
  const p = { ...(profile?.params ?? {}) };
  if (profile) {
    for (const [key, value] of Object.entries(timbre?.set ?? {})) p[key] = value;
    for (const [key, value] of Object.entries(timbre?.mul ?? {})) p[key] = clamp((p[key] ?? 0) * value, 0, 1);
    if (drumKit === 'kit2' && ['four', 'house', 'techno', 'offbeat'].includes(profile.style)) {
      // The 909-ish kit pumps club grooves a hair harder and clips their tails —
      // applied after the timbre's own defaults so kit2 still matters under the
      // post-classic presets (every one now pins its own offbeatPump/sustainCap).
      p.offbeatPump = Math.min(1, (p.offbeatPump ?? 0) + 0.12);
      p.sustainCap = Math.max(0, (p.sustainCap ?? 0) - 0.08);
    }
    if (drumKit === 'kit2' && bassPreset === 'spinz' && (Number(drums?.bpm) || 0) > 128) {
      // Fast spinz tails gather up so the bounce doesn't smear the grid;
      // applied after the timbre's own sustain default so kit2 still matters.
      p.sustainCap = Math.max(0, (p.sustainCap ?? 0) - 0.08);
    }
  }
  const heavy = p.heavyBass ?? 0;
  const heavyOn = heavy >= 0.5;

  /** One 16-slot groove for the whole loop — repetition is the safe part (legacy path). */
  const slots = new Array(steps).fill(null);
  if (!drums) {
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
    for (let bar = 0; bar < bars; bar += 1) {
      for (let s = 0; s < BAR; s += 1) slots[bar * BAR + s] = groove[s];
    }
  } else {
    /* ---- drum-locked mask: the kit decides where the bass moves ---- */
    const dSteps = Math.max(BAR, Math.round(drums.steps) || steps);
    const cell = (track, s) => drums.grid?.[track]?.[s % dSteps];
    const on = (track, s) => Boolean(cell(track, s)?.on);
    const snareAt = (s) => on('snare', s) || on('clap', s);
    const tripAt = (s) => GRID_TRACKS.some((t) => cell(t, s)?.on && cell(t, s)?.division === 3);
    const free = (s) => s > 0 && s < steps && !slots[s];

    // Chord changes drive the rhythm: span boundaries are planted before any
    // variant runs so a passing figure can never sit on — or erase — a turn.
    const spanStarts = new Set([0]);
    for (const span of spans || []) {
      if (span.from > 0 && span.from < steps) spanStarts.add(span.from);
    }
    for (const s of spanStarts) slots[s] = 'root';

    for (let s = 0; s < steps; s += 1) {
      if (s % 2 === 1 || slots[s]) continue; // odd 16ths are approach-only — planted below.
      if (on('kick', s) && rng() < p.kickLock) slots[s] = 'root';
      else if (on('openhat', s) && rng() < p.offbeatPump * (1 - heavy)) slots[s] = 'fifth';
      else if (!heavyOn && tripAt(s) && rng() < Math.max(0.4, p.ghostProb)) slots[s] = 'chord';
      else if (!heavyOn && snareAt(s) && rng() < 0.5 * (1 - p.snareDodge)) slots[s] = 'chord';
    }
    if (variant === 'root' && heavyOn) {
      // 808 tail: one optional octave/fifth turn at the phrase end, off the snare.
      for (const s of [steps - 2, steps - 4]) {
        if (!free(s) || snareAt(s)) continue;
        if (rng() < p.slideProb) slots[s] = rng() < 0.5 ? 'octave' : 'fifth';
        break;
      }
    } else if (variant === 'bounce') {
      if (heavyOn) {
        // 1–2 syncopated octave/fifth accents on the 808 spots, off the snare.
        const cand = [];
        for (let s = 0; s < steps; s += 1) {
          if (ACCENT_BASS.has(s % 32) && free(s) && !snareAt(s)) cand.push(s);
        }
        let want = Math.min(cand.length, 1 + (rng() < 0.5 ? 1 : 0));
        while (want > 0 && cand.length) {
          const s = cand.splice(Math.floor(rng() * cand.length), 1)[0];
          slots[s] = rng() < 0.5 ? 'octave' : 'fifth';
          want -= 1;
        }
      } else {
        for (let s = 2; s < steps; s += 4) if (free(s) && rng() < 0.6) slots[s] = 'fifth';
      }
    } else if (variant === 'walk') {
      // Calm 8th-note pickups into chord changes, budgeted — no 16th runs.
      if (heavyOn) {
        // Air first: the 808 walk thins mid-bar attacks before pickups land.
        for (let s = 2; s < steps; s += 2) {
          if (slots[s] && s % BAR !== 0 && !spanStarts.has(s) && rng() < 0.35) slots[s] = null;
        }
      }
      let walkBudget = Math.max(2, bars + 1);
      if ((spans || []).length <= 1) {
        // Static harmony: one calm fifth near the bar end, dodging the snare.
        for (const s of [14, 12]) {
          if (free(s) && (!heavyOn || !snareAt(s))) { slots[s] = 'fifth'; break; }
        }
      } else {
        for (const span of spans || []) {
          if (walkBudget <= 0) break;
          if (!(span.from > 0 && span.from < steps)) continue;
          const a = span.from - 2;
          if (a % 2 === 0 && free(a)) { slots[a] = 'walk_pass'; walkBudget -= 1; continue; }
          const b = span.from - 1;
          if (b % 2 === 1 && free(b) && !slots[b - 1] && slots[b - 2] !== 'approach' && slots[b + 1]) {
            slots[b] = 'approach';
            walkBudget -= 1;
          }
        }
      }
    } else if (variant === 'sync') {
      // Middle thinning runs first — boundaries and bar lines are never
      // erased — so the approaches planted below lead into surviving hits.
      const thinFrom = heavyOn ? 2 : 4;
      const thinStep = heavyOn ? 2 : 8;
      for (let s = thinFrom; s < steps; s += thinStep) {
        if (slots[s] && s % BAR !== 0 && !spanStarts.has(s) && rng() < 0.4) slots[s] = null;
      }
      if (!heavyOn) {
        for (let s = 2; s < steps; s += 2) {
          if (slots[s] && free(s - 1) && slots[s - 3] !== 'approach' && rng() < 0.55) slots[s - 1] = 'approach';
        }
      }
      if (heavyOn) {
        // Up to two closing turns per bar end: an accent on barEnd-2, else a
        // lone approach on barEnd-1 when the bar line is an anchor.
        let turns = 0;
        for (let barEnd = BAR; barEnd <= steps && turns < Math.min(2, bars); barEnd += BAR) {
          if (rng() >= p.slideProb) continue;
          const a = barEnd - 2;
          const b = barEnd - 1;
          if (free(a) && !snareAt(a)) { slots[a] = rng() < 0.5 ? 'octave' : 'fifth'; turns += 1; }
          else if (free(b) && !slots[b - 1] && slots[b - 2] !== 'approach' && slots[(b + 1) % steps]) {
            slots[b] = 'approach';
            turns += 1;
          }
        }
      }
    } else if (variant === 'deep') {
      const drop = heavyOn ? 0.65 : 0.45;
      const dropped = [];
      for (let s = 0; s < steps; s += 1) {
        if (slots[s] && s % BAR !== 0 && !spanStarts.has(s) && rng() < drop) {
          dropped.push(s);
          slots[s] = null;
        }
      }
      if (heavyOn) {
        // Deep keeps 3–5 massive sustains — never thin the mask to silence.
        let left = slots.reduce((n, role) => n + (role ? 1 : 0), 0);
        while (left < 3 && dropped.length) {
          const s = dropped.splice(Math.floor(rng() * dropped.length), 1)[0];
          slots[s] = 'root';
          left += 1;
        }
      }
    }
    // Ghost approaches ride between grid hits at the profile's ghost rate —
    // capped on heavy kits and switched off entirely in walk.
    if (variant !== 'walk') {
      let ghostBudget = heavyOn ? Math.max(1, Math.ceil(bars / 2)) : Infinity;
      for (let s = 1; s < steps && ghostBudget > 0; s += 2) {
        if (!free(s) || !slots[(s + 1) % steps] || slots[s - 2] === 'approach') continue;
        if (heavyOn && slots[s - 1]) continue;
        if (rng() < p.ghostProb) { slots[s] = 'approach'; ghostBudget -= 1; }
      }
    }
    // Whatever the variants did, the harmony turns keep their root hits.
    for (const s of spanStarts) slots[s] = 'root';
    if (!slots.some(Boolean)) slots[0] = 'root';

    /* ---- timbre masks: personality on top of the blended groove ---- */
    if (timbre?.mask === 'club') {
      // House pump: offbeat 8ths planted as fifths/octaves between the
      // kick-locked roots — dense but still clipped by durMax above.
      for (const s of OFFBEATS) {
        for (let at = s; at < steps; at += BAR) {
          if (free(at) && !snareAt(at) && rng() < 0.8) {
            slots[at] = rng() < 0.6 ? 'fifth' : 'octave';
          }
        }
      }
      for (let s = 0; s < steps; s += 2) {
        if (free(s) && on('kick', s) && rng() < 0.5) slots[s] = 'root';
      }
      for (const s of spanStarts) slots[s] = 'root';
    } else if (timbre?.mask === 'sub') {
      // Sparse deep sub: keep only chord turns, bar-strong anchors and main
      // kick hits — never more than ~4 notes per bar, no doubled sub-kicks.
      for (let s = 0; s < steps; s += 1) {
        if (!slots[s]) continue;
        if (spanStarts.has(s) || s % 8 === 0 || (s % 4 === 0 && on('kick', s))) continue;
        slots[s] = null;
      }
      for (let b = 0; b < bars; b += 1) {
        const kept = [];
        for (let s = b * BAR; s < b * BAR + BAR; s += 1) if (slots[s]) kept.push(s);
        for (const s of kept.slice(4)) if (!spanStarts.has(s)) slots[s] = null;
      }
    } else if (timbre?.mask === 'spinz') {
      // Syncopated lead-ins: a 16th pickup right before an even-step kick,
      // and an octave accent at the 2nd/4th bar turnarounds.
      for (let s = 2; s < steps; s += 2) {
        if (s % BAR === 0) continue;
        if (on('kick', s) && free(s - 1) && !slots[s - 2] && rng() < 0.4) slots[s - 1] = 'approach';
      }
      for (let barEnd = 2 * BAR; barEnd <= steps; barEnd += 2 * BAR) {
        const s = barEnd - 2;
        if (free(s) && !snareAt(s)) slots[s] = 'octave';
      }
    } else if (timbre?.mask === 'drill') {
      // Air first — thin non-boundary mid-bar hits — then plant slide
      // targets at the 2nd/4th bar ends: the voicing pass stitches them
      // into legato joints (duration = gap) so the voice glides.
      for (let s = 2; s < steps; s += 2) {
        if (slots[s] && !spanStarts.has(s) && s % 8 !== 0 && rng() < 0.3) slots[s] = null;
      }
      for (let barEnd = 2 * BAR; barEnd <= steps; barEnd += 2 * BAR) {
        for (const s of [barEnd - 2, barEnd - 4, barEnd - 6]) {
          if (free(s) && !snareAt(s)) {
            slots[s] = rng() < 0.5 ? 'octave' : 'fifth';
            break;
          }
        }
      }
      for (const s of spanStarts) slots[s] = 'root';
      // Fresh attacks keep their pitch drop: no approach may joint into a
      // bar line or a chord turn on the legato preset.
      const drillAnchors = new Set(spanStarts);
      for (let s = 0; s < steps; s += BAR) drillAnchors.add(s);
      for (const a of drillAnchors) {
        if (a > 0 && slots[a - 1] === 'approach') slots[a - 1] = null;
      }
    } else if (timbre?.mask === 'phonk') {
      // Dense aggressive drive: fill most even steps, ghost approaches on
      // odd 16ths — clipped short by durMul below.
      for (let s = 2; s < steps; s += 2) {
        if (free(s) && rng() < 0.55) slots[s] = pick([['chord', 0.5], ['fifth', 0.3], ['root', 0.2]]);
      }
      for (let s = 1; s < steps; s += 2) {
        if (free(s) && slots[(s + 1) % steps] && rng() < 0.3) slots[s] = 'approach';
      }
      for (const s of spanStarts) slots[s] = 'root';
    } else if (timbre?.mask === 'pluck') {
      // Syncopated bounce: odd-16th approaches and fifth/octave leaps on
      // the free even pockets.
      for (let s = 1; s < steps; s += 2) {
        if (free(s) && slots[(s + 1) % steps] && rng() < 0.4) slots[s] = 'approach';
      }
      for (let s = 2; s < steps; s += 2) {
        if (free(s) && rng() < 0.3) slots[s] = pick([['fifth', 0.55], ['octave', 0.45]]);
      }
      for (const s of spanStarts) slots[s] = 'root';
    }
  }

  // Same boundary contract on the drum-free path: every span boundary that
  // lands past the first step gets a root hit exactly where the harmony moves.
  if (!drums) {
    for (const span of spans || []) {
      if (span.from > 0 && span.from < steps) slots[span.from] = 'root';
    }
    if (!slots[0]) slots[0] = 'root';
  }

  /* ---- two-pass voicing: anchors first, approaches into them ---- */
  let lastMidi = null;
  const home = () => clamp(Math.round(bassHome() || 24), 24, 48);
  const homeVal = home();
  // Pitch floor: never under the bass octave — C2 keeps degree >= 0 so the
  // pad's left-edge column stays free for played marks.
  const low = Math.max(24, home());
  const high = Math.min(home() + 14, 60);
  // Register memory pulls toward home: octave accents can't drag the line up.
  let anchorReg = homeVal;
  const anchorNow = () => Math.round(0.65 * anchorReg + 0.35 * homeVal);
  const voiced = (pc) => {
    const anchor = anchorNow();
    let best = null;
    for (let m = low; m <= high; m += 1) {
      if (mod12(m) !== pc) continue;
      const dist = Math.abs(m - anchor);
      if (!best || dist < best.dist) best = { midi: m, dist };
    }
    return best?.midi ?? homeVal;
  };
  const pcForRole = (role, chord) => {
    switch (role) {
      case 'root':
        return chord.rootPc;
      case 'fifth': {
        const fifth = mod12(chord.rootPc + 7);
        return midiInScale(60 + fifth, root, scale) ? fifth : chord.rootPc;
      }
      case 'octave':
        return lastMidi != null ? mod12(lastMidi) : chord.rootPc;
      default: {
        // Phonk leans on the tense diatonic steps (II/VI) — they are not
        // chord tones, so the timbre picks them outright on a coin flip.
        if (timbre?.tense && rng() < 0.45) {
          const stepsOf = SCALE_STEPS[scale] ?? SCALE_STEPS.major;
          const deg = rng() < 0.5 ? stepsOf[1] ?? 2 : stepsOf[5] ?? 9;
          return mod12((NOTE_INDEX[root] ?? 0) + deg);
        }
        // Chord tones stay inside the session scale — no pentatonic leaks.
        const bag = [];
        for (const pc of chord.tones) {
          if (!midiInScale(60 + pc, root, scale)) continue;
          bag.push(...Array(pc === chord.rootPc ? 2 : 1).fill(pc));
        }
        return bag.length ? bag[Math.floor(rng() * bag.length)] : chord.rootPc;
      }
    }
  };
  // Deterministic pickup into the next span's root: a diatonic step 1–2
  // semitones off the projected root position, on the side the line arrives
  // from; the sounding chord's in-scale fifth is the fallback shape.
  const walkPassMidi = (at) => {
    const nextSpan = (spans || []).find((span) => span.from === at + 2);
    if (!nextSpan) return null;
    const nextRoot = voiced(nextSpan.chord.rootPc);
    const prevMidi = lastMidi;
    const sides = prevMidi != null && prevMidi > nextRoot ? [1, -1] : [-1, 1];
    for (const side of sides) {
      for (const d of [1, 2]) {
        const m = nextRoot + side * d;
        if (m < low || m > high || m === prevMidi || m === nextRoot) continue;
        if (!midiInScale(m, root, scale)) continue;
        if (prevMidi != null && Math.abs(m - prevMidi) > 5) continue;
        return m;
      }
    }
    const fifth = mod12(chordAt(at).rootPc + 7);
    if (midiInScale(60 + fifth, root, scale)) {
      const fm = voiced(fifth);
      if (fm !== prevMidi && fm !== nextRoot && (prevMidi == null || Math.abs(fm - prevMidi) <= 7)) return fm;
    }
    return null;
  };

  // Pass A: every even anchor slot in order. 'octave' accents read lastMidi
  // but never push anchorReg up — the register keeps gravitating to home.
  const resolvedMidi = new Array(steps).fill(null);
  for (let at = 0; at < steps; at += 1) {
    const role = slots[at];
    if (!role || at % 2 === 1) continue;
    const chord = chordAt(at);
    let midi = null;
    if (role === 'walk_pass') {
      midi = walkPassMidi(at);
    } else if (role === 'octave') {
      if (lastMidi != null) {
        const shifted = lastMidi + (lastMidi <= homeVal + 2 ? 12 : -12);
        if (shifted >= low && shifted <= high) midi = shifted;
      }
      if (midi == null) {
        const fifth = mod12(chord.rootPc + 7);
        const fm = midiInScale(60 + fifth, root, scale) ? voiced(fifth) : voiced(chord.rootPc);
        midi = fm !== lastMidi ? fm : voiced(chord.rootPc);
      }
    } else {
      midi = voiced(pcForRole(role, chord));
    }
    if (midi == null) continue;
    resolvedMidi[at] = midi;
    lastMidi = midi;
    if (role !== 'octave') anchorReg = midi;
  }

  // Pass B: odd-16th approaches aim at the FINAL midi of the next resolved
  // anchor — one resolution per note, so no target can drift mid-flight.
  const anchorSteps = [];
  for (let s = 0; s < steps; s += 1) {
    if (resolvedMidi[s] != null) anchorSteps.push(s);
  }
  for (let at = 1; at < steps; at += 2) {
    if (slots[at] !== 'approach') continue;
    let prevAt = null;
    let nextAt = null;
    for (const s of anchorSteps) {
      if (s < at) prevAt = s;
      else { nextAt = s; break; }
    }
    if (nextAt == null) nextAt = anchorSteps[0]; // loops back into beat 1
    const prevMidi = prevAt != null ? resolvedMidi[prevAt] : resolvedMidi[anchorSteps.at(-1)];
    const target = resolvedMidi[nextAt];
    // Aim from the side the line is coming from — never chromatic.
    const sides = prevMidi > target ? [1, -1] : [-1, 1];
    let midi = null;
    for (const side of sides) {
      for (const d of [1, 2]) {
        const m = target + side * d;
        if (m < low || m > high || m === prevMidi || m === target) continue;
        if (!midiInScale(m, root, scale)) continue;
        midi = m;
        break;
      }
      if (midi != null) break;
    }
    if (midi != null) resolvedMidi[at] = midi;
  }

  /* Per-bar floor: every bar sounds at least once — a thin mask or an
   * empty kit can never leave dead bars behind. On a nearly-empty line
   * (chill style or no drums) the injected bars also get a soft V/octave
   * turn at the end of the 2nd and 4th bars. */
  const chillOut = !drums || profile.style === 'chill';
  for (let b = 0; b < bars; b += 1) {
    let count = 0;
    for (let s = b * BAR; s < b * BAR + BAR; s += 1) if (resolvedMidi[s] != null) count += 1;
    if (count === 0) {
      resolvedMidi[b * BAR] = voiced(chordAt(b * BAR).rootPc);
      count = 1;
    }
    if (chillOut && count <= 1 && b % 2 === 1) {
      const s = b * BAR + BAR - 4;
      if (resolvedMidi[s] == null) {
        const fifth = mod12(chordAt(s).rootPc + 7);
        resolvedMidi[s] = midiInScale(60 + fifth, root, scale)
          ? voiced(fifth)
          : clamp(resolvedMidi[b * BAR] + 12, low, high);
      }
    }
  }

  // Duration caps breathe with the style and stretch with heavyBass — long
  // fat sustains on trap/drill — while never crossing the next attack.
  const capScale = profile ? (0.45 + 0.75 * (p.sustainCap ?? 0.7)) * (1 - 0.5 * (p.staccato ?? 0)) : 1;
  const durMul = timbre?.durMul ?? 1;
  const durMax = timbre?.durMax ?? Infinity;
  const qBase = 6 + 4 * heavy;
  const offBase = 3 + 5 * heavy;

  const events = [];
  for (let at = 0; at < steps; at += 1) {
    const midi = resolvedMidi[at];
    if (midi == null) continue;
    let dist = 1;
    while (dist <= steps && resolvedMidi[(at + dist) % steps] == null) dist += 1;
    const cap = at % 2 === 1 ? 1 : Math.max(1, Math.round((at % 4 === 0 ? qBase : offBase) * capScale * durMul));
    const duration = Math.max(1, Math.min(dist, cap, durMax));
    events.push({
      step: at,
      midi,
      duration,
      y: at % 4 === 0 ? 0.9 : 0.55,
    });
  }

  /* Drill slides: lift the 2nd/4th bar-end accents a fifth→octave or a
   * plain octave above the previous note, then stitch the pair shut —
   * `duration = next.step - step` — so the 808's legato path glides
   * instead of retriggering the pitch drop. Anchors (bar lines and chord
   * turns) always keep a ≥1-step gap so their fresh attack keeps its drop. */
  if (timbre?.slides && events.length > 1) {
    const anchors = new Set([0]);
    for (const span of spans || []) {
      if (span.from > 0 && span.from < steps) anchors.add(span.from);
    }
    for (let s = 0; s < steps; s += BAR) anchors.add(s);
    for (let i = 1; i < events.length; i += 1) {
      const ev = events[i];
      if (Math.floor(ev.step / BAR) % 2 !== 1 || ![10, 12, 14].includes(ev.step % BAR)) continue;
      const prev = events[i - 1];
      if (prev.step === ev.step) continue;
      const next = events[i + 1];
      // Adjacent to an anchor the required gap can't exist — skip the slide.
      if (next && anchors.has(next.step) && ev.step + 1 >= next.step) continue;
      const octave = prev.midi + 12 <= high ? prev.midi + 12 : null;
      const fifth = prev.midi + 7 <= high && midiInScale(prev.midi + 7, root, scale) ? prev.midi + 7 : null;
      let via = null;
      let target = octave;
      if (rng() < 0.45 && fifth != null) {
        via = octave != null ? fifth : null;
        target = octave ?? fifth;
      }
      if (target == null || target === prev.midi) continue;
      if (via != null && ev.step - prev.step >= 2) {
        events.splice(i, 0, { step: ev.step - 1, midi: via, duration: 1, y: 0.55 });
        prev.duration = ev.step - 1 - prev.step;
        i += 1;
      } else {
        prev.duration = ev.step - prev.step;
      }
      ev.midi = target;
      ev.y = 0.9;
      if (next && anchors.has(next.step)) {
        ev.duration = Math.max(1, Math.min(ev.duration, next.step - ev.step - 1));
      }
    }
    /* The signature re-attack: whatever sits right before an anchor must
     * leave a ≥1-step hole so the bar turn / chord change re-fires the
     * voice instead of gliding over it. This is also the line's guaranteed
     * gap — drill never sustains wall-to-wall. */
    for (const anchor of anchors) {
      const limit = anchor === 0 ? steps : anchor;
      let prev = null;
      for (const ev of events) {
        if (ev.step < limit) prev = ev;
        else break;
      }
      if (prev && prev.step < limit - 1 && prev.step + prev.duration >= limit) {
        prev.duration = limit - 1 - prev.step;
      }
    }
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
    value: { style: profile?.style ?? 'free', variant, instrument, bassPreset, params: profile ? p : null },
    enumerable: false,
  });
  return events;
}
