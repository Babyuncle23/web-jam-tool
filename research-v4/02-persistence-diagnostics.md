# 02 — Persistence: session codec, jam storage, and why save/load still fails live

> Two files carry the whole persistence layer: `src/state/session-codec.js`
> (snapshot → compact `v1.` JSON, and the deflate-based `#jam=` URL payload)
> and `src/state/jam-storage.js` (IndexedDB `doggojam`: `meta.autosave` +
> 20-slot `jams` library). On `http://127.0.0.1:43117` **all 35 checks of
> `scripts/verify-persistence.mjs` pass** — autosave→Continue, empty-start
> protection, library save/rename/load/delete/cap, `#jam=` link, `.doggo.json`
> round-trip with live guest resync and host undo. Live on the real LAN URL
> (`http://192.168.1.193:43117` — an **insecure context**), storage still
> works; what breaks is the *share/export edge*. §4 has the audit.

## 1. `src/state/session-codec.js` (verbatim, 598 lines)

```js
/**
 * Versioned session snapshot codec — pure JS, no DOM, no Tone.
 * One format drives four features: IndexedDB autosave, the My Jams
 * library, `#jam=v1.` share links and `.doggo.json` files, so the same
 * code runs in the browser and in the plain-Node unit test.
 *
 * The caller's snapshot is "loose" (full drum rows, a players array of
 * {playerId, events} — mirroring PerformanceRecorder.exportEvents()); the
 * stored doc is compact: defaults skipped, drums sparse ([i+1] = on,
 * [-(i+1)] = triplet), note events packed as positional tuples over a
 * per-player voice dictionary. Guest socket ids never reach the wire:
 * non-'host' players are renumbered saved:1…N at encode time.
 */
import {
  NOTE_NAMES,
  SCALE_LABELS,
  INSTRUMENT_IDS,
  SAMPLER_INSTRUMENT,
  defaultOctaves,
  normalizeLoopSteps,
  barCountLabel,
} from '../audio/synth.js';
import { TRACKS, DRUM_PRESETS } from '../audio/drums.js';
import {
  SAMPLE_BANK,
  clampSamplePitch,
  clampSampleStretch,
  clampSampleVolume,
  defaultSampleParams,
} from '../audio/sampler.js';
import {
  defaultFxState,
  defaultLevels,
  clampFx,
  INSTRUMENT_FX,
  DRUM_FX,
  REPEAT_ORDER,
} from '../audio/effects.js';
import { DEFAULT_MASTER_GAIN } from '../audio/engine.js';

export const SESSION_VERSION = 1;

/** Field order inside a packed event tuple. */
const TUPLE_INSTRUMENTS = [...INSTRUMENT_IDS, SAMPLER_INSTRUMENT];
const MIX_VOICE_IDS = ['pad', 'bass', 'organ', 'kalimba', 'synth', 'drums'];
const MASTER_FX_DEFAULT = {
  division: '16n',
  cutoff: 0,
  hipass: 0,
  grit: 0,
  wah: 0,
  hold: false,
  volume: DEFAULT_MASTER_GAIN,
};

const PLAYERS_MAX = 24;
const EVENTS_MAX_PER_PLAYER = 20000;
const EVENTS_MAX_TOTAL = 80000;
const JSON_MAX_BYTES = 512 * 1024;
const INFLATE_MAX_BYTES = 2 * 1024 * 1024;
const B64URL_MAX_CHARS = 350 * 1024;
const STEP_MAX = 128;
const PLAYER_ID_RE = /^[A-Za-z0-9:_-]{1,64}$/;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class CodecError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'CodecError';
    this.code = code;
  }
}

const clampBpm = (value) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 120;
  return Math.min(200, Math.max(40, n));
};
const clampInt = (value, lo, hi, fallback = 0) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};
const clampFloat = (value, lo, hi, fallback = 0) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};
const round3 = (value) => Math.round(Number(value) * 1000) / 1000 || 0;
const isPlain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isBadKey = (key) => BAD_KEYS.has(key);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cleanString = (value, max = 128) => {
  const s = String(value ?? '');
  return s.length && s.length <= max ? s : null;
};

/* ---------------- sanitization (loose snapshot -> canonical) ---------------- */

function sanitizeMapTable(input, ids, clamp, defaults) {
  const out = { ...defaults };
  if (!isPlain(input)) return out;
  for (const id of ids) {
    if (input[id] === undefined || isBadKey(id)) continue;
    out[id] = clamp(input[id]);
  }
  return out;
}

function sanitizeEffects(input) {
  const out = defaultFxState();
  if (!isPlain(input)) return out;
  for (const instrument of Object.keys(input)) {
    if (isBadKey(instrument)) continue;
    const allowed =
      instrument === 'drums'
        ? DRUM_FX.map((spec) => spec.id)
        : (INSTRUMENT_FX[instrument] ?? []).map((spec) => spec.id);
    if (!allowed.length || !isPlain(input[instrument])) continue;
    if (!isPlain(out[instrument])) out[instrument] = {};
    for (const fx of allowed) {
      const value = input[instrument][fx];
      if (value === undefined) continue;
      out[instrument][fx] = clampFx(value);
    }
  }
  return out;
}

