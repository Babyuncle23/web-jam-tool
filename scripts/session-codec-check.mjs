/**
 * Pure checks for the session codec: encode/decode round-trip on the compact
 * doc, the #jam=v1. deflate-raw URL path, saved:N player renaming, sparse
 * drum cells, and the hostile-input guards. No browser, no audio context.
 */
import assert from 'node:assert/strict';

import {
  encodeSession,
  decodeSession,
  sanitizeSnapshot,
  encodeJamUrl,
  decodeJamUrl,
  jamTitle,
  CodecError,
  SESSION_VERSION,
} from '../src/state/session-codec.js';
import { defaultOctaves, SCALE_LABELS } from '../src/audio/synth.js';
import { defaultFxState, defaultLevels } from '../src/audio/effects.js';
import { defaultSampleParams, SAMPLE_BANK } from '../src/audio/sampler.js';
import { TRACKS } from '../src/audio/drums.js';

const on = (voiceId, step, extra = {}) => ({
  voiceId,
  step,
  type: 'on',
  x: 0.5,
  y: 0.6,
  mode: 'single',
  instrument: 'pad',
  direction: 'down',
  degree: 0,
  ...extra,
});
const up = (voiceId, step, extra = {}) => ({
  voiceId,
  step,
  type: 'up',
  x: 0.5,
  y: 0.6,
  mode: 'single',
  instrument: 'pad',
  direction: 'up',
  degree: 0,
  ...extra,
});

/** A session with one of everything worth keeping. */
function fixture({ noteSteps = 32 } = {}) {
  const drums = Object.fromEntries(TRACKS.map((track) => [track.id, Array.from({ length: noteSteps }, () => ({ on: false, division: 1 }))]));
  drums.kick[0] = { on: true, division: 1 };
  drums.kick[8] = { on: true, division: 3 }; // triplet cell
  drums.snare[4] = { on: true, division: 1 };
  return {
    bpm: 128,
    root: 'E',
    scale: 'minor',
    noteSteps,
    drumSteps: noteSteps,
    drumPreset: 'break',
    drumRepeat: 2,
    drumPitch: -3,
    octaves: { ...defaultOctaves(), pad: 4, bass: 2 },
    levels: { ...defaultLevels(), pad: 0.8 },
    effects: { ...defaultFxState(), pad: { ...defaultFxState().pad, reverb: 0.7 } },
    mute: { pad: false, bass: false, organ: false, kalimba: false, synth: false, '808': false, drums: true },
    solo: { pad: false, bass: true, organ: false, kalimba: false, synth: false, '808': false, drums: false },
    masterFx: { division: '8n', cutoff: 0.6, hipass: 0.2, grit: 0.3, wah: 0.1, hold: true, volume: 0.9 },
    sampleParams: { ...defaultSampleParams(), [SAMPLE_BANK[0].id]: { pitch: -2, stretch: 1.2, volume: 0.9 } },
    drums,
    players: [
      {
        playerId: 'host',
        events: [
          on('a#1', 4),
          up('a#1', 6),
          on('b#1', 8, { mode: 'chords', group: 'b#1@1', degree: 2 }),
          up('b#1', 10, { mode: 'chords', group: 'b#1@1', degree: 2 }),
          on('hit:host:0', 12, { instrument: 'sampler', sample: SAMPLE_BANK[0].id }),
          up('hit:host:0', 12, { instrument: 'sampler', sample: SAMPLE_BANK[0].id, frac: 0.5 }),
        ],
      },
      {
        playerId: 'peer-socket-9x',
        events: [on('c#1', 2, { instrument: 'bass', degree: 4, midi: 40 }), up('c#1', 5, { instrument: 'bass', degree: 4, midi: 40 })],
      },
      { playerId: 'empty-player', events: [] },
    ],
    autoIds: { bass: ['a#1', 'b#2'], '808': ['e#3'] },
  };
}

