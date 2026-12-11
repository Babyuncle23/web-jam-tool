/**
 * Shared control-slot math for the client throttle (socket.js), the server's
 * volatile-tail (server.js) and the unit tests. The slot decides which pending
 * value a new control replaces — and which queued server tail a reliable packet
 * evicts — so both sides must agree on it bit for bit.
 *
 * 'bpmPreview' aliases to the 'bpm' slot: a reliable { bpm } commit must flush
 * a still-queued volatile { bpmPreview } out of both pipelines, otherwise the
 * stale preview lands after the commit and visibly yanks the tempo back.
 */

export const CONTINUOUS_CONTROL_KEYS = new Set([
  'masterFx',
  'effect',
  'level',
  'octave',
  'drumPitch',
  'sampleTune',
  'bpmPreview',
]);

/** Routing/stamping metadata — present in the payload, never part of a
 * control's identity. `lagMs`/`clientStep` ride every stampable packet:
 * they must not flip a continuous control to reliable nor change its slot. */
export const ROUTING_FIELDS = new Set(['peerId', 'name', 'serverTime', 'clientTime', 'lagMs', 'clientStep']);

/** Preview/commit pairs are different wire keys but one logical slot. */
const SLOT_FIELD_ALIAS = { bpmPreview: 'bpm' };

const slotField = (field) => SLOT_FIELD_ALIAS[field] || field;

/**
 * Coalesce key for a control patch: field names plus the nested target
 * (instrument / effect id / the masterFx field set), so two different sliders
 * never overwrite each other's pending value. Scalar preview fields alias
 * onto their commit slot.
 */
export function controlSlotKey(control) {
  const keys = [];
  for (const [field, value] of Object.entries(control)) {
    if (!value || typeof value !== 'object') {
      keys.push(slotField(field));
      continue;
    }
    const target = value.instrument
      ? `${value.instrument}/${value.id ?? ''}`
      : Object.keys(value).sort().join(',');
    keys.push(`${slotField(field)}:${target}`);
  }
  return keys.join('|');
}

/**
 * Server-side tail slot: sender + payload field shape, so two guests and two
 * different sliders keep independent tails. Routing fields are skipped (the
 * server adds them after the guest sent the payload, so they must not change
 * the slot), and parts sort so field order can't split a slot either.
 */
export function tailSlot(payload) {
  const parts = [];
  for (const [field, value] of Object.entries(payload)) {
    if (ROUTING_FIELDS.has(field)) continue;
    const inner =
      value && typeof value === 'object'
        ? `${value.instrument ?? Object.keys(value).sort().join(',')}${value.id ? `:${value.id}` : ''}`
        : '';
    parts.push(inner ? `${slotField(field)}(${inner})` : slotField(field));
  }
  return parts.sort().join('|');
}