function sanitizeSampleParams(input) {
  const out = defaultSampleParams();
  if (!isPlain(input)) return out;
  for (const spec of SAMPLE_BANK) {
    const row = input[spec.id];
    if (!isPlain(row)) continue;
    out[spec.id] = {
      pitch: clampSamplePitch(row.pitch),
      stretch: clampSampleStretch(row.stretch),
      volume: clampSampleVolume(row.volume),
    };
  }
  return out;
}

function sanitizeDrums(input, drumSteps) {
  const rows = {};
  for (const track of TRACKS) rows[track.id] = Array.from({ length: drumSteps }, () => ({ on: false, division: 1 }));
  if (!isPlain(input)) return rows;
  for (const track of TRACKS) {
    const row = input[track.id];
    if (!Array.isArray(row)) continue;
    const target = rows[track.id];
    for (let i = 0; i < Math.min(row.length, drumSteps); i += 1) {
      const cell = row[i];
      if (typeof cell === 'string') {
        if (cell === '1' || cell === '3') target[i] = { on: true, division: cell === '3' ? 3 : 1 };
      } else if (typeof cell === 'number') {
        if (cell) target[i] = { on: true, division: cell === 3 ? 3 : 1 };
      } else if (cell?.on) {
        target[i] = { on: true, division: Number(cell.division) === 3 ? 3 : 1 };
      }
    }
  }
  return rows;
}

function sanitizeEvent(raw) {
  if (!isPlain(raw)) return null;
  const step = Math.round(Number(raw.step));
  if (!Number.isFinite(step) || step < 0 || step >= STEP_MAX) return null;
  const voiceId = cleanString(raw.voiceId);
  if (!voiceId) return null;
  const instrument = raw.instrument === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : INSTRUMENT_IDS.includes(raw.instrument) ? raw.instrument : null;
  if (!instrument) return null;
  const event = {
    step,
    type: raw.type === 'up' ? 'up' : 'on',
    voiceId,
    x: clampFloat(raw.x, 0, 1, 0.5),
    y: clampFloat(raw.y, 0, 1, 0.55),
    mode: raw.mode === 'chords' ? 'chords' : 'single',
    instrument,
    direction: raw.direction === 'up' ? 'up' : 'down',
  };
  const degree = Math.round(Number(raw.degree));
  if (Number.isFinite(degree) && degree >= 0 && degree <= 24) event.degree = degree;
  const midi = Math.round(Number(raw.midi));
  if (Number.isFinite(midi) && midi > 0 && midi <= 127) event.midi = midi;
  const group = cleanString(raw.group, 96);
  if (group) event.group = group;
  if (SAMPLE_BANK.some((spec) => spec.id === raw.sample)) event.sample = raw.sample;
  const frac = Number(raw.frac);
  if (Number.isFinite(frac) && frac > 0) event.frac = Math.min(1, frac);
  return event;
}

function sanitizePlayers(input) {
  const out = [];
  const seen = new Set();
  let total = 0;
  if (!Array.isArray(input)) return out;
  for (const entry of input) {
    if (out.length >= PLAYERS_MAX) break;
    if (!isPlain(entry)) continue;
    const playerId = cleanString(entry.playerId, 64);
    if (!playerId || !PLAYER_ID_RE.test(playerId) || seen.has(playerId) || isBadKey(playerId)) continue;
    seen.add(playerId);
    const events = [];
    const list = Array.isArray(entry.events) ? entry.events : [];
    for (const raw of list) {
      if (events.length >= EVENTS_MAX_PER_PLAYER || total >= EVENTS_MAX_TOTAL) break;
      const event = sanitizeEvent(raw);
      if (event) {
        events.push(event);
        total += 1;
      }
    }
    out.push({ playerId, events });
  }
  return out;
}