// ---------- round-trip: doc -> decode -> sanitize agrees ----------
{
  const snap = fixture();
  const doc = encodeSession(snap);
  assert.equal(doc.v, SESSION_VERSION);
  const decoded = decodeSession(JSON.stringify(doc));

  assert.equal(decoded.bpm, 128);
  assert.equal(decoded.root, 'E');
  assert.equal(decoded.scale, 'minor');
  assert.equal(decoded.noteSteps, 32);
  assert.equal(decoded.drumSteps, 32);
  assert.equal(decoded.drumPreset, 'break');
  assert.equal(decoded.drumRepeat, 2);
  assert.equal(decoded.drumPitch, -3);
  assert.equal(decoded.octaves.pad, 4);
  assert.equal(decoded.levels.pad, 0.8);
  assert.equal(decoded.effects.pad.reverb, 0.7);
  assert.equal(decoded.mute.drums, true);
  assert.equal(decoded.solo.bass, true);
  assert.equal(decoded.masterFx.cutoff, 0.6);
  assert.equal(decoded.masterFx.division, '8n');
  assert.equal(decoded.masterFx.volume, 0.9);
  // A held stutter never survives a save — the finger is gone.
  assert.equal(decoded.masterFx.hold, false, 'masterFx.hold is dropped');
  assert.equal(decoded.sampleParams[SAMPLE_BANK[0].id].pitch, -2);
  assert.equal(decoded.sampleParams[SAMPLE_BANK[0].id].stretch, 1.2);

  // Sparse drum cells: 1-indexed, negative = triplet.
  assert.deepEqual(doc.drums.kick, [1, -9]);
  assert.deepEqual(doc.drums.snare, [5]);
  assert.equal(decoded.drums.kick[8].division, 3, 'triplet cell restored');
  assert.equal(decoded.drums.kick[0].on, true);
  assert.equal(decoded.drums.kick[1].on, false);

  // Players: 'host' keeps its id; a live peer becomes saved:1; an empty
  // track never reaches the doc.
  assert.equal(Object.keys(doc.players).length, 2);
  assert.ok(doc.players['saved:1'], 'peer renamed saved:1');
  const host = decoded.players.find((player) => player.playerId === 'host');
  const saved = decoded.players.find((player) => player.playerId === 'saved:1');
  assert.equal(host.events.length, 6);
  assert.equal(saved.events.length, 2);
  assert.equal(saved.events[0].instrument, 'bass');
  assert.equal(saved.events[0].midi, 40);
  const chord = host.events.find((event) => event.group);
  assert.equal(chord.group, 'b#1@1', 'chord group survives');
  const gate = host.events.find((event) => event.frac !== undefined);
  assert.equal(gate.frac, 0.5, 'gate frac survives');
  assert.equal(gate.sample, SAMPLE_BANK[0].id, 'sample id survives');
  assert.deepEqual(doc.autoIds, { bass: ['a#1', 'b#2'], '808': ['e#3'] });
  assert.equal(doc.autoBassIds, undefined, 'new sessions write autoIds, not the legacy flat key');
  assert.deepEqual(decoded.autoIds, { bass: ['a#1', 'b#2'], '808': ['e#3'] });
  assert.deepEqual(decoded.autoBassIds, []);
}

// ---------- defaults are skipped on the wire ----------
{
  const snap = sanitizeSnapshot({});
  const doc = encodeSession(snap);
  assert.equal(doc.octaves, undefined);
  assert.equal(doc.levels, undefined);
  assert.equal(doc.effects, undefined);
  assert.equal(doc.sampleParams, undefined);
  assert.equal(doc.players, undefined);
  assert.equal(doc.drums, undefined);
  assert.equal(doc.mute, undefined);
  assert.equal(doc.solo, undefined);
  assert.equal(doc.masterFx, undefined);
  assert.equal(doc.autoBassIds, undefined);
  assert.equal(doc.autoIds, undefined);
  const back = decodeSession(JSON.stringify(doc));
  assert.deepEqual(back.octaves, snap.octaves);
  assert.equal(back.bpm, snap.bpm);
}

// ---------- legacy flat autoBassIds still decodes for old docs ----------
{
  const old = decodeSession(JSON.stringify({ v: 1, autoBassIds: ['old#1', 'old#2'] }));
  assert.deepEqual(old.autoBassIds, ['old#1', 'old#2']);
  assert.deepEqual(old.autoIds, { bass: [], '808': [] });
}

// ---------- solo wins over mute on load ----------
{
  // A legacy doc can carry both flags — sanitize resolves solo-wins so the
  // voice actually plays.
  const dirty = decodeSession(JSON.stringify({ v: 1, mute: { pad: true, bass: true }, solo: { pad: true } }));
  assert.equal(dirty.solo.pad, true);
  assert.equal(dirty.mute.pad, false, 'solo wins over a stale mute flag');
  assert.equal(dirty.mute.bass, true, 'unsoloed mute survives');
}

// ---------- 4-bar (64-step) loop round-trip ----------
{
  const snap = fixture({ noteSteps: 64 });
  snap.players[0].events.push(on('d#1', 60), up('d#1', 63));
  const decoded = decodeSession(JSON.stringify(encodeSession(snap)));
  assert.equal(decoded.noteSteps, 64);
  const host = decoded.players.find((player) => player.playerId === 'host');
  assert.ok(host.events.some((event) => event.step === 60), 'step 60 survives');
}

