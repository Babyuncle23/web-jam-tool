/**
 * Pure checks for the algorithmic bass composer: chord detection from the
 * mixed pitch classes of every instrument, chord SPANS across folded
 * recorder loops (a chord change mid-bar is heard, not just per bar), and
 * the generated line — one deterministic roll of real loop notes,
 * diatonic, in register, voiced per span's chord with a root hit planted
 * exactly on every chord boundary.
 */
import assert from 'node:assert/strict';

import {
  BASS_NOTE_PROFILES,
  PRESET_PARAMS,
  RBF_SIGMA,
  analyzeRhythmProfile,
  chordAtStep,
  degreeForMidi,
  detectChord,
  extractRhythmFeatures,
  generateBassLine,
  loopChordSpans,
} from '../src/audio/auto-bass.js';
import { DRUM_PRESETS, tileCells } from '../src/audio/drums.js';
import { midiInScale, noteNameToMidi, scaleDegreeToMidi } from '../src/audio/synth.js';

const pc = (midi) => ((midi % 12) + 12) % 12;

/* ---------- detectChord ---------- */

const pcs = (...midis) => new Map(midis.map((m) => [pc(m), 1]));

assert.equal(detectChord(new Map()), null, 'silence detects no chord');

// A lone C major triad reads as C.
assert.equal(detectChord(pcs(60, 64, 67))?.rootPc, 0);
assert.equal(detectChord(pcs(60, 64, 67))?.name, 'C Maj');

// A minor triad under the same key reads as Am.
assert.equal(detectChord(pcs(57, 60, 64))?.rootPc, 9);

// Dm7 — four tones, minor seventh.
const dm7 = detectChord(pcs(50, 53, 57, 60));
assert.equal(dm7?.rootPc, 2);
assert.equal(dm7?.name, 'Dm7');

// {C E G A} is honestly ambiguous: C6 vs Am7. A chord-gesture hint decides.
const ambiguous = pcs(60, 64, 67, 69);
assert.equal(detectChord(ambiguous, new Map([[9, 2]]))?.rootPc, 9);
assert.equal(detectChord(ambiguous, new Map([[0, 2]]))?.rootPc, 0);

// Melody over a chord: C triad + a held D — detection still finds C, D is outside weight.
assert.equal(detectChord(pcs(60, 64, 67, 62))?.rootPc, 0);

/* ---------- loopChordSpans ---------- */

const note = (over) => ({ voiceId: 'v', instrument: 'pad', mode: 'single', step: 0, endStep: 8, ...over });
const chordMidis = (rootMidi) => [rootMidi, rootMidi + 4, rootMidi + 7];
const at = (spans, step) => chordAtStep(spans, step);

// Silence in, tonic out — one span covers the whole loop.
{
  const spans = loopChordSpans([], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(spans.length, 1);
  assert.equal(spans[0].chord.rootPc, 0, 'empty loop falls back to the session tonic');
  assert.equal(spans[0].to, 32, 'the tonic span must cover the whole loop');
}

// A C triad held through bar 0; the rest of the loop is empty and inherits it.
{
  const notes = chordMidis(60).map((midi, i) => note({ voiceId: `n${i}`, midi, step: 0, endStep: 16 }));
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 0).rootPc, 0);
  assert.equal(at(spans, 24).rootPc, 0, 'silence inherits the previous chord');
}

// Different chord per bar: C in bar 0, F in bar 1.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 15 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 16, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 4).rootPc, 0);
  assert.equal(at(spans, 20).rootPc, 5, 'bar 2 must hear the F triad');
}

// A chord change INSIDE a bar: C for 8 steps, then F for 8 — the boundary
// lands at step 8, not a bar line.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 7 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 8, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const boundary = spans.find((s) => s.from === 8);
  assert.ok(boundary, 'a mid-bar change must open its own span');
  assert.equal(boundary.chord.rootPc, 5, 'the second half-bar is F');
  assert.equal(at(spans, 4).rootPc, 0, 'the first half-bar stays C');
  assert.equal(spans[0].from, 0);
  assert.equal(spans.at(-1).to, 32, 'spans tile the whole loop');
}