function sanitizeAutoBassIds(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (out.length >= 4096) break;
    const id = cleanString(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Loose snapshot -> canonical, clamped, allowlisted snapshot.
 * Accepts the shapes host.js produces (full drum rows, players array);
 * throws BAD_SHAPE when the input isn't a snapshot at all.
 */
export function sanitizeSnapshot(input) {
  if (!isPlain(input)) throw new CodecError('BAD_SHAPE', 'snapshot is not an object');
  const noteSteps = normalizeLoopSteps(input.noteSteps ?? input.steps);
  const drumSteps = normalizeLoopSteps(input.drumSteps ?? noteSteps);
  const repeat = input.drumRepeat;
  const masterFx = isPlain(input.masterFx) ? input.masterFx : {};
  const muteDefaults = Object.fromEntries(MIX_VOICE_IDS.map((id) => [id, false]));
  return {
    bpm: clampBpm(input.bpm),
    root: NOTE_NAMES.includes(input.root) ? input.root : 'C',
    scale: SCALE_LABELS[input.scale] ? input.scale : 'major',
    noteSteps,
    drumSteps,
    drumPreset: DRUM_PRESETS[input.drumPreset] ? input.drumPreset : '',
    drumRepeat: repeat === 'off' ? 'off' : clampInt(repeat, 1, 2, 1),
    drumPitch: clampInt(input.drumPitch, -12, 12),
    octaves: sanitizeMapTable(input.octaves, INSTRUMENT_IDS, (v) => clampInt(v, 1, 6, 3), defaultOctaves()),
    levels: sanitizeMapTable(input.levels, INSTRUMENT_IDS, clampFx, defaultLevels()),
    effects: sanitizeEffects(input.effects),
    mute: sanitizeMapTable(input.mute, MIX_VOICE_IDS, (v) => Boolean(v), muteDefaults),
    solo: sanitizeMapTable(input.solo, MIX_VOICE_IDS, (v) => Boolean(v), muteDefaults),
    masterFx: {
      division: REPEAT_ORDER.includes(masterFx.division) ? masterFx.division : '16n',
      cutoff: clampFx(masterFx.cutoff),
      hipass: clampFx(masterFx.hipass),
      grit: clampFx(masterFx.grit),
      wah: clampFx(masterFx.wah),
      // A held stutter never survives a reload — the finger that held it is gone.
      hold: false,
      volume: clampFx(masterFx.volume ?? MASTER_FX_DEFAULT.volume),
    },
    sampleParams: sanitizeSampleParams(input.sampleParams),
    drums: sanitizeDrums(input.drums, drumSteps),
    players: sanitizePlayers(input.players),
    autoBassIds: sanitizeAutoBassIds(input.autoBassIds),
  };
}

/* ---------------- compact doc (encode) ---------------- */

function sparseDrums(rows) {
  const out = {};
  for (const [trackId, row] of Object.entries(rows)) {
    const cells = [];
    for (let i = 0; i < row.length; i += 1) {
      if (!row[i]?.on) continue;
      cells.push(row[i].division === 3 ? -(i + 1) : i + 1);
    }
    if (cells.length) out[trackId] = cells;
  }
  return out;
}

function packPlayer(events) {
  const voices = [];
  const dict = new Map();
  const ref = (id) => {
    let index = dict.get(id);
    if (index === undefined) {
      index = voices.length;
      dict.set(id, index);
      voices.push(id);
    }
    return index;
  };
  const packed = [];
  for (const event of events) {
    const instIndex = TUPLE_INSTRUMENTS.indexOf(event.instrument);
    if (instIndex < 0) continue;
    const tuple = [
      event.step,
      event.type === 'on' ? 1 : 0,
      ref(event.voiceId),
      instIndex,
      event.mode === 'chords' ? 1 : 0,
      event.direction === 'up' ? 1 : 0,
      round3(event.x),
      round3(event.y),
      event.degree !== undefined ? event.degree + 1 : 0,
      event.midi ?? 0,
      event.group !== undefined ? ref(event.group) + 1 : 0,
      event.sample !== undefined ? SAMPLE_BANK.findIndex((spec) => spec.id === event.sample) + 1 : 0,
      event.frac !== undefined ? round3(event.frac) : 0,
    ];
    while (tuple.length && tuple[tuple.length - 1] === 0) tuple.pop();
    packed.push(tuple);
  }
  return { v: voices, e: packed };
}

/**
 * Loose snapshot -> compact versioned doc. Runs the same sanitizer as
 * decode so written data is always canonical; live guest ids are renamed
 * saved:1…N (only non-empty tracks) so socket ids never reach a file.
 */
export function encodeSession(input) {
  const clean = sanitizeSnapshot(input);
  const doc = {
    v: SESSION_VERSION,
    bpm: clean.bpm,
    root: clean.root,
    scale: clean.scale,
    noteSteps: clean.noteSteps,
    drumSteps: clean.drumSteps,
    drumPreset: clean.drumPreset,
    drumRepeat: clean.drumRepeat,
    drumPitch: clean.drumPitch,
  };
  if (!sameJson(clean.octaves, defaultOctaves())) doc.octaves = clean.octaves;
  if (!sameJson(clean.levels, defaultLevels())) doc.levels = clean.levels;
  if (!sameJson(clean.effects, defaultFxState())) doc.effects = clean.effects;
  if (MIX_VOICE_IDS.some((id) => clean.mute[id])) doc.mute = clean.mute;
  if (MIX_VOICE_IDS.some((id) => clean.solo[id])) doc.solo = clean.solo;
  if (!sameJson(clean.masterFx, MASTER_FX_DEFAULT)) doc.masterFx = clean.masterFx;
  if (!sameJson(clean.sampleParams, defaultSampleParams())) doc.sampleParams = clean.sampleParams;
  const drums = sparseDrums(clean.drums);
  if (Object.keys(drums).length) doc.drums = drums;
  const players = {};
  let savedSeq = 0;
  for (const player of clean.players) {
    if (!player.events.length) continue;
    const id = player.playerId === 'host' ? 'host' : `saved:${(savedSeq += 1)}`;
    players[id] = packPlayer(player.events);
  }
  if (Object.keys(players).length) doc.players = players;
  if (clean.autoBassIds.length) doc.autoBassIds = clean.autoBassIds;
  return doc;
}

/* ---------------- compact doc -> loose snapshot (decode) ---------------- */

function parseDoc(input) {
  let doc = input;
  if (typeof input === 'string') {
    if (input.length > JSON_MAX_BYTES) throw new CodecError('TOO_BIG', 'document exceeds the size cap');
    try {
      doc = JSON.parse(input);
    } catch (error) {
      throw new CodecError('BAD_JSON', error?.message || 'not JSON');
    }
  }
  if (!isPlain(doc)) throw new CodecError('BAD_SHAPE', 'document is not an object');
  if (doc.v !== SESSION_VERSION) throw new CodecError('BAD_VERSION', `v=${String(doc.v)}`);
  return doc;
}

function expandPlayers(input) {
  const out = [];
  const seen = new Set();
  let total = 0;
  if (!isPlain(input)) return out;
  for (const playerId of Object.keys(input)) {
    if (out.length >= PLAYERS_MAX || total >= EVENTS_MAX_TOTAL) break;
    if (!PLAYER_ID_RE.test(playerId) || isBadKey(playerId) || seen.has(playerId)) continue;
    const pack = input[playerId];
    if (!isPlain(pack) || !Array.isArray(pack.v) || !Array.isArray(pack.e)) continue;
    if (pack.v.length > EVENTS_MAX_PER_PLAYER) continue;
    seen.add(playerId);
    const events = [];
    for (const t of pack.e) {
      if (events.length >= EVENTS_MAX_PER_PLAYER || total >= EVENTS_MAX_TOTAL) break;
      if (!Array.isArray(t) || t.length < 8) continue;
      const step = Math.round(Number(t[0]));
      if (!Number.isFinite(step) || step < 0 || step >= STEP_MAX) continue;
      const voiceId = pack.v[Math.round(Number(t[2]))];
      if (typeof voiceId !== 'string' || !voiceId) continue;
      const instrument = TUPLE_INSTRUMENTS[Math.round(Number(t[3]))];
      if (!instrument) continue;
      const event = {
        step,
        type: Number(t[1]) === 1 ? 'on' : 'up',
        voiceId,
        x: clampFloat(t[6], 0, 1, 0.5),
        y: clampFloat(t[7], 0, 1, 0.55),
        mode: Number(t[4]) === 1 ? 'chords' : 'single',
        instrument,
        direction: Number(t[5]) === 1 ? 'up' : 'down',
      };
      if (Number(t[8]) > 0) event.degree = Math.round(Number(t[8])) - 1;
      if (Number(t[9]) > 0) event.midi = Math.round(Number(t[9]));
      const groupIndex = Math.round(Number(t[10]));
      if (groupIndex > 0 && typeof pack.v[groupIndex - 1] === 'string') event.group = pack.v[groupIndex - 1];
      const sampleIndex = Math.round(Number(t[11]));
      if (sampleIndex > 0 && SAMPLE_BANK[sampleIndex - 1]) event.sample = SAMPLE_BANK[sampleIndex - 1].id;
      if (Number(t[12]) > 0) event.frac = Math.min(1, Number(t[12]));
      events.push(event);
      total += 1;
    }
    out.push({ playerId, events });
  }
  return out;
}

function expandDrums(input, drumSteps) {
  const rows = {};
  for (const track of TRACKS) rows[track.id] = Array.from({ length: drumSteps }, () => ({ on: false, division: 1 }));
  if (!isPlain(input)) return rows;
  for (const track of TRACKS) {
    const cells = input[track.id];
    if (!Array.isArray(cells)) continue;
    for (const raw of cells) {
      const cell = Math.round(Number(raw));
      if (!Number.isFinite(cell) || cell === 0) continue;
      const index = Math.abs(cell) - 1;
      if (index < 0 || index >= drumSteps) continue;
      rows[track.id][index] = { on: true, division: cell < 0 ? 3 : 1 };
    }
  }
  return rows;
}

/**
 * Doc object or JSON string -> loose snapshot for hydrateSession.
 * Throws CodecError (BAD_JSON / BAD_VERSION / TOO_BIG / BAD_SHAPE).
 */
export function decodeSession(input) {
  const doc = parseDoc(input);
  const loose = {
    bpm: doc.bpm,
    root: doc.root,
    scale: doc.scale,
    noteSteps: doc.noteSteps,
    drumSteps: doc.drumSteps,
    drumPreset: doc.drumPreset,
    drumRepeat: doc.drumRepeat,
    drumPitch: doc.drumPitch,
    octaves: doc.octaves,
    levels: doc.levels,
    effects: doc.effects,
    mute: doc.mute,
    solo: doc.solo,
    masterFx: doc.masterFx,
    sampleParams: doc.sampleParams,
    drums: expandDrums(doc.drums, normalizeLoopSteps(doc.drumSteps ?? doc.noteSteps)),
    players: expandPlayers(doc.players),
    autoBassIds: doc.autoBassIds,
  };
  return sanitizeSnapshot(loose);
}

/* ---------------- #jam=v1.<deflate-raw base64url> ---------------- */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    const chunk = bytes.subarray(i, i + 8192);
    for (let j = 0; j < chunk.length; j += 1) binary += String.fromCharCode(chunk[j]);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64');
  return b64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlToBytes(text) {
  const clean = String(text || '');
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) throw new CodecError('BAD_SHAPE', 'bad base64url payload');
  if (clean.length > B64URL_MAX_CHARS) throw new CodecError('TOO_BIG', 'payload exceeds the size cap');
  const b64 = clean.replaceAll('-', '+').replaceAll('_', '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  let binary;
  try {
    binary = typeof atob === 'function' ? atob(padded) : Buffer.from(padded, 'base64').toString('binary');
  } catch {
    throw new CodecError('BAD_SHAPE', 'not decodable base64');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deflateRaw(bytes) {
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const done = writer.write(bytes).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks = [];
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    chunks.push(value);
  }
  await done;
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function inflateRaw(bytes) {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  // Writer errors surface on the reader too — swallow here so a cancelled
  // reader never leaves an unhandled rejection behind.
  const written = writer.write(bytes).then(() => writer.close());
  written.catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > INFLATE_MAX_BYTES) {
        // A zip bomb is rejected before the buffer is ever joined.
        await reader.cancel(new CodecError('TOO_BIG', 'inflated payload exceeds 2 MB'));
        throw new CodecError('TOO_BIG', 'inflated payload exceeds 2 MB');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof CodecError) throw error;
    throw new CodecError('BAD_SHAPE', error?.message || 'deflate stream failed');
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Loose snapshot -> the URL payload after '#jam=' (`v1.<base64url>`).
 * Callers compare the full URL length against their own warn threshold.
 */
export async function encodeJamUrl(snapshot) {
  const json = JSON.stringify(encodeSession(snapshot));
  const packed = await deflateRaw(new TextEncoder().encode(json));
  return `v1.${bytesToBase64Url(packed)}`;
}

/**
 * '#jam=v1.<base64url>' -> loose snapshot. Returns null when the hash is
 * not a jam link at all; throws CodecError when it is but will not decode.
 */
export async function decodeJamUrl(hash) {
  const match = /^#?jam=v1\.([A-Za-z0-9_-]+)$/.exec(String(hash || '').trim());
  if (!match) return null;
  const bytes = base64UrlToBytes(match[1]);
  const jsonBytes = await inflateRaw(bytes);
  return decodeSession(new TextDecoder().decode(jsonBytes));
}

/* ---------------- display helpers ---------------- */

/** 'C · Minor · 124 BPM · 2 bars' — autosave card, slot auto-name, share title. */
export function jamTitle(snapshot) {
  const clean = sanitizeSnapshot(snapshot);
  return `${clean.root} · ${SCALE_LABELS[clean.scale]} · ${clean.bpm} BPM · ${barCountLabel(clean.noteSteps)}`;
}
```

## 2. `src/state/jam-storage.js` (verbatim, 225 lines)

```js
/**
 * Browser persistence for jam snapshots — IndexedDB with a synchronous
 * localStorage emergency lane.
 *
 * Autosave lives in two places at once: the `meta` object store (written
 * by the debounced autosave) and `localStorage['doggojam:autosave']`
 * (written by the debounced save AND by the pagehide/visibilitychange
 * emergency path, which must stay synchronous). readAutosave() returns
 * whichever copy is fresher by savedAt — a tab killed inside the debounce
 * window still leaves its last edit behind.
 *
 * Every call is wrapped: private mode, disabled storage and quota errors
 * degrade to nulls/{ok:false} instead of throwing into the UI.
 */

export const JAM_SLOTS = 20;

const DB_NAME = 'doggojam';
const DB_VERSION = 1;
const LS_AUTOSAVE = 'doggojam:autosave';
const LS_JAMS = 'doggojam:jams';

/* ---------------- localStorage helpers ---------------- */

function lsGet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Quota or a blocked store — the IndexedDB copy still stands.
    return false;
  }
}

function lsRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage is best-effort.
  }
}