// ---------- #jam=v1. URL path ----------
{
  const snap = fixture();
  const payload = await encodeJamUrl(snap);
  assert.ok(payload.startsWith('v1.'));
  const url = `http://127.0.0.1:43117/#jam=${payload}`;
  assert.ok(url.length < 2000, `share URL stays short (${url.length})`);
  const decoded = await decodeJamUrl(`#jam=${payload}`);
  const viaDoc = decodeSession(JSON.stringify(encodeSession(snap)));
  assert.deepEqual(decoded, viaDoc, 'URL decode matches doc decode');
  // Bare-hash and stray-hash forms are "not a jam link" — null, not a throw.
  assert.equal(await decodeJamUrl(''), null);
  assert.equal(await decodeJamUrl('#session=abc'), null);
  assert.equal(await decodeJamUrl('#jam=v2.abc'), null);
  assert.equal(await decodeJamUrl('#jam=v1.!!!'), null);
}

// ---------- hostile inputs ----------
{
  // Corrupt/truncated payloads throw CodecError, never a bare zlib error.
  const payload = await encodeJamUrl(fixture());
  await assert.rejects(() => decodeJamUrl(`#jam=${payload.slice(0, 12)}`), CodecError);
  await assert.rejects(() => decodeJamUrl('#jam=v1.AAAA'), CodecError);

  // A zip bomb is rejected before the buffer is joined.
  const bomb = new Uint8Array(3 * 1024 * 1024);
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  writer.write(bomb).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const packed = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    packed.set(c, off);
    off += c.length;
  }
  const b64 = Buffer.from(packed).toString('base64url');
  await assert.rejects(() => decodeJamUrl(`#jam=v1.${b64}`), (error) => error instanceof CodecError && error.code === 'TOO_BIG');

  // JSON-level guards.
  assert.throws(() => decodeSession('{oops'), (e) => e.code === 'BAD_JSON');
  assert.throws(() => decodeSession(JSON.stringify({ v: 99 })), (e) => e.code === 'BAD_VERSION');
  assert.throws(() => decodeSession('[]'), (e) => e.code === 'BAD_SHAPE');
  assert.throws(() => decodeSession('42'), (e) => e.code === 'BAD_SHAPE');
  assert.throws(() => decodeSession(' '.repeat(520 * 1024)), (e) => e.code === 'TOO_BIG');
  assert.throws(() => sanitizeSnapshot(null), (e) => e.code === 'BAD_SHAPE');

  // Numeric junk clamps instead of propagating.
  const weird = decodeSession(JSON.stringify({ v: 1, bpm: 'fast', root: 'H', scale: 'locrian-ish', noteSteps: 7 }));
  assert.equal(weird.bpm, 120);
  assert.equal(weird.root, 'C');
  assert.equal(weird.scale, 'major');
  assert.equal(weird.noteSteps, 16, '7 steps normalizes to the 1-bar floor');
  assert.equal(decodeSession(JSON.stringify({ v: 1, bpm: NaN === 0 ? 1 : 'x' })).bpm, 120);

  // Prototype-polluting keys are ignored everywhere.
  const dirty = decodeSession(
    JSON.stringify({
      v: 1,
      bpm: 100,
      players: {
        host: { v: ['x'], e: [[0, 1, 0, 0, 0, 0, 0.5, 0.5]] },
        '__proto__': { v: ['p'], e: [[0, 1, 0, 0, 0, 0, 0.5, 0.5]] },
      },
      masterFx: { '__proto__': { hold: true } },
    }),
  );
  assert.equal(dirty.players.length, 1);
  assert.equal(dirty.players[0].playerId, 'host');
  assert.equal({}.polluted, undefined);

  // Unknown ids are filtered: bad instruments, tracks, samples, scales.
  const mixed = decodeSession(
    JSON.stringify({
      v: 1,
      scale: 'dorian',
      drums: { kick: [1], banjo: [1, 2] },
      players: { host: { v: ['x'], e: [[0, 1, 0, 99, 0, 0, 0.5, 0.5], [1, 1, 0, 0, 0, 0, 0.5, 0.5]] } },
    }),
  );
  assert.equal(mixed.scale, 'major', 'unknown scale falls back');
  assert.equal(mixed.drums.banjo, undefined);
  assert.equal(mixed.players[0].events.length, 1, 'bad instrument event dropped');

  // Player/event caps hold.
  const many = { v: 1, players: {} };
  for (let i = 0; i < 40; i += 1) many.players[`saved:${i}`] = { v: ['x'], e: [] };
  assert.equal(decodeSession(JSON.stringify(many)).players.length, 24, 'players capped at 24');
}

// ---------- jamTitle ----------
{
  const snap = fixture();
  assert.equal(jamTitle(snap), `E · ${SCALE_LABELS.minor} · 128 BPM · 2 bars`);
  assert.equal(jamTitle(sanitizeSnapshot({})), `C · ${SCALE_LABELS.major} · 120 BPM · 2 bars`);
}

console.log('session-codec-check: all assertions passed');