// An off-grid change: chord held steps 6..13 between long Cs — the span
// boundary still lands where the harmony actually moves.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 5 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 6, endStep: 13 })),
    ...chordMidis(60).map((midi, i) => note({ voiceId: `c${i}`, midi, step: 14, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const names = [];
  for (const s of spans) if (names.at(-1) !== s.chord.name) names.push(s.chord.name);
  assert.deepEqual(names.slice(0, 3), ['C Maj', 'F Maj', 'C Maj'], `expected C→F→C, got ${names}`);
  assert.ok(spans[1].from >= 3 && spans[1].from <= 8, `the F span opens near its real start, got ${spans[1].from}`);
}

// Bass never feeds the detector — it is the answer, not the question.
{
  const notes = [note({ instrument: 'bass', midi: 41, step: 0, endStep: 16 })];
  const spans = loopChordSpans([{ notes, steps: 16 }], { steps: 16, root: 'C', scale: 'major' });
  assert.equal(at(spans, 8).rootPc, 0, 'a lone bass note must not drag the harmony to F');
}

// A guest's 1-bar loop folds onto both bars of the host's 2-bar grid.
{
  const notes = chordMidis(65).map((midi, i) => note({ voiceId: `g${i}`, midi, step: 0, endStep: 16 }));
  const spans = loopChordSpans([{ notes, steps: 16 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 4).rootPc, 5);
  assert.equal(at(spans, 24).rootPc, 5, 'the guest bar must fold onto host bar 2');
}

// A held chord right now claims the transport's bar even with an empty loop.
{
  const live = [{ id: 'host:1', instrument: 'pad', midis: chordMidis(60), rootMidi: 60, degree: 0, group: null }];
  const spans = loopChordSpans([], { steps: 32, root: 'C', scale: 'major', live, atStep: 20 });
  assert.equal(at(spans, 24).rootPc, 0, 'the held chord owns the current bar');
  assert.equal(at(spans, 4).rootPc, 0, 'earlier silence inherits backwards');
}

// A recorded chord group names its root through the lowest degree member.
{
  const notes = [0, 2, 4].map((degree, i) => note({ voiceId: `c${i}`, degree, group: 'ch:1', step: 0, endStep: 16 }));
  const spans = loopChordSpans([{ notes, steps: 16 }], { steps: 16, root: 'C', scale: 'major' });
  assert.equal(at(spans, 8).rootPc, 0);
}

/* ---------- degreeForMidi ---------- */

assert.equal(degreeForMidi(24, 'C', 1, 'major'), 0);
assert.equal(degreeForMidi(36, 'C', 1, 'major'), 7);
assert.equal(degreeForMidi(26, 'C', 1, 'major'), 1);
assert.equal(degreeForMidi(31, 'C', 1, 'minor'), 4);

/* ---------- generateBassLine ---------- */

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midiOf = (event, root = 'C', octave = 1, scale = 'major') =>
  scaleDegreeToMidi(noteNameToMidi(root, octave), scale, event.degree);

// One roll over a C-major loop: real grid notes, diatonic, in bass register.
{
  const spans = loopChordSpans(
    [{ notes: chordMidis(60).map((midi, i) => note({ voiceId: `n${i}`, midi, step: 0, endStep: 32 })), steps: 32 }],
    { steps: 32, root: 'C', scale: 'major' },
  );
  const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(7) });
  assert.ok(line.length >= 8, `expected a moving line, got ${line.length} notes`);
  assert.ok(line.every((e) => Number.isInteger(e.step) && e.step >= 0 && e.step < 32));
  assert.ok(line.every((e) => e.duration >= 1), 'zero-length note written');
  assert.ok(line.every((e) => e.x >= 0.04 && e.x <= 0.96), 'x out of pad range');
  const midis = line.map((e) => midiOf(e));
  assert.ok(midis.every((m) => midiInScale(m, 'C', 'major')), `out-of-scale midi in ${midis}`);
  assert.ok(midis.every((m) => m >= 19 && m <= 60), `register breached: ${midis}`);
  assert.equal(pc(midis[0]), 0, 'the line must anchor the chord root on beat 1');
  // One groove repeated: both bars share the same rhythm mask.
  const bar0 = new Set(line.filter((e) => e.step < 16).map((e) => e.step));
  const bar1 = new Set(line.filter((e) => e.step >= 16).map((e) => e.step - 16));
  assert.deepEqual([...bar1].sort(), [...bar0].sort(), 'the groove must repeat, not wander');
}

// The same roll twice is identical — the random is thrown once, then fixed.
{
  const a = generateBassLine({ bars: 2, spans: [], root: 'C', scale: 'major', rng: mulberry32(11) });
  const b = generateBassLine({ bars: 2, spans: [], root: 'C', scale: 'major', rng: mulberry32(11) });
  assert.deepEqual(a, b, 'same seed must give the same line');
}

// Re-voicing: bar 2's F chord gets an F where bar 1 had a C.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 15 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 16, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(3) });
  const at16 = line.find((e) => e.step === 16);
  assert.ok(at16, 'bar 2 needs its beat-1 note');
  assert.equal(pc(midiOf(at16)), 5, `bar 2 should voice F, got pc ${pc(midiOf(at16))}`);
}

// Chord changes drive the rhythm: a mid-bar turn to F at step 8 plants a
// root hit exactly there — the bass marks the change, the groove rides on.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 7 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 8, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  for (const seed of [1, 3, 7, 21, 55]) {
    const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(seed) });
    const hit = line.find((e) => e.step === 8);
    assert.ok(hit, `seed ${seed}: no hit on the step-8 chord change`);
    assert.equal(pc(midiOf(hit)), 5, `seed ${seed}: the boundary hit must be the new root F`);
  }
}

// Deep pass — approach notes must land a scale-step beside the NEXT hit,
// no strip may ring past the following attack, and the floor is C1.
{
  const midisInScale = (m) => midiInScale(m, 'C', 'major');
  for (const seed of [1, 2, 3, 4, 5, 9, 17, 42, 77, 123]) {
    const spans = loopChordSpans(
      [
        {
          notes: [
            ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 15 })),
            ...[62, 65, 69].map((midi, i) => note({ voiceId: `b${i}`, midi, step: 16, endStep: 31 })),
          ],
          steps: 32,
        },
      ],
      { steps: 32, root: 'C', scale: 'major' },
    );
    const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(seed) });
    const midis = line.map((e) => midiOf(e));
    assert.ok(midis.every((m) => m >= 24), `seed ${seed}: note below C1 in ${midis}`);
    assert.ok(midis.every(midisInScale), `seed ${seed}: chromatic note in ${midis}`);
    for (let i = 0; i < line.length; i += 1) {
      const next = line[i + 1];
      if (next) assert.ok(line[i].step + line[i].duration <= next.step, `seed ${seed}: note ${i} overlaps the next hit`);
    }
    // Beat 1 of each bar voices that bar's chord root.
    assert.equal(pc(midis[line.findIndex((e) => e.step === 0)]), at(spans, 0).rootPc, `seed ${seed}: bar 1 root`);
    assert.equal(pc(midis[line.findIndex((e) => e.step === 16)]), at(spans, 16).rootPc, `seed ${seed}: bar 2 root`);
    // An odd-16th note is only ever an approach: it must sit a scale step
    // beside the hit it leads into.
    for (let i = 0; i < line.length - 1; i += 1) {
      if (line[i].step % 2 === 0) continue;
      const gap = Math.abs(midis[i + 1] - midis[i]);
      assert.ok(gap >= 1 && gap <= 2, `seed ${seed}: approach at step ${line[i].step} jumps ${gap} semitones`);
    }
  }
}

