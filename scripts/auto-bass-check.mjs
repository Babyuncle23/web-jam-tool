/**
 * Pure checks for the algorithmic bass composer: chord detection from the
 * mixed pitch classes of every instrument, chord SPANS across folded
 * recorder loops (a chord change mid-bar is heard, not just per bar), and
 * the generated line — one deterministic roll of real loop notes,
 * diatonic, in register, voiced per span's chord with a root hit planted
 * exactly on every chord boundary.
 */
import assert from 'node:assert/strict';

import { chordAtStep, degreeForMidi, detectChord, generateBassLine, loopChordSpans } from '../src/audio/auto-bass.js';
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

console.log('auto-bass-check: all good');