/* ---------------- IndexedDB plumbing ---------------- */

let dbPromise;

function openDb() {
  if (dbPromise !== undefined) return dbPromise;
  if (typeof indexedDB === 'undefined') return (dbPromise = Promise.resolve(null));
  dbPromise = new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('jams')) db.createObjectStore('jams', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function reqDone(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idb(store, mode, run) {
  const db = await openDb();
  if (!db) return undefined;
  try {
    return await reqDone(run(db.transaction(store, mode).objectStore(store)));
  } catch {
    return undefined;
  }
}

/* ---------------- autosave (IDB mirror + emergency key) ---------------- */

/** Fire-and-forget write; returns a promise callers may await in tests. */
export async function writeAutosave(json, savedAt = Date.now()) {
  const record = { key: 'autosave', savedAt, json };
  await idb('meta', 'readwrite', (store) => store.put(record));
  // The mirror keeps savedAt fresh — a later emergency write only wins
  // when the debounced save never landed.
  lsSet(LS_AUTOSAVE, { savedAt, json });
  return record;
}

/** Synchronous emergency lane — safe to call inside pagehide. */
export function writeEmergency(json, savedAt = Date.now()) {
  return lsSet(LS_AUTOSAVE, { savedAt, json });
}

export async function readAutosave() {
  const fromIdb = await idb('meta', 'readonly', (store) => store.get('autosave'));
  const fromLs = lsGet(LS_AUTOSAVE);
  const pick = [fromIdb, fromLs]
    .filter((item) => item && typeof item.json === 'string' && Number.isFinite(Number(item.savedAt)))
    .sort((a, b) => Number(b.savedAt) - Number(a.savedAt))[0];
  return pick ? { savedAt: Number(pick.savedAt), json: pick.json } : null;
}

export async function clearAutosave() {
  await idb('meta', 'readwrite', (store) => store.delete('autosave'));
  lsRemove(LS_AUTOSAVE);
}

/** Ask once per session for durable storage — quiet about denials. */
export function persistStorage() {
  try {
    navigator.storage?.persist?.().catch(() => {});
  } catch {
    // Not critical — autosave still works, just evictable.
  }
}

/* ---------------- My Jams library ---------------- */

function newJamId() {
  return `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function lsJams() {
  const map = lsGet(LS_JAMS);
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

async function useIdb() {
  return (await openDb()) != null;
}

export async function listJams() {
  if (await useIdb()) {
    const all = (await idb('jams', 'readonly', (store) => store.getAll())) ?? [];
    return all
      .filter((jam) => jam && typeof jam.id === 'string')
      .sort((a, b) => Number(a.savedAt) - Number(b.savedAt))
      .map(({ id, name, savedAt }) => ({ id, name, savedAt }));
  }
  return Object.values(lsJams())
    .filter((jam) => jam && typeof jam.id === 'string')
    .sort((a, b) => Number(a.savedAt) - Number(b.savedAt))
    .map(({ id, name, savedAt }) => ({ id, name, savedAt }));
}

export async function readJam(id) {
  if (await useIdb()) {
    const jam = await idb('jams', 'readonly', (store) => store.get(id));
    return jam && typeof jam.json === 'string' ? jam : null;
  }
  const jam = lsJams()[id];
  return jam && typeof jam.json === 'string' ? jam : null;
}

export async function saveJam(name, json, { savedAt = Date.now() } = {}) {
  const existing = await listJams();
  if (existing.length >= JAM_SLOTS) return { ok: false, reason: 'full' };
  const jam = { id: newJamId(), name: String(name || 'Jam'), savedAt, json };
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.put(jam));
  else {
    const map = lsJams();
    map[jam.id] = jam;
    if (!lsSet(LS_JAMS, map)) return { ok: false, reason: 'error' };
  }
  return { ok: true, jam };
}

/** Overwrite the oldest slot in place — keeps the library at 20 entries. */
export async function replaceOldest(name, json, { savedAt = Date.now() } = {}) {
  const existing = await listJams();
  if (!existing.length) return saveJam(name, json, { savedAt });
  const oldest = existing[0];
  const jam = { id: oldest.id, name: String(name || 'Jam'), savedAt, json };
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.put(jam));
  else {
    const map = lsJams();
    map[jam.id] = jam;
    lsSet(LS_JAMS, map);
  }
  return { ok: true, jam };
}

export async function renameJam(id, name) {
  const jam = await readJam(id);
  if (!jam) return { ok: false, reason: 'missing' };
  const next = { ...jam, name: String(name || jam.name) };
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.put(next));
  else {
    const map = lsJams();
    map[id] = next;
    lsSet(LS_JAMS, map);
  }
  return { ok: true };
}

export async function deleteJam(id) {
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.delete(id));
  const map = lsJams();
  if (map[id]) {
    delete map[id];
    lsSet(LS_JAMS, map);
  }
  return { ok: true };
}
```

## 3. Wiring points

`src/main.js:14-15` — imports:

```js
import { decodeJamUrl, decodeSession, jamTitle } from './state/session-codec.js';
import { readAutosave, listJams, readJam, persistStorage } from './state/jam-storage.js';
```

Role-screen cards and the `#jam=` entry, `src/main.js:190-300` (hash strip at
L194, autosave decode at L246, library boot at L271-283):

```js
  enterHost(liteCheck?.checked, { hydrate: snapshot, autoStart: true });
}

function clearJamHash() {
  if (/^#?jam=/.test(location.hash)) history.replaceState(null, '', location.pathname);
}

function roleCardButton(className, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

function paintSharedCard() {
  if (!roleShared) return;
  roleShared.replaceChildren();
  if (!sharedSnapshot) {
    roleShared.hidden = true;
    return;
  }
  const title = document.createElement('h2');
  title.textContent = 'Open shared jam?';
  const name = document.createElement('p');
  name.className = 'role-jam__title';
  name.textContent = jamTitle(sharedSnapshot);
  const row = document.createElement('div');
  row.className = 'role-jam__row';
  row.append(
```

```js
  roleResume.replaceChildren();
  roleResume.hidden = true;
  const saved = await readAutosave().catch(() => null);
  if (!saved) return;
  let snapshot;
  try {
    snapshot = decodeSession(saved.json);
  } catch {
    return;
  }
  const title = document.createElement('h2');
  title.textContent = 'Continue last jam';
  const name = document.createElement('p');
  name.className = 'role-jam__title';
  name.textContent = jamTitle(snapshot);
  const note = document.createElement('p');
  note.className = 'role-jam__note';
  note.textContent = `Autosaved ${shortDate(saved.savedAt)} — stored in this browser.`;
  const row = document.createElement('div');
  row.className = 'role-jam__row';
  row.append(
    roleCardButton('btn btn--primary', 'Continue', () => openHydrated(snapshot)),
  );
  roleResume.append(title, name, note, row);
  roleResume.hidden = false;
}

async function paintJamsCard() {
  if (!roleJams) return;
  roleJams.replaceChildren();
  roleJams.hidden = true;
  const jams = await listJams().catch(() => []);
  if (!jams.length) return;
  const title = document.createElement('h2');
  title.textContent = 'My Jams';
  const list = document.createElement('div');
  list.className = 'role-jam__list';
  for (const jam of [...jams].reverse()) {
    list.append(
      roleCardButton('btn btn--ghost', `${jam.name} — ${shortDate(jam.savedAt)}`, async () => {
        const record = await readJam(jam.id).catch(() => null);
        if (!record) return;
        try {
          openHydrated(decodeSession(record.json));
        } catch {
          // Corrupt slot — leave it in the library for manual cleanup.
        }
      }),
    );
  }
  roleJams.append(title, list);
  roleJams.hidden = false;
}

function renderRoleCards() {
  paintSharedCard();
  paintResumeCard();
  paintJamsCard();
}

const joinForm = document.getElementById('join-form');
```

The deferred hash path, `src/main.js:422-459`:

```js
/* A `#jam=v1.` hash decodes asynchronously: on the picker it becomes the
   "Open shared jam?" card; under ?role=host it hydrates the entry. */
const jamHash = /^#?jam=v1\./.test(location.hash) ? location.hash : null;

if (params.get('role') === 'host') {
  if (jamHash) {
    decodeJamUrl(jamHash)
      .then((snapshot) => enterHost(liteCheck?.checked, { hydrate: snapshot, autoStart: true }))
      .catch(() => {
        clearJamHash();
        enterHost(liteCheck?.checked);
      });
  } else {
    enterHost(liteCheck?.checked);
  }
} else {
  if (jamHash) {
    decodeJamUrl(jamHash)
      .then((snapshot) => {
        if (!snapshot) return;
        sharedSnapshot = snapshot;
        paintSharedCard();
      })
      .catch(() => clearJamHash());
  }
  renderRoleCards();
}

if (params.get('role') === 'controller' && params.get('code')) {
  document.getElementById('join-code').value = params.get('code').toUpperCase();
  enterController(params.get('code').toUpperCase()).catch((error) => {
    showScreen('role');
    joinError.textContent = `Could not connect: ${error.message}`;
    joinError.hidden = false;
  });
}

markPageEdges();
```

Host side (`src/views/host.js`): `markDirty`/`flushAutosave`/`emergencySave`
L3621-3659 (`AUTOSAVE_MS = 2500`, the `userEdited` guard, `dirtyTrace`),
`hydrateSession` L3668-3783 (7-step flow), `applyHydratedPlayers` L3786,
export-sheet handlers L3867-4006: `jam-save`→`saveJam`, cap→`#jam-replace`→
`replaceOldest` (L3920-3929), `jam-share` (L3931-3962), `jam-save-file`
(L3967-3977), `jam-file-input`/`loadJamFile` (L3987-4006).

Hydrate timing: a session arriving *before* `startAudio` (deep link, file
load during splash) queues on `pendingHydrate` and drains inside
`startAudio` at L3454-3469, then `applyHydratedPlayers` L3786 replays it
onto the live loops — order matters: `engine.start()` → players → notes.
The file input itself is `#jam-file-input` driven by a real
`<label for>` (`index.html:418` — the tap is a native trusted click; iOS
WebKit ignores programmatic `input.click()`), so `quiet-touch.js`'s
synthesized `.click()` never touches it; the `change` handler resets
`input.value=''` (host.js:3993) so **re-loading the same file re-fires**.
`#host-export-sheet` markup: `index.html:407-447` (verbatim in digest 04).

## 4. Live audit — why save/load still fails

`scripts/verify-persistence.mjs` on localhost: **35/35 PASS**. The failures
only exist on the deployment URL. Measured live on
`http://192.168.1.193:43117` (`_rv4` probe, since removed):

| API | `127.0.0.1` | `192.168.1.193` |
|---|---|---|
| `isSecureContext` | true | **false** |
| `navigator.clipboard(.writeText)` | function | **undefined** |
| `navigator.share` / `canShare` | function | **undefined** |
| `navigator.storage.persist(ed)` | function | **undefined** |
| `navigator.mediaDevices` | object | **undefined** |
| `navigator.serviceWorker` | object | **undefined** |
| `indexedDB` | object | object |
| `CompressionStream` | function | function |
| `AudioContext` | function | function |

Scenario results on LAN:

1. **Autosave → reload → "Continue last jam"** — WORKS. IDB exists in
   insecure contexts; card showed `D · Pentatonic · 88 BPM · 1 bar`,
   restore correct. Caveat: `persistStorage()` (`jam-storage.js`) calls
   `navigator.storage?.persist()` — undefined here, so storage stays
   *best-effort* and Chrome may evict it. The hint text already warns
   ("it may clear if unused") — on LAN that's the honest default.
2. **My Jams library** — WORKS. Save wrote a row; same IDB.
3. **Share link** — DEGRADED. `navigator.share` undefined →
   `navigator.clipboard.writeText` throws → `host.js:3955-3958` falls into
   `showExportError('Copy the link manually: <url>')`. Measured: a 415-char
   `#jam=v1.` URL dumped into the error row. Functional (selectable text)
   but it's an *error row*, not a share UI — this is the most visible
   "save doesn't work" complaint.
4. **Save `.doggo.json` (Android UA)** — DEGRADED. `navigator.canShare`
   undefined → `exportFile` (`src/audio/export-loop.js:417-425`) opens a
   `blob:` tab — measured `blob:http://192.168.1.193:43117/7d7e…` popped.
   The user must save from the preview; if the popup is blocked,
   `window.open` returns null and it falls to the anchor download which
   the comment itself calls "dead on mobile" → **silent no-op**.
5. **`.doggo.json` load** — WORKS. `file.text()` + `decodeSession` have no
   secure-context dependency; UI path hydrate→`bpm 88` verified.
6. **Offline** — ABSENT. `src/main.js:61-62` registers `./sw.js` behind
   `'serviceWorker' in navigator` — false on LAN, so no SW, no offline
   cache, no PWA install prompt (`beforeinstallprompt` never fires over
   plain HTTP either).

Localhost-only hazards that survive even when the context is secure:

- `#jam=` decode is async; a malformed payload renders the shared card with
  the codec's `CodecError` — handled, but a URL over ~3500 chars is refused
  *before* share (`host.js:3937-3939`) — long jams can't link out at all.
- Autosave writes are guarded by `userEdited` (`host.js` L3617-3651) — the guard
  protects the *empty boot* from overwriting a good autosave, NOT a loaded jam:
  `hydrateSession` ends with `markDirty()` (~L3782), so **any** load (`Load file`,
  `#jam=`, Continue) sets `userEdited` → the loaded jam IS autosaved ~2.5 s later.
  Verified live: `markDirty` runs inside hydrate before the `log('loaded …')` line.
- `emergencySave` on `pagehide`/`visibilitychange` races the 2.5 s debounce —
  last-tap edits inside the window rely on the emergency path firing.

## 5. Fixes worth doing (ranked)

1. Share link on insecure contexts: show the URL in a real field
   (`<input readonly>` + select-all) instead of the error row — zero API
   needed. Alternatively long-press context is already there; a QR of the
   link (QRCode.js is already on the page) is the phone→phone path.
2. `.doggo.json` on LAN phones: the anchor-download fallback needs a
   real branch — e.g. inline the JSON into a `data:` URL the preview tab
   can "Save page as", or a copy-as-text fallback for small sessions.
3. `persistStorage()` already exists — it just can't run over HTTP. HTTPS
   (even a self-signed LAN cert or a tunnel) flips every "undefined" in the
   table to working, incl. clipboard + share + SW.
4. Surface `saveJam`/`replaceOldest` failures (`{ok:false}` → "this browser
   has no IndexedDB") — already done; keep it.