// Minor key: generated notes stay inside C minor.
{
  const spans = loopChordSpans(
    [{ notes: [60, 63, 67].map((midi, i) => note({ voiceId: `m${i}`, midi, step: 0, endStep: 32 })), steps: 32 }],
    { steps: 32, root: 'C', scale: 'minor' },
  );
  const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'minor', rng: mulberry32(5) });
  const midis = line.map((e) => scaleDegreeToMidi(noteNameToMidi('C', 1), 'minor', e.degree));
  assert.ok(midis.length > 0);
  assert.ok(midis.every((m) => midiInScale(m, 'C', 'minor')), `out-of-scale midi in ${midis}`);
}

/* ---------- layered harmony ---------- */

const chordLayer = (rootMidi, inst, step, endStep, tag, group = true) =>
  [rootMidi, rootMidi + 4, rootMidi + 7].map((midi, i) =>
    note({ voiceId: `${tag}${i}`, instrument: inst, mode: 'chords', midi, step, endStep, group: group ? `${tag}:g` : null }));

// A busy melody can't drag the chords: pad C→F plus a dense kalimba run
// still reports two clean triads with the boundary exactly at the change.
{
  const notes = [
    ...chordLayer(60, 'pad', 0, 15, 'a'),
    ...chordLayer(65, 'pad', 16, 31, 'b'),
    ...[62, 67, 69, 71, 64, 69, 71, 62, 67, 69, 71, 64, 69, 71, 62, 67].map((midi, i) =>
      note({ voiceId: `k${i}`, instrument: 'kalimba', midi, step: i, endStep: i + 1 })),
    ...[65, 69, 71, 72, 67, 71, 72, 65, 69, 71, 72, 67, 69, 71, 72, 65].map((midi, i) =>
      note({ voiceId: `k2${i}`, instrument: 'kalimba', midi, step: 16 + i, endStep: 17 + i })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(spans.length, 2, `melody blurred the progression: ${JSON.stringify(spans.map((s) => [s.from, s.to, s.chord.name]))}`);
  assert.equal(spans[0].from, 0);
  assert.equal(spans[0].to, 16, 'melody pushed the boundary off its real step');
  assert.equal(spans[0].chord.name, 'C Maj', `melody renamed the triad: ${spans[0].chord.name}`);
  assert.equal(spans[1].from, 16);
  assert.equal(spans[1].chord.name, 'F Maj', `melody renamed the triad: ${spans[1].chord.name}`);
}

// A chordal synth layer outranks a one-note pad drone — no group hint needed.
{
  const notes = [
    ...[57, 60, 64].map((midi, i) => note({ voiceId: `s${i}`, instrument: 'synth', midi, step: 0, endStep: 31 })),
    note({ voiceId: 'dr', instrument: 'pad', midi: 53, step: 0, endStep: 31 }), // F drone
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 8).rootPc, 9, `drone dragged Am into ${at(spans, 8).name}`);
}

// A pure monophonic arpeggio reads I–ii–V–I on half-bar windows — stable
// roots, no per-step flicker, and the change lands on real boundaries.
{
  const arp = [
    ...[60, 64, 67, 64, 60, 64, 67, 64],
    ...[62, 65, 69, 65, 62, 65, 69, 65],
    ...[67, 71, 74, 71, 67, 71, 74, 71],
    ...[60, 64, 67, 64, 60, 64, 67, 64],
  ];
  const notes = arp.map((midi, i) => note({ voiceId: `m${i}`, instrument: 'kalimba', midi, step: i, endStep: i + 1 }));
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.deepEqual(spans.map((s) => s.from), [0, 8, 16, 24], `mono arp flickered: ${JSON.stringify(spans.map((s) => s.from))}`);
  assert.deepEqual(spans.map((s) => s.chord.rootPc), [0, 2, 7, 0], `mono arp roots: ${JSON.stringify(spans.map((s) => s.chord.name))}`);
}

// `audible` mirrors the mix: a muted pad leaves the detector, so the
// kalimba melody alone drives the spans (and a solo'd layer owns them).
{
  const notes = [
    ...chordLayer(60, 'pad', 0, 15, 'a'),
    ...chordLayer(65, 'pad', 16, 31, 'b'),
    ...[62, 67, 69, 71].map((midi, i) => note({ voiceId: `k${i}`, instrument: 'kalimba', midi, step: i * 8, endStep: i * 8 + 7 })),
  ];
  const padOnly = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major', audible: ['pad'] });
  assert.deepEqual(padOnly.map((s) => s.chord.rootPc), [0, 5], 'audible=pad must keep the chord layer only');
  assert.equal(padOnly[0].chord.name, 'C Maj');
  const noPad = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major', audible: ['kalimba'] });
  assert.ok(noPad.every((s) => s.chord.name !== 'C Maj' || s.chord.rootPc !== 0 || noPad.length !== 2),
    'audible=kalimba must drop the pad layer entirely');
}

// Loop playback voices never re-enter the live detector: a recorded
// kalimba hit sounding at tap time can't hijack the bar it plays in —
// while a real held pad chord still claims it.
{
  // A loop: row alone on an empty loop must read as pure silence.
  const hijack = loopChordSpans(
    [{ notes: [], steps: 32 }],
    {
      steps: 32, root: 'C', scale: 'major', atStep: 20,
      live: [{ id: 'loop:host:n', instrument: 'kalimba', midis: [69], rootMidi: 69 }],
    },
  );
  assert.equal(hijack.length, 1);
  assert.equal(hijack[0].chord.rootPc, 0, 'a loop: voice hijacked the live bar');

  // With content recorded, the loop: row must not alter the spans at all.
  const notes = [note({ voiceId: 'n', instrument: 'kalimba', midi: 64, step: 0, endStep: 8 })];
  const base = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major', atStep: 20 });
  const playing = loopChordSpans(
    [{ notes, steps: 32 }],
    {
      steps: 32, root: 'C', scale: 'major', atStep: 20,
      live: [{ id: 'loop:host:n', instrument: 'kalimba', midis: [69], rootMidi: 69 }],
    },
  );
  assert.deepEqual(
    playing.map((s) => [s.from, s.to, s.chord.rootPc]),
    base.map((s) => [s.from, s.to, s.chord.rootPc]),
    'a loop: voice changed the detected harmony',
  );

  const held = loopChordSpans(
    [{ notes, steps: 32 }],
    {
      steps: 32, root: 'C', scale: 'major', atStep: 20,
      live: [{ id: 'probe:chord', instrument: 'pad', midis: [65, 69, 72], rootMidi: 65 }],
    },
  );
  assert.equal(at(held, 24).rootPc, 5, 'a real held chord must still claim the bar');
}

/* ---------- rhythm features & style profile ---------- */

const drumGridOf = (pattern, span, length = 32) => {
  const grid = {};
  for (const track of ['kick', 'snare', 'hat', 'clap', 'openhat', 'tom', 'cowbell', 'rimshot']) {
    const cells = tileCells(pattern?.[track] ?? [], length, span);
    grid[track] = Array.from({ length }, (_, i) => ({ on: cells.has(i), division: cells.get(i) ?? 1 }));
  }
  return grid;
};

// Every feature is normalized and the canonical kits land on their own styles.
{
  for (const preset of Object.values(DRUM_PRESETS)) {
    const grid = drumGridOf(preset.pattern, preset.span);
    const features = extractRhythmFeatures({ grid, steps: 32, bpm: 120 });
    for (const [key, value] of Object.entries(features)) {
      assert.ok(value >= 0 && value <= 1, `preset ${preset.id}: feature ${key} out of range: ${value}`);
    }
    const profile = analyzeRhythmProfile({ grid, steps: 32, bpm: 120 });
    const expected = preset.id === 'clear' ? 'chill' : preset.id;
    assert.equal(profile.style, expected, `preset ${preset.id} read as ${profile.style}`);
  }
}

// Custom beats from scratch classify by feel, not by preset id.
{
  // Dembow/reggaeton: four-on-floor kick under a 3+3+2 snare tresillo.
  const dembow = drumGridOf({ kick: [0, 4, 8, 12], snare: [3, 11], clap: [6, 14], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, 16);
  const dembowProfile = analyzeRhythmProfile({ grid: dembow, steps: 32, bpm: 96 });
  assert.equal(dembowProfile.style, 'dembow', `tresillo beat read as ${dembowProfile.style}`);

  // Edited Four + open hats: still a four-style kit, but the offbeat feel
  // measurably leans toward the offbeat centroid.
  const four = analyzeRhythmProfile({ grid: drumGridOf(DRUM_PRESETS.four.pattern, DRUM_PRESETS.four.span), steps: 32, bpm: 122 });
  const fourOh = analyzeRhythmProfile({
    grid: drumGridOf({ ...DRUM_PRESETS.four.pattern, openhat: [6, 14, 22, 30] }, DRUM_PRESETS.four.span),
    steps: 32, bpm: 122,
  });
  assert.equal(fourOh.style, 'four');
  assert.ok(fourOh.features.off_hat > four.features.off_hat, 'edited open hats must lift the offbeat feature');

  // Boom-bap from scratch: sparse syncopated kick + 2&4 backbeat ≈ break.
  const boomBap = analyzeRhythmProfile({
    grid: drumGridOf({ kick: [0, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, 16),
    steps: 32, bpm: 90,
  });
  assert.equal(boomBap.style, 'break', `boom-bap read as ${boomBap.style}`);

  // Fast 170 bpm grid with 16th ghost work ≈ dnb.
  const fastDnb = analyzeRhythmProfile({
    grid: drumGridOf({ kick: [0], snare: [4, 10], hat: [0, 2, 4, 6, 8, 10, 12, 14], clap: [3, 5, 7, 9, 11, 13, 15] }, 16),
    steps: 32, bpm: 170,
  });
  assert.equal(fastDnb.features.fast_ghost, 1);
  assert.equal(fastDnb.style, 'dnb', `fast ghost beat read as ${fastDnb.style}`);
}

/* ---------- drum-locked generation ---------- */

const lineWithDrums = (drums, rollIndex = 0, seed = 7, spans = null) =>
  generateBassLine({
    bars: 2,
    spans: spans ?? loopChordSpans(
      [{ notes: chordMidis(60).map((midi, i) => note({ voiceId: `n${i}`, midi, step: 0, endStep: 32 })), steps: 32 }],
      { steps: 32, root: 'C', scale: 'major' },
    ),
    bassHome: () => 36,
    root: 'C',
    scale: 'major',
    rng: mulberry32(seed),
    drums,
    rollIndex,
  });

// Hard invariants under the drum path, on every canonical kit.
{
  for (const preset of Object.values(DRUM_PRESETS)) {
    const drums = { grid: drumGridOf(preset.pattern, preset.span), steps: 32, bpm: 120 };
    const line = lineWithDrums(drums);
    assert.ok(line.length >= 1, `preset ${preset.id}: empty line`);
    const midis = line.map((e) => scaleDegreeToMidi(noteNameToMidi('C', 2), 'major', e.degree));
    for (let i = 0; i < line.length; i += 1) {
      const e = line[i];
      assert.ok(midis[i] >= 36, `preset ${preset.id}: note under C2: ${midis[i]}`);
      assert.ok(midiInScale(midis[i], 'C', 'major'), `preset ${preset.id}: out-of-scale ${midis[i]}`);
      assert.ok(e.degree >= 0, `preset ${preset.id}: negative degree ${e.degree}`);
      assert.ok(e.x >= 0.04 && e.x <= 0.96, `preset ${preset.id}: x out of range`);
      const next = line[i + 1];
      if (next) assert.ok(e.step + e.duration <= next.step, `preset ${preset.id}: overlap at step ${e.step}`);
      if (e.step % 2 === 1 && next) {
        const gap = Math.abs(midis[i + 1] - midis[i]);
        assert.ok(gap >= 1 && gap <= 2, `preset ${preset.id}: approach at ${e.step} jumps ${gap} semitones`);
      }
    }
    assert.equal(pc(midis[0]), 0, `preset ${preset.id}: bar 1 must anchor C`);
    assert.ok(line.meta && typeof line.meta.style === 'string' && typeof line.meta.variant === 'string', 'meta missing');
  }
}

// Kick lock: on a four-on-the-floor kit the bass must ride the kick drum.
{
  const drums = { grid: drumGridOf(DRUM_PRESETS.four.pattern, DRUM_PRESETS.four.span), steps: 32, bpm: 122 };
  const kicks = [0, 4, 8, 12, 16, 20, 24, 28];
  let locked = 0;
  for (const seed of [1, 3, 7, 21, 55]) {
    const hits = new Set(lineWithDrums(drums, 0, seed).map((e) => e.step));
    locked = Math.max(locked, kicks.filter((s) => hits.has(s)).length);
  }
  assert.ok(locked >= 7, `kick lock too loose: best ${locked}/8`);
}

// The deck cycles five variants then wraps; same seed + index repeats.
{
  const drums = { grid: drumGridOf(DRUM_PRESETS.break.pattern, DRUM_PRESETS.break.span), steps: 32, bpm: 92 };
  const variants = [0, 1, 2, 3, 4].map((i) => lineWithDrums(drums, i).meta.variant);
  assert.deepEqual(variants, ['root', 'bounce', 'walk', 'sync', 'deep']);
  assert.equal(lineWithDrums(drums, 5).meta.variant, 'root', 'deck must wrap after 5 rolls');
  const masks = [0, 1, 2, 3, 4].map((i) => lineWithDrums(drums, i).map((e) => e.step).join(','));
  assert.ok(new Set(masks).size >= 3, `variants too similar: ${JSON.stringify(masks)}`);
  assert.deepEqual(lineWithDrums(drums, 2, 42), lineWithDrums(drums, 2, 42), 'same seed + index must repeat');
  assert.ok(!Object.keys(lineWithDrums(drums)).includes('meta'), 'meta must stay non-enumerable');
  assert.equal(typeof lineWithDrums(drums).meta?.style, 'string');
}

// Mid-bar changes still plant roots exactly at span.from under a live kit.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 7 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 8, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const drums = { grid: drumGridOf(DRUM_PRESETS.jersey.pattern, DRUM_PRESETS.jersey.span), steps: 32, bpm: 140 };
  for (const seed of [1, 3, 7, 21, 55]) {
    const line = lineWithDrums(drums, 0, seed, spans);
    const hit = line.find((e) => e.step === 8);
    assert.ok(hit, `seed ${seed}: no root planted on the step-8 change`);
    assert.equal(pc(scaleDegreeToMidi(noteNameToMidi('C', 2), 'major', hit.degree)), 5, `seed ${seed}: boundary hit must voice F`);
  }
}

// Performance budget: a full drum-aware roll stays far under 5 ms.
{
  const drums = { grid: drumGridOf(DRUM_PRESETS.trap.pattern, DRUM_PRESETS.trap.span), steps: 32, bpm: 140 };
  const t0 = performance.now();
  const n = 40;
  for (let i = 0; i < n; i += 1) lineWithDrums(drums, i % 5, i);
  const per = (performance.now() - t0) / n;
  assert.ok(per < 5, `generateBassLine too slow: ${per.toFixed(2)} ms/call`);
}

/* ---------- V4: heavy 808, calm walk, two-pass voicing ---------- */

const V4_SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const midiOfV4 = (e, scale = 'major') => scaleDegreeToMidi(noteNameToMidi('C', 2), scale, e.degree);
const snareStepsOf = (grid) => new Set([...Array(32).keys()].filter((s) => grid.snare?.[s]?.on || grid.clap?.[s]?.on));
const kickStepsOf = (grid) => new Set([...Array(32).keys()].filter((s) => grid.kick?.[s]?.on));
const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
const maxRunOf = (line) => {
  const set = new Set(line.map((e) => e.step));
  let run = 0;
  let best = 0;
  for (let s = 0; s < 64; s += 1) {
    run = set.has(s) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
};
const lineV4 = (drums, v, seed, spans, scale = 'major') =>
  generateBassLine({ bars: 2, spans, bassHome: () => 36, root: 'C', scale, rng: mulberry32(seed), drums, rollIndex: v });

// C → F → G → C on half-bar spans (chordal windows land at 0, 8, 16, 24).
const spansV4Prog = loopChordSpans(
  [{ notes: [60, 65, 67, 60].flatMap((m, i) => chordLayer(m, 'pad', i * 8, i * 8 + 7, `v4p${i}`)), steps: 32 }],
  { steps: 32, root: 'C', scale: 'major' },
);
assert.deepEqual(spansV4Prog.map((s) => s.from), [0, 8, 16, 24], `prog spans: ${JSON.stringify(spansV4Prog.map((s) => [s.from, s.chord.name]))}`);

// Static Cm — a single chord holds the whole loop.
const spansV4Cm = loopChordSpans(
  [{ notes: [60, 63, 67].map((midi, i) => note({ voiceId: `v4m${i}`, instrument: 'pad', mode: 'chords', midi, step: 0, endStep: 32, group: 'v4cm' })), steps: 32 }],
  { steps: 32, root: 'C', scale: 'minor' },
);
assert.equal(spansV4Cm.length, 1, 'static Cm must be one span');

// Trap & drill: sparse, sustained 808 lines and a snare the bass never fights.
{
  for (const kitId of ['trap', 'drill']) {
    const preset = DRUM_PRESETS[kitId];
    const grid = drumGridOf(preset.pattern, preset.span);
    const drums = { grid, steps: 32, bpm: kitId === 'drill' ? 142 : 140 };
    const snareSteps = snareStepsOf(grid);
    const kickSteps = kickStepsOf(grid);
    const vName = ['root', 'bounce', 'walk', 'sync', 'deep'];
    for (let v = 0; v < 5; v += 1) {
      const dursStatic = [];
      const dursProg = [];
      for (const seed of V4_SEEDS) {
        const lineS = lineV4(drums, v, seed, spansV4Cm, 'minor');
        assert.ok(lineS.length >= 1 && lineS.length <= 10, `${kitId} ${vName[v]} s${seed} static: ${lineS.length} notes`);
        dursStatic.push(mean(lineS.map((e) => e.duration)));
        for (const e of lineS) assert.ok(!snareSteps.has(e.step % 32), `${kitId} ${vName[v]} s${seed} static: snare hit at ${e.step}`);
        const lineP = lineV4(drums, v, seed, spansV4Prog);
        assert.ok(lineP.length >= 1 && lineP.length <= 12, `${kitId} ${vName[v]} s${seed} prog: ${lineP.length} notes`);
        dursProg.push(mean(lineP.map((e) => e.duration)));
        for (const e of lineP) {
          assert.ok(!snareSteps.has(e.step % 32) || [0, 8, 16, 24].includes(e.step), `${kitId} ${vName[v]} s${seed} prog: snare hit at ${e.step}`);
        }
      }
      const needStatic = v === 0 || v === 4 ? 5.0 : 4.5;
      const needProg = v === 0 || v === 4 ? 4.0 : 3.5;
      assert.ok(mean(dursStatic) >= needStatic, `${kitId} ${vName[v]}: static mean dur ${mean(dursStatic).toFixed(2)} < ${needStatic}`);
      assert.ok(mean(dursProg) >= needProg, `${kitId} ${vName[v]}: prog mean dur ${mean(dursProg).toFixed(2)} < ${needProg}`);
    }
    // r0 roots ride the kick: >=75% of the line sits on kick positions.
    let onKick = 0;
    let total = 0;
    for (const seed of V4_SEEDS) {
      const line = lineV4(drums, 0, seed, spansV4Cm, 'minor');
      onKick += line.filter((e) => kickSteps.has(e.step % 32)).length;
      total += line.length;
    }
    assert.ok(onKick / total >= 0.75, `${kitId} root: kick share ${(onKick / total).toFixed(2)} < 0.75`);
  }
}

// Walk stays calm on every kit: no 16th runs, <=3 odd notes per 2 bars, on
// slow half-bar changes and on fast 4-step spans alike.
{
  const spansV4Fast = loopChordSpans(
    [{ notes: [60, 65, 67, 60, 60, 65, 67, 60].flatMap((m, i) => chordLayer(m, 'pad', i * 4, i * 4 + 3, `v4f${i}`)), steps: 32 }],
    { steps: 32, root: 'C', scale: 'major' },
  );
  for (const preset of Object.values(DRUM_PRESETS)) {
    const grid = drumGridOf(preset.pattern, preset.span);
    const drums = { grid, steps: 32, bpm: 120 };
    for (const spans of [spansV4Prog, spansV4Fast]) {
      for (const seed of V4_SEEDS.slice(0, 10)) {
        const line = lineV4(drums, 2, seed, spans);
        const odd = line.filter((e) => e.step % 2 === 1).length;
        assert.ok(odd <= 3, `${preset.id} walk s${seed}: ${odd} odd-16 notes`);
        assert.ok(maxRunOf(line) <= 3, `${preset.id} walk s${seed}: run ${maxRunOf(line)}`);
      }
    }
  }
}

// Every odd-16th approach leads into the next anchor's FINAL midi: a scale
// step beside it, never a same-height fake, never a leap.
{
  for (const preset of Object.values(DRUM_PRESETS)) {
    const grid = drumGridOf(preset.pattern, preset.span);
    const drums = { grid, steps: 32, bpm: 120 };
    for (let v = 0; v < 5; v += 1) {
      for (const seed of V4_SEEDS.slice(0, 10)) {
        const line = lineV4(drums, v, seed, spansV4Prog);
        const midis = line.map((e) => midiOfV4(e));
        for (let i = 0; i < line.length; i += 1) {
          if (line[i].step % 2 !== 1) continue;
          const nextMidi = midis[(i + 1) % midis.length];
          const gap = Math.abs(nextMidi - midis[i]);
          assert.ok(gap >= 1 && gap <= 2, `${preset.id} v${v} s${seed}: approach at ${line[i].step} leaps ${gap}`);
          assert.ok(midis[i] !== midis[i - 1], `${preset.id} v${v} s${seed}: fake approach at ${line[i].step}`);
          assert.ok(midiInScale(midis[i], 'C', 'major'), `${preset.id} v${v} s${seed}: approach ${midis[i]} out of scale`);
        }
      }
    }
  }
}

// walk_pass: an 8th pickup lands two steps before the change, a diatonic
// step beside the incoming root. Kits where step 14 is structurally free.
{
  const spansCF = loopChordSpans(
    [{ notes: [
      ...[60, 64, 67].map((midi, i) => note({ voiceId: `cfa${i}`, instrument: 'pad', mode: 'chords', midi, step: 0, endStep: 15, group: 'cfa' })),
      ...[65, 69, 72].map((midi, i) => note({ voiceId: `cfb${i}`, instrument: 'pad', mode: 'chords', midi, step: 16, endStep: 31, group: 'cfb' })),
    ], steps: 32 }],
    { steps: 32, root: 'C', scale: 'major' },
  );
  assert.deepEqual(spansCF.map((s) => s.from), [0, 16]);
  for (const kitId of ['four', 'break', 'jersey', 'trap', 'drill', 'dnb']) {
    const preset = DRUM_PRESETS[kitId];
    const grid = drumGridOf(preset.pattern, preset.span);
    const drums = { grid, steps: 32, bpm: 120 };
    for (const seed of V4_SEEDS.slice(0, 10)) {
      const line = lineV4(drums, 2, seed, spansCF);
      const wp = line.find((e) => e.step === 14);
      const bd = line.find((e) => e.step === 16);
      assert.ok(wp, `${kitId} s${seed}: no walk_pass at 14`);
      assert.ok(bd, `${kitId} s${seed}: no boundary root at 16`);
      const gap = Math.abs(midiOfV4(wp) - midiOfV4(bd));
      assert.ok(gap >= 1 && gap <= 2, `${kitId} s${seed}: walk_pass ${midiOfV4(wp)} vs root ${midiOfV4(bd)}`);
    }
  }
}

// Pentatonic purity: chord tones that sit outside the scale never reach the
// line — on Em no fifth-B may leak (it used to land as a quantised C).
{
  const dirtySpans = [
    { from: 0, to: 16, chord: { rootPc: 0, tones: new Set([0, 4, 5, 7]), name: 'Cadd4', pcs: new Map() } },
    { from: 16, to: 32, chord: { rootPc: 4, tones: new Set([4, 7, 11]), name: 'Em', pcs: new Map() } },
  ];
  for (const preset of Object.values(DRUM_PRESETS)) {
    const grid = drumGridOf(preset.pattern, preset.span);
    const drums = { grid, steps: 32, bpm: 120 };
    for (let v = 0; v < 5; v += 1) {
      for (const seed of V4_SEEDS.slice(0, 10)) {
        const line = lineV4(drums, v, seed, dirtySpans, 'pentatonic');
        for (const e of line) {
          const m = scaleDegreeToMidi(noteNameToMidi('C', 2), 'pentatonic', e.degree);
          assert.ok(midiInScale(m, 'C', 'pentatonic'), `${preset.id} v${v} s${seed}: out-of-scale ${m}`);
          if (e.step >= 16) assert.notEqual(pc(m), 0, `${preset.id} v${v} s${seed}: leaked tone resolves as C on Em`);
        }
      }
    }
  }
}

// Register gravity: no octave creep — the tonic span lands home.
{
  let landed = 0;
  let tries = 0;
  let hiShare = 0;
  let total = 0;
  let maxSeen = 0;
  for (const preset of Object.values(DRUM_PRESETS)) {
    const grid = drumGridOf(preset.pattern, preset.span);
    const drums = { grid, steps: 32, bpm: 120 };
    for (const v of [0, 2]) {
      for (const seed of V4_SEEDS) {
        const line = lineV4(drums, v, seed, spansV4Prog);
        const at24 = line.find((e) => e.step === 24);
        assert.ok(at24, `${preset.id} v${v} s${seed}: missing step-24 anchor`);
        tries += 1;
        if (midiOfV4(at24) === 36) landed += 1;
        for (const e of line) {
          const m = midiOfV4(e);
          maxSeen = Math.max(maxSeen, m);
          total += 1;
          if (m >= 46) hiShare += 1;
        }
      }
    }
  }
  assert.ok(maxSeen <= 50, `register breached home+14: ${maxSeen}`);
  assert.ok(landed / tries >= 0.9, `tonic span lands C2 in ${landed}/${tries} < 90%`);
  assert.ok(hiShare / total < 0.25, `high-register share ${(100 * hiShare / total).toFixed(0)}% >= 25%`);
}

// heavyBass stays a continuous RBF parameter for custom beats, and the deck
// still gives >=3 distinct masks on heavy kits too.
{
  const hybrid = analyzeRhythmProfile({
    grid: drumGridOf({ kick: [0, 10, 16, 26, 30], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], openhat: [20] }, 16),
    steps: 32, bpm: 110,
  });
  assert.ok(hybrid.params.heavyBass > 0 && hybrid.params.heavyBass < 1, `heavyBass not continuous: ${hybrid.params.heavyBass}`);
  for (const kitId of ['trap', 'drill', 'break']) {
    const preset = DRUM_PRESETS[kitId];
    const drums = { grid: drumGridOf(preset.pattern, preset.span), steps: 32, bpm: 120 };
    const masks = [0, 1, 2, 3, 4].map((i) => lineWithDrums(drums, i).map((e) => e.step).join(','));
    assert.ok(new Set(masks).size >= 3, `${kitId}: deck too similar: ${JSON.stringify(masks)}`);
  }
}

/* ---------- Phase 2: per-bar floor, 808 timbres, drum kit ---------- */

assert.equal(RBF_SIGMA, 0.6, 'RBF sigma must stay at the measured 0.60 setting');
assert.deepEqual(Object.keys(BASS_NOTE_PROFILES).sort(), ['classic', 'club', 'drill', 'phonk', 'pluck', 'spinz', 'sub']);
for (const preset of Object.values(DRUM_PRESETS)) {
  assert.ok(PRESET_PARAMS[preset.id], `PRESET_PARAMS missing ${preset.id}`);
}

// No dead bars on any canonical kit at 16/32/64 — including Empty and DnB.
{
  for (const steps of [16, 32, 64]) {
    for (const preset of Object.values(DRUM_PRESETS)) {
      const drums = { grid: drumGridOf(preset.pattern, preset.span, steps), steps, bpm: preset.bpm };
      const line = generateBassLine({
        bars: steps / 16,
        spans: [],
        bassHome: () => 36,
        root: 'C',
        scale: 'major',
        rng: mulberry32(17),
        drums,
        rollIndex: 0,
      });
      for (let bar = 0; bar < steps / 16; bar += 1) {
        const hit = line.some((e) => e.step >= bar * 16 && e.step < (bar + 1) * 16);
        assert.ok(hit, `${preset.id} @${steps}: dead bar ${bar}`);
      }
    }
  }
}

const profileLine = ({ timbre, kitId, seed = 7, rollIndex = 0, steps = 32, drumKit = 'kit1', scale = 'minor' }) => {
  const preset = DRUM_PRESETS[kitId];
  return generateBassLine({
    bars: steps / 16,
    spans: spansV4Cm,
    bassHome: () => 36,
    root: 'C',
    scale,
    rng: mulberry32(seed),
    drums: { grid: drumGridOf(preset.pattern, preset.span, steps), steps, bpm: preset.bpm },
    rollIndex,
    instrument: 'bass',
    bassPreset: timbre,
    drumKit,
  });
};
const profileStats = (timbre, kitId, seeds = V4_SEEDS.slice(0, 12)) => {
  const out = { notes: 0, lines: 0, dur: 0, maxDur: 0, odd: 0, joints: 0, slideJoints: 0, gaps: 0, tense: 0 };
  for (const seed of seeds) {
    const line = profileLine({ timbre, kitId, seed });
    const midis = line.map((e) => midiOfV4(e, 'minor'));
    out.lines += 1;
    out.notes += line.length;
    out.dur += line.reduce((a, e) => a + e.duration, 0);
    out.maxDur = Math.max(out.maxDur, ...line.map((e) => e.duration));
    out.odd += line.filter((e) => e.step % 2 === 1).length;
    out.tense += midis.filter((m) => [2, 8].includes(pc(m))).length;
    for (let i = 0; i + 1 < line.length; i += 1) {
      if (line[i].step + line[i].duration === line[i + 1].step) {
        out.joints += 1;
        if ([10, 12, 14].includes(line[i + 1].step % 16) && [5, 7, 12].includes(midis[i + 1] - midis[i])) out.slideJoints += 1;
      } else {
        out.gaps += 1;
      }
    }
  }
  out.avgNotes = out.notes / out.lines;
  out.avgDur = out.dur / out.notes;
  return out;
};

// Seven bass presets are statistically distinct and match their characters.
{
  const classic = profileStats('classic', 'four');
  const club = profileStats('club', 'house');
  const sub = profileStats('sub', 'drill');
  const spinz = profileStats('spinz', 'trap');
  const drill = profileStats('drill', 'drill');
  const phonk = profileStats('phonk', 'house');
  const pluck = profileStats('pluck', 'house');

  assert.ok(classic.avgNotes >= 4 && classic.avgNotes <= 16, `classic baseline density drifted: ${classic.avgNotes}`);
  assert.ok(club.avgNotes >= 10, `club should be a dense offbeat pump: ${club.avgNotes}`);
  assert.ok(club.maxDur <= 4, `club duration cap broken: ${club.maxDur}`);
  assert.ok(club.avgDur <= 3, `club tails should stay tight: ${club.avgDur}`);
  assert.ok(sub.avgNotes <= 6, `sub too dense: ${sub.avgNotes}`);
  assert.ok(sub.avgDur >= 7, `sub tails too short: ${sub.avgDur}`);
  assert.ok(spinz.avgNotes > sub.avgNotes, `spinz should be busier than sub: ${spinz.avgNotes}`);
  assert.ok(spinz.odd >= 2, `spinz lost syncopated lead-ins: ${spinz.odd}`);
  assert.ok(drill.slideJoints >= 1, `drill made no legato slide joint: ${JSON.stringify(drill)}`);
  assert.ok(drill.gaps >= 1, 'drill needs at least one fresh-attack gap');
  assert.ok(phonk.avgNotes >= 14, `phonk should be a dense drive: ${phonk.avgNotes}`);
  assert.ok(phonk.avgDur <= 4, `phonk tails must stay clipped: ${phonk.avgDur}`);
  assert.ok(phonk.tense >= 2, `phonk lost II/VI tense steps: ${phonk.tense}`);
  assert.ok(pluck.maxDur <= 2, `pluck duration cap broken: ${pluck.maxDur}`);
  assert.ok(pluck.avgNotes >= 10, `pluck should stay syncopated-busy: ${pluck.avgNotes}`);
  assert.ok(sub.avgDur > pluck.avgDur * 3, `sub vs pluck duration signature collapsed: ${sub.avgDur} vs ${pluck.avgDur}`);
}

// Kit 2 measurably retunes the effective profile: club pump up and bass
// tails shorter; fast spinz tails gather too.
{
  const houseGrid = drumGridOf(DRUM_PRESETS.house.pattern, DRUM_PRESETS.house.span, 32);
  const bassK1 = generateBassLine({ bars: 2, spans: spansV4Cm, bassHome: () => 36, root: 'C', scale: 'minor', rng: mulberry32(9), drums: { grid: houseGrid, steps: 32, bpm: 124 }, instrument: 'bass', drumKit: 'kit1' });
  const bassK2 = generateBassLine({ bars: 2, spans: spansV4Cm, bassHome: () => 36, root: 'C', scale: 'minor', rng: mulberry32(9), drums: { grid: houseGrid, steps: 32, bpm: 124 }, instrument: 'bass', drumKit: 'kit2' });
  assert.ok(bassK2.meta.params.offbeatPump >= Math.min(1, bassK1.meta.params.offbeatPump + 0.12) - 1e-9,
    `kit2 did not lift offbeatPump: ${bassK1.meta.params.offbeatPump} -> ${bassK2.meta.params.offbeatPump}`);
  assert.ok(bassK2.meta.params.sustainCap <= bassK1.meta.params.sustainCap - 0.08 + 1e-9,
    `kit2 did not shorten bass sustainCap: ${bassK1.meta.params.sustainCap} -> ${bassK2.meta.params.sustainCap}`);

  const spinzK1 = profileLine({ timbre: 'spinz', kitId: 'trap', seed: 9, drumKit: 'kit1' });
  const spinzK2 = profileLine({ timbre: 'spinz', kitId: 'trap', seed: 9, drumKit: 'kit2' });
  assert.ok(spinzK2.meta.params.sustainCap <= spinzK1.meta.params.sustainCap - 0.08 + 1e-9,
    `fast spinz kit2 tail did not gather: ${spinzK1.meta.params.sustainCap} -> ${spinzK2.meta.params.sustainCap}`);
}

console.log('auto-bass-check: all good');
