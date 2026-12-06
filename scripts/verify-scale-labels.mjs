/**
 * Pure checks for padScaleColumns() — the metadata behind the pad's bottom
 * label rail: roles (root/fifth/step), octave numbers only on roots, sharp
 * roots, octave-slider movement, register clamping and fallbacks.
 * No browser, no audio context — plain Node.
 */
import assert from 'node:assert/strict';

import { NOTE_NAMES, padScaleColumns, scaleDegreeToMidi, noteNameToMidi } from '../src/audio/synth.js';

const col = (list, i) => list[i];

/* ---------- C major, octave 4 (pad default) ---------- */

const cMaj = padScaleColumns('C', 'major', 4);
assert.equal(cMaj.length, 12, 'twelve columns');

assert.equal(col(cMaj, 0).role, 'root');
assert.equal(col(cMaj, 0).label, 'C4', 'first tonic carries the octave number');
assert.equal(col(cMaj, 0).midi, noteNameToMidi('C', 4));

assert.equal(col(cMaj, 4).role, 'fifth', 'degree 4 is the perfect fifth in a 7-step scale');
assert.equal(col(cMaj, 4).label, 'G', 'fifth shows the bare note name');
assert.equal(col(cMaj, 7).role, 'root');
assert.equal(col(cMaj, 7).label, 'C5', 'degree 7 wraps to the next octave tonic');
assert.equal(col(cMaj, 11).role, 'fifth');
assert.equal(col(cMaj, 11).label, 'G');
assert.equal(col(cMaj, 1).role, 'step');
assert.equal(col(cMaj, 1).label, 'D');
assert.equal(col(cMaj, 6).label, 'B');

for (const c of cMaj) {
  assert.equal(/\d/.test(c.label), c.role === 'root', `octave digit only on roots (${c.label})`);
  assert.equal(c.midi, scaleDegreeToMidi(60, 'major', c.degree), 'midi matches the playing mapping');
}

/* ---------- F# minor, octave 4 ---------- */

const fsMin = padScaleColumns('F#', 'minor', 4);
assert.equal(col(fsMin, 0).label, 'F#4', 'sharp tonic keeps its accidental');
assert.equal(col(fsMin, 0).role, 'root');
assert.equal(col(fsMin, 4).label, 'C#', 'fifth of F# minor is C#');
assert.equal(col(fsMin, 4).role, 'fifth');
assert.equal(col(fsMin, 7).label, 'F#5');

/* ---------- C pentatonic, octave 4 ---------- */

const cPent = padScaleColumns('C', 'pentatonic', 4);
for (const i of [0, 5, 10]) assert.equal(col(cPent, i).role, 'root', `pentatonic tonic at column ${i}`);
for (const i of [3, 8]) assert.equal(col(cPent, i).role, 'fifth', `pentatonic fifth at column ${i}`);
assert.equal(col(cPent, 5).label, 'C5');
assert.equal(col(cPent, 10).label, 'C6');

/* ---------- Octave slider + bass register ---------- */

assert.equal(col(padScaleColumns('C', 'major', 5), 0).label, 'C5', 'octave slider bumps the label');
assert.equal(col(padScaleColumns('C', 'major', 2), 0).label, 'C2', 'bass sits two octaves down');

/* ---------- Register clamping and fallbacks ---------- */

assert.equal(col(padScaleColumns('C', 'major', 0), 0).label, 'C1', 'register below 1 clamps to 1');
assert.equal(col(padScaleColumns('C', 'major', 9), 0).label, 'C6', 'register above 6 clamps to 6');
assert.equal(col(padScaleColumns('C', 'major', undefined), 0).label, 'C3', 'missing register falls back to the default octave');
assert.equal(col(padScaleColumns('H', 'major', 4), 0).label, 'C4', 'unknown root falls back to C');
assert.equal(col(padScaleColumns('C', 'dorian', 4), 6).label, 'B', 'unknown scale falls back to major');
assert.equal(col(padScaleColumns('C', 'dorian', 4), 4).role, 'fifth', 'fallback scale keeps the fifth role');

/* ---------- Every label is a real note name ---------- */

for (const scale of ['major', 'minor', 'pentatonic']) {
  for (const root of NOTE_NAMES) {
    for (const c of padScaleColumns(root, scale, 3)) {
      const bare = c.label.replace(/\d+$/, '');
      assert.ok(NOTE_NAMES.includes(bare), `${c.label} is a note name (+octave)`);
    }
  }
}

console.log('verify-scale-labels: all assertions passed');
