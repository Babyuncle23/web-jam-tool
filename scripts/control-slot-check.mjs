/**
 * Slot-math checks for src/network/control-slot.js — the single module both
 * the client throttle (socket.js) and the server volatile-tail share.
 *
 * The invariant under test: a reliable { bpm } commit must flush a queued
 * volatile { bpmPreview } out of BOTH pipelines, so the slot key of the
 * preview and the commit must be identical on each side.
 */
import assert from 'node:assert/strict';

import { CONTINUOUS_CONTROL_KEYS, ROUTING_FIELDS, controlSlotKey, tailSlot } from '../src/network/control-slot.js';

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
assert.equal(
  tailSlot({ masterFx: { cutoff: 0.4 }, lagMs: 118, clientStep: 45.2 }),
  tailSlot({ masterFx: { cutoff: 0.4 } }),
  'stamp fields (lagMs/clientStep) are stripped from the slot too',
);

/* ---------- stamp fields never flip a continuous control to reliable ---------- */
{
  // Mirror of the server's controller:control classifier — every key must be
  // a continuous control or a routing field for the packet to fly volatile.
  const volatile = (payload) =>
    Object.keys(payload).length > 0 &&
    Object.keys(payload).every((k) => CONTINUOUS_CONTROL_KEYS.has(k) || ROUTING_FIELDS.has(k));
  assert.ok(
    volatile({ masterFx: { cutoff: 0.4 }, lagMs: 118, clientStep: 45.2 }),
    'a continuous control carrying lagMs+clientStep stays volatile',
  );
  assert.ok(volatile({ bpmPreview: 122, lagMs: 90 }), 'bpmPreview + stamp stays volatile');
  assert.ok(!volatile({ sampleHit: 'omg', lagMs: 90, clientStep: 10 }), 'a discrete control stays reliable');
  assert.ok(!volatile({ loop: 'record' }), 'loop toggle stays reliable');
}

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
