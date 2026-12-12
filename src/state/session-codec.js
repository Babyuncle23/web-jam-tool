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
export const MIX_VOICE_IDS = ['pad', 'bass', 'organ', 'kalimba', 'synth', '808', 'drums'];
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

/**
 * One drum row → canonical cells. Two encodings land here: compact docs
 * carry sparse ±(step+1) indices (negative = triplet) while loose snapshots
 * carry a dense per-cell array ('1'/'3' chars, bare numbers, {on,division}
 * objects). A sparse array fed to the dense reader corrupts to
 * "first-N-cells-on" — the numeric shape decides which reader runs.
 */
function readDrumRow(row, drumSteps, target) {
  // Dense numeric cells are 0/1/3 only; any |index|>3 must be a sparse hit
  // list — that is also how every shipped .doggo.json encodes drums.
  const sparse = row.length > 0
    && row.every((cell) => typeof cell === 'number')
    && row.some((cell) => Math.abs(Math.round(cell)) > 3);
  if (sparse) {
    for (const raw of row) {
      const cell = Math.round(Number(raw));
      if (!Number.isFinite(cell) || cell === 0) continue;
      const index = Math.abs(cell) - 1;
      if (index >= drumSteps) continue;
      target[index] = { on: true, division: cell < 0 ? 3 : 1 };
    }
    return;
  }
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

function sanitizeDrums(input, drumSteps) {
  const rows = {};
  for (const track of TRACKS) rows[track.id] = Array.from({ length: drumSteps }, () => ({ on: false, division: 1 }));
  if (!isPlain(input)) return rows;
  for (const track of TRACKS) {
    const row = input[track.id];
    if (!Array.isArray(row)) continue;
    readDrumRow(row, drumSteps, rows[track.id]);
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

/** Per-bass-layer auto id pools: { bass: [...], '808': [...] }. */
function sanitizeAutoIds(input) {
  return {
    bass: sanitizeAutoBassIds(input?.bass),
    '808': sanitizeAutoBassIds(input?.['808']),
  };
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
  const mute = sanitizeMapTable(input.mute, MIX_VOICE_IDS, (v) => Boolean(v), muteDefaults);
  const solo = sanitizeMapTable(input.solo, MIX_VOICE_IDS, (v) => Boolean(v), muteDefaults);
  // Solo wins: a stale doc can carry both flags on one voice — the live UI
  // treats them as exclusive, so resolve the ambiguity the same way.
  for (const id of MIX_VOICE_IDS) {
    if (solo[id]) mute[id] = false;
  }
  return {
    bpm: clampBpm(input.bpm),
    root: NOTE_NAMES.includes(input.root) ? input.root : 'C',
    scale: SCALE_LABELS[input.scale] ? input.scale : 'major',
    noteSteps,
    drumSteps,
    drumPreset: DRUM_PRESETS[input.drumPreset] ? input.drumPreset : '',
    drumRepeat: repeat === 'off' ? 'off' : clampInt(repeat, 1, 2, 1),
    drumPitch: clampInt(input.drumPitch, -12, 12),
    drumKit: input.drumKit === 'kit2' ? 'kit2' : 'kit1',
    octaves: sanitizeMapTable(input.octaves, INSTRUMENT_IDS, (v) => clampInt(v, 1, 6, 3), defaultOctaves()),
    levels: sanitizeMapTable(input.levels, INSTRUMENT_IDS, clampFx, defaultLevels()),
    effects: sanitizeEffects(input.effects),
    mute,
    solo,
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
    // autoIds is the v2 shape; autoBassIds (flat list) still arrives from
    // old docs and maps onto the bass pool at hydration.
    autoIds: sanitizeAutoIds(input.autoIds),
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
    drumKit: clean.drumKit,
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
  if (clean.autoIds.bass.length || clean.autoIds['808'].length) {
    doc.autoIds = { bass: clean.autoIds.bass, '808': clean.autoIds['808'] };
  }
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
    readDrumRow(cells, drumSteps, rows[track.id]);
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
    drumKit: doc.drumKit,
    octaves: doc.octaves,
    levels: doc.levels,
    effects: doc.effects,
    mute: doc.mute,
    solo: doc.solo,
    masterFx: doc.masterFx,
    sampleParams: doc.sampleParams,
    drums: expandDrums(doc.drums, normalizeLoopSteps(doc.drumSteps ?? doc.noteSteps)),
    players: expandPlayers(doc.players),
    autoIds: doc.autoIds,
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
  // Loose extraction: messengers append `&utm=…`, second fragments or stray
  // whitespace after the payload — the charset boundary stops the capture,
  // while a truncated/corrupt payload still throws below.
  const match = /[#&?]?jam=v1\.([A-Za-z0-9_-]+)/.exec(String(hash || '').trim());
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
