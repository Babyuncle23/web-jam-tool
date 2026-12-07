/**
 * Slot-math checks for src/network/control-slot.js — the single module both
 * the client throttle (socket.js) and the server volatile-tail share.
 *
 * The invariant under test: a reliable { bpm } commit must flush a queued
 * volatile { bpmPreview } out of BOTH pipelines, so the slot key of the
 * preview and the commit must be identical on each side.
 */
import assert from 'node:assert/strict';

import { CONTINUOUS_CONTROL_KEYS, controlSlotKey, tailSlot } from '../src/network/control-slot.js';

/* ---------- preview aliases onto the commit slot ---------- */
assert.equal(
  controlSlotKey({ bpmPreview: 122 }),
  controlSlotKey({ bpm: 122 }),
  'client throttle: {bpmPreview} and {bpm} share one slot',
);
assert.equal(
  tailSlot({ bpmPreview: 122 }),
  tailSlot({ bpm: 122 }),
  'server tail: same aliasing',
);
assert.equal(
  controlSlotKey({ bpmPreview: 100 }),
  controlSlotKey({ bpm: 140 }),
  'the slot keys on shape, not value — a commit replaces any preview',
);

/* ---------- volatile classification ---------- */
assert.ok(CONTINUOUS_CONTROL_KEYS.has('bpmPreview'), 'previews ride the lossy lane');
assert.ok(!CONTINUOUS_CONTROL_KEYS.has('bpm'), 'the commit stays reliable');
assert.ok(!CONTINUOUS_CONTROL_KEYS.has('nudge'), 'nudge stays reliable');

/* ---------- nested targets keep their own slots ---------- */
assert.notEqual(
  controlSlotKey({ masterFx: { cutoff: 0.5 } }),
  controlSlotKey({ masterFx: { volume: 0.5 } }),
  'different masterFx fields must not clobber each other',
);
assert.notEqual(
  tailSlot({ masterFx: { cutoff: 0.5 } }),
  tailSlot({ masterFx: { volume: 0.5 } }),
);
assert.notEqual(
  controlSlotKey({ level: { instrument: 'pad', value: 0.5 } }),
  controlSlotKey({ level: { instrument: 'bass', value: 0.5 } }),
  'different instruments keep independent slots',
);

/* ---------- routing metadata never changes the tail slot ---------- */
assert.equal(
  tailSlot({ bpm: 120, peerId: 'abc', serverTime: 1, name: 'x' }),
  tailSlot({ bpm: 120 }),
  'server-added fields are stripped from the slot',
);

/* ---------- payload shape changes the slot ---------- */
assert.notEqual(
  tailSlot({ bpmPreview: 100 }),
  tailSlot({ bpmPreview: 100, masterFx: { cutoff: 0.2 } }),
  'a mixed packet is its own slot',
);
assert.equal(
  tailSlot({ bpm: 120, masterFx: { cutoff: 0.2 } }),
  tailSlot({ masterFx: { cutoff: 0.2 }, bpm: 120 }),
  'field order cannot split a slot',
);

console.log('control-slot: all checks passed');
