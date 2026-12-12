# 01 — Context & Pad Notes

> Self-contained digest: project orientation, the XY touch pad's gesture and canvas layers (`src/ui/touch-pad.js`), and the pitch vocabulary + loop recorder (`src/audio/synth.js`). Code is verbatim; line ranges cite the source file. Comments trimmed only where marked.

## Project orientation

DoggoJam is a phone-first collaborative jam app. One **host** device owns the whole audio graph (Tone.js): synth voices, drum machine, sampler pads, master FX, loop recorders. Up to ~8 **guests** join a 4-char session code over socket.io and play an XY pad — guests ship only `{x, y, direction}` touches and never load Tone.js. The session state is ephemeral (an in-memory `Map` on the server); nothing persists across restarts.

Top-level layout:

- `index.html` — the single page: host chrome (topbar, play-bar, tempo panel, tools sheets) and guest chrome (minimal topbar + pad).
- `src/main.js` — role picker, session join, lazy Tone.js loader.
- `src/host.js` (~4.1k lines) — host controller: state, audio rig, loop sharing, export.
- `src/controller.js` (~1.9k lines) — guest controller: boot, touch path, host-state application.
- `src/audio/synth.js` — scales/gesture resolution/`TouchSynth`/`PerformanceRecorder`.
- `src/audio/drums.js`, `sampler.js`, `effects.js`, `engine.js`, `auto-bass.js`, `export-loop.js` — host-only audio modules.
- `src/ui/touch-pad.js` — the pad: `TouchPad` (gestures) + `TouchPadRenderer` (canvas).
- `server/server.js` — rooms, relays; ~260 lines, no database.

The interesting invariant: **the wire speaks in normalised pad coordinates** (`x`, `y` ∈ [0,1], `direction`), and pitch is re-derived on the host by `resolveGesture` — the same pure function the guest uses for its caption. Loop notes live as `{voiceId, step, type, x, y, mode, instrument, direction, degree, …}` events inside each player's `PerformanceRecorder`.

## The pad: gestures in, normalised points out

`touch-pad.js:1-14` — the contract:

```js
/**
 * XY touch pad — guest devices (and the host monitor, in read-only mode).
 * Pointer Events only, so a mouse, a pen and up to N fingers behave the same.
 * Coordinates are normalised: x ∈ [0,1] left→right, y ∈ [0,1] bottom→top.
 */
import { CHORD_ZONE_EDGES } from '../audio/synth.js';
import { FX_PAD_DIVISIONS } from '../audio/effects.js';
/** ~45 Hz is the cap: finer than the ear or the eye needs, far cheaper than 60. */
const THROTTLE_MS = 22;
/** Below this the move is inaudible and invisible, so it never leaves the device. */
const MIN_DELTA = 0.002;
```

`TouchPad` is a thin multi-pointer tracker. `touch-pad.js:99-118` — pixel → normalised point, and the direction a slide is leaning:

```js
  toNormalised(event) {
    const rect = (this.#rect ??= this.#element.getBoundingClientRect());
    const x = (event.clientX - rect.left) / rect.width;
    const y = 1 - (event.clientY - rect.top) / rect.height;
    return {
      x: Math.min(1, Math.max(0, x)),
      y: Math.min(1, Math.max(0, y)),
      pressure: event.pressure > 0 ? event.pressure : 0.5,
    };
  }

  #direction(pointerId, point) {
    const previous = this.#lastPoint.get(pointerId);
    if (!previous || Math.abs(point.y - previous.y) < 0.01) {
      return this.#lastDirection.get(pointerId) ?? 'down';
    }
    const direction = point.y > previous.y ? 'up' : 'down';
    this.#lastDirection.set(pointerId, direction);
    return direction;
  }
```

`touch-pad.js:120-177` — down/move. A move is throttled to ~45 Hz but the *freshest* position is always delivered when the window closes, so a finger that stops mid-gesture still lands on its real note:

```js
  #onDown(event) {
    event.preventDefault();
    if (this.#locked) return;
    try { this.#element.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
    // One honest read per gesture start — the moves then run off the cache.
    this.#rect = this.#element.getBoundingClientRect();
    const point = { ...this.toNormalised(event), direction: 'down' };
    this.#pointers.set(event.pointerId, point);
    this.#lastSent.set(event.pointerId, performance.now());
    this.#lastPoint.set(event.pointerId, point);
    this.#lastDirection.set(event.pointerId, 'down');
    this.#handlers.onStart?.({ id: String(event.pointerId), ...point, type: 'down' });
  }

  #onMove(event) {
    if (!this.#pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = this.toNormalised(event);
    this.#pointers.set(event.pointerId, point);
    if (!this.#hasMoved(event.pointerId, point)) return;
    const waited = performance.now() - (this.#lastSent.get(event.pointerId) ?? 0);
    if (waited >= this.#throttleMs) { this.#emitMove(event.pointerId, point); return; }
    // Keep the freshest position and release it when the window closes, so a
    // finger that stops mid-gesture still lands on its real note.
    this.#pendingPoint.set(event.pointerId, point);
    if (this.#pendingTimer.has(event.pointerId)) return;
    const timer = setTimeout(() => {
      this.#pendingTimer.delete(event.pointerId);
      const pending = this.#pendingPoint.get(event.pointerId);
      this.#pendingPoint.delete(event.pointerId);
      if (pending && this.#pointers.has(event.pointerId)) this.#emitMove(event.pointerId, pending);
    }, this.#throttleMs - waited);
    this.#pendingTimer.set(event.pointerId, timer);
  }

  #hasMoved(pointerId, point) {
    const previous = this.#lastPoint.get(pointerId);
    if (!previous) return true;
    return Math.abs(previous.x - point.x) >= MIN_DELTA || Math.abs(previous.y - point.y) >= MIN_DELTA;
  }

  #emitMove(pointerId, point) {
    const payload = { ...point, direction: this.#direction(pointerId, point) };
    this.#lastSent.set(pointerId, performance.now());
    this.#lastPoint.set(pointerId, payload);
    this.#pointers.set(pointerId, payload);
    this.#handlers.onMove?.({ id: String(pointerId), ...payload, type: 'move' });
  }

  #onUp(event) {
    if (!this.#pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = this.#pointers.get(event.pointerId);
    this.#forget(event.pointerId);
    try { this.#element.releasePointerCapture?.(event.pointerId); } catch { /* ignore */ }
    this.#handlers.onEnd?.({ id: String(event.pointerId), ...point, type: 'up' });
  }
```

So the callback contract every consumer sees is `{ id, x, y, pressure, direction, type: 'down'|'move'|'up' }` — one object shape for live touches on both host and guest.

## The canvas: marks, halos, and a baked grid

`TouchPadRenderer` is strictly event-driven — a frame is requested only when a point, mark, or lit step changes (`touch-pad.js:240-255`). Loop-note dots are baked into an offscreen canvas and blitted:

`touch-pad.js:533-560`:

```js
  /**
   * The note dots bake into an offscreen canvas: a busy loop used to cost a
   * stroke+fill per dot on every repaint, now it is one blit in both modes.
   * Rebuilt only when the marks or the size change; halos stay dynamic.
   */
  #buildMarksLayer() {
    this.#marksLayer = null;
    const { width, height } = this.#size;
    if (width < 1 || height < 1 || !this.#marks.length) return;
    const ratio = this.#ratio();
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    for (const mark of this.#marks) {
      const x = mark.x * width;
      const y = (1 - mark.y) * height;
      ctx.beginPath();
      ctx.arc(x, y, mark.radius, 0, Math.PI * 2);
      ctx.fillStyle = mark.color || '#e2b43a';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(28, 20, 12, 0.85)';
      ctx.stroke();
    }
    this.#marksLayer = canvas;
  }
```

`touch-pad.js:562-583` — lite hosts cap repaints near 30 fps:

```js
  #schedule() {
    if (this.#paused) { this.#dirty = true; return; }
    if (this.#frame || this.#paintTimer) return;
    /** Lite caps repaints near 30 fps: during a slide + playing loop the
     * update, lit-step and marks events can otherwise burst past 60. */
    const wait = this.#lite ? 30 - (performance.now() - this.#lastPaint) : 0;
    if (wait > 2) {
      this.#paintTimer = setTimeout(() => { this.#paintTimer = null; this.#schedule(); }, wait);
      return;
    }
    this.#frame = requestAnimationFrame(() => {
      this.#frame = null;
      this.#lastPaint = performance.now();
      this.#draw();
    });
  }
```

`touch-pad.js:626-680` — marks: a dot lights a halo while any of its note spans sounds (`ranges` `{s,e}` against the lit transport step); in lite the finger glow is a flat dot instead of the gradient sprite:

```js
    if (this.#marksLayer) ctx.drawImage(this.#marksLayer, 0, 0, width, height);
    for (const mark of this.#marks) {
      const x = mark.x * width;
      const y = (1 - mark.y) * height;
      const lit = this.#litStep;
      // One dot per column: any of its note spans sounding lights the halo.
      const sounding = lit >= 0 && (mark.ranges || []).some(({ s, e }) =>
        e > s ? lit >= s && lit < e : lit >= s || lit < e);
      if (sounding) {
        ctx.beginPath();
        ctx.arc(x, y, mark.radius + 9, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(242, 193, 75, 0.3)';
        ctx.fill();
      }
      // The base dots are baked into #marksLayer above.
      if (!this.#marksLayer) {
        ctx.beginPath();
        ctx.arc(x, y, mark.radius, 0, Math.PI * 2);
        ctx.fillStyle = mark.color || '#e2b43a';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(28, 20, 12, 0.85)';
        ctx.stroke();
      }
      if (this.#previewDegrees?.has(mark.degree) && mark.radius) {
        ctx.beginPath();
        ctx.setLineDash([4, 4]);
        ctx.arc(x, y, mark.radius + 7, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(242, 193, 75, 0.9)';
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    for (const point of this.#points.values()) {
      const x = point.x * width;
      const y = (1 - point.y) * height;
      if (this.#lite) {
        // Flat dot + small halo: far less fill-rate than the gradient sprite.
        ctx.beginPath();
        ctx.arc(x, y, 15, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(242, 193, 75, 0.4)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.fillStyle = '#fff6e4';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#1c140c';
        ctx.stroke();
      } else {
        ctx.drawImage(this.#glow, x - GLOW_RADIUS, y - GLOW_RADIUS);
      }
    }
```

## synth.js: the pitch vocabulary

`synth.js:1-16` — header and the two tables everything else keys on:

```js
/**
 * Polyphonic touch synth — HOST only.
 * Guests import the pure helpers (resolveGesture, names, scales) so the chord
 * label is computed by the same function that chooses the sounding notes.
 * Audio nodes are built once in the constructor and reused for every touch.
 */
export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  pentatonic: [0, 2, 4, 7, 9],
};
```

`synth.js:38-95` — instruments, per-instrument octave homes, and the loop-length model (loops are 1, 2 or 4 bars of sixteenths, defaulting to 2):

```js
export const INSTRUMENTS = [
  { id: 'pad', label: 'Pad' },
  { id: 'bass', label: 'Bass' },
  { id: 'organ', label: 'Organ' },
  { id: 'kalimba', label: 'Kalimba' },
  { id: 'synth', label: 'Synth' },
];

export const INSTRUMENT_COLORS = {
  pad: '#2f8f55', bass: '#c4512c', organ: '#3d6f9a',
  kalimba: '#e0a12e', synth: '#6b4423', sampler: '#7c53b8',
};

/** The Notes sheet can browse sampler hits as a lane instrument of its own. */
export const SAMPLER_INSTRUMENT = 'sampler';
export const DEFAULT_OCTAVE = 3;

export function defaultOctaves() {
  return {
    pad: DEFAULT_OCTAVE + 1, bass: DEFAULT_OCTAVE - 1, organ: DEFAULT_OCTAVE,
    kalimba: DEFAULT_OCTAVE + 1, synth: DEFAULT_OCTAVE + 1,
  };
}

/** Root of the octave this instrument usually sounds in. Bass → C2, organ → C3, rest → C4. */
export function instrumentHomeMidi(root, octave) {
  const name = NOTE_NAMES.includes(root) ? root : 'C';
  const register = Math.min(6, Math.max(1, Math.round(Number(octave)) || DEFAULT_OCTAVE));
  return noteNameToMidi(name, register);
}
/** One bar is 16 sixteenths. Loops are only 1, 2 or 4 bars, and they start at 2. */
export const LOOP_STEPS = 32;
export const LOOP_STEPS_MAX = 64;
const LOOP_CYCLE = [32, 64, 16];

export function normalizeLoopSteps(steps) {
  const bars = Math.round((Number(steps) || LOOP_STEPS) / 16);
  if (bars >= 3) return 64;
  if (bars <= 1) return 16;
  return 32;
}
```

`synth.js:188-236` — degree→midi and the chords-mode Y zones (the renderer imports the same edges so the drawn bands match what sounds):

```js
/** Degree → midi, wrapping octaves so the scale keeps climbing past its last step. */
export function scaleDegreeToMidi(rootMidi, scale, degree) {
  const steps = SCALES[scale] ?? SCALES.major;
  const octave = Math.floor(degree / steps.length);
  const index = ((degree % steps.length) + steps.length) % steps.length;
  return rootMidi + steps[index] + octave * 12;
}

export function midiInScale(midi, root, scale) {
  const pc = mod12(Math.round(Number(midi)));
  return (scalePcMask(root, scale) & (1 << pc)) !== 0;
}

/**
 * Chords mode, bottom → top: triad, sus2, sus4, seventh, ninth.
 * The split inside the sus band is how both suspensions stay reachable.
 * The pad renderer draws these same edges, so they are exported.
 */
export const CHORD_ZONE_EDGES = [0.25, 0.375, 0.5, 0.75];

export function extensionFromY(y) {
  const clamped = clamp01(y);
  if (clamped < CHORD_ZONE_EDGES[0]) return 'triad';
  if (clamped < CHORD_ZONE_EDGES[1]) return 'sus2';
  if (clamped < CHORD_ZONE_EDGES[2]) return 'sus4';
  if (clamped < CHORD_ZONE_EDGES[3]) return 'seventh';
  return 'ninth';
}
```

`synth.js:274-367` — `resolveGesture`: the one mapping from a finger to a label and to the notes that will sound. Host playback and the guest caption both call this. An explicit `midi` bypasses the scale math entirely; otherwise `x` picks the scale degree (`range` = 12 columns) and, in chords mode, `y` picks the extension:

```js
export function resolveGesture({
  x = 0.5, y = 0.5, mode = 'single', root = 'C', scale = 'major',
  octave, range = 12, instrument = 'pad', direction = 'down', degree, midi,
} = {}) {
  const safeInstrument = normalizeInstrument(instrument);
  const exactMidi = storedMidi(midi);
  if (exactMidi != null) {
    const frequency = midiToFrequency(exactMidi);
    return {
      label: midiToName(exactMidi), extension: null,
      degree: storedDegree(degree) ?? 0, mode: 'single',
      instrument: safeInstrument, direction: direction === 'up' ? 'up' : 'down',
      stringed: false, harmonicRoot: exactMidi, harmonicMidis: [exactMidi],
      soundingMidis: [exactMidi],
      notes: [{ frequency }], frequencies: [frequency],
    };
  }
  const safeMode = mode === 'chords' ? 'chords' : 'single';
  const register = Number.isFinite(Number(octave)) ? Number(octave) : defaultOctaves()[safeInstrument];
  const rootMidi = noteNameToMidi(root, register);
  const explicitDegree = storedDegree(degree);
  const resolvedDegree = explicitDegree == null
    ? Math.min(range - 1, Math.max(0, Math.floor(clamp01(x) * range)))
    : explicitDegree;
  const degreeValue = resolvedDegree;
  const extension = safeMode === 'chords' ? extensionFromY(y) : null;
  const harmonicRoot = scaleDegreeToMidi(rootMidi, scale, degreeValue);
  const harmonicMidis =
    safeMode === 'chords'
      ? EXTENSION_DEGREES[extension].map((offset) => scaleDegreeToMidi(rootMidi, scale, degreeValue + offset))
      : [harmonicRoot];

  const bass = safeInstrument === 'bass';
  const placements = bass ? [{ midi: harmonicRoot }] : harmonicMidis.map((midi) => ({ midi }));
  const soundingMidis = placements.map((note) => note.midi);
  const label = !bass && safeMode === 'chords' ? chordLabel(harmonicRoot, soundingMidis) : midiToName(soundingMidis[0]);

  return {
    label, extension: bass ? null : extension, degree: degreeValue,
    mode: safeMode, instrument: safeInstrument,
    direction: direction === 'up' ? 'up' : 'down',
    stringed: false, harmonicRoot,
    harmonicMidis: bass ? [harmonicRoot] : harmonicMidis, soundingMidis,
    notes: placements.map((note) => ({ index: note.index, frequency: midiToFrequency(note.midi) })),
    frequencies: placements.map((note) => midiToFrequency(note.midi)),
  };
}
```

`synth.js:415-454` — `padNoteMarks`: loop notes → dots. One dot per scale column (degree), coloured by the selected instrument when it owns a note there, and carrying `{s,e}` step ranges for the sounding halo. `MARK_RADIUS = 10` px:

```js
const MARK_RADIUS = 10;

export function padNoteMarks(notes, instrument, { columns = 12 } = {}) {
  const target = normalizeInstrument(instrument);
  const marks = [];
  const byDegree = new Map();
  for (const note of notes || []) {
    const degree = storedDegree(note.degree);
    if (degree == null || degree < 0 || degree >= columns) continue;
    let mark = byDegree.get(degree);
    if (!mark) {
      mark = { x: (degree + 0.5) / columns, y: 0.5, degree, own: false, ranges: [] };
      byDegree.set(degree, mark);
      marks.push(mark);
    }
    if (normalizeInstrument(note.instrument) === target) mark.own = true;
    const start = Math.max(0, Math.round(Number(note.step) || 0));
    const end = Math.max(0, Math.round(Number(note.endStep) || 0));
    mark.ranges.push({ s: start, e: end === start ? start + 1 : end });
  }
  const ownColor = INSTRUMENT_COLORS[target] || '#e2b43a';
  for (const mark of marks) {
    mark.radius = MARK_RADIUS;
    mark.color = mark.own ? ownColor : 'rgba(151, 141, 109, 0.55)';
  }
  return marks;
}
```

## PerformanceRecorder: the loop is a flat event list

`synth.js:1203-1258` — the data structure. One player's loop is `#events` (an append-only list of immutable `on`/`up` events), indexed three ways: `#byStep` for the playback tick, `#byVoice` for note construction, `#byKey` for dedup. Snapshots for undo are just `exportEvents()` slices — no copies of node graphs:

```js
/** Snap a transport time onto the nearest step boundary. */
export function quantizeToStep(seconds, stepSeconds) {
  if (!(stepSeconds > 0)) return 0;
  return Math.round(seconds / stepSeconds) * stepSeconds;
}

/**
 * One player's live loop. Events are quantised onto the Tone.Transport
 * 16th-note grid and played by a single scheduleRepeat('16n') tick that reads
 * the #byStep index, so the layer stays locked to the drum machine without
 * setTimeout. Edits rewrite the index — the transport timeline is never
 * touched. Each new take stacks; clear wipes only this player.
 */
export class PerformanceRecorder {
  #synth; #sampler; #tone; #playerId;
  #events = [];
  #byKey = new Map();
  /** step → event[] in #events order — the armed grid tick performs through this. */
  #byStep = new Map();
  /** voiceId → { ons, up, seq } — per-voice lookups skip the O(n) #events scan. */
  #byVoice = new Map();
  /** Insertion order per voiceId — the numeric notes() tie-break (was localeCompare). */
  #voiceSeq = 0;
  /** Last built notes() rows; null marks them stale after any #events change. */
  #notesCache = null;
  #takes = new Map();
  #attackStep = new Map();
  #chordTakes = new Map();
  #chordGen = new Map();
  /** Finger take → the note strip currently being held. A new pitch starts a new strip. */
  #line = new Map();
  #recording = false;
  /** 0 or 1 ids: the loop's single grid tick (armed iff #events is non-empty). */
  #scheduled = [];
  #loopSteps = LOOP_STEPS;
  #placed = 0;
  /** Unique voice ids for recorded sample hits (`hit:player:n`). */
  #hitSeq = 0;
  /** Unique voice ids for hold-grown copies (`dup:player:n`). */
  #dupSeq = 0;
  /** Gate pads still held: sampleId → [{ voiceId, onAbs, on }] — the 'up' is written on release. */
  #openHits = new Map();
  #sampleCounts = new Map();
  /** Events a loop shrink cut off the grid — a regrow restores them verbatim. */
  #dropped = [];
  /** Take base → loop snapshot at its first note-on, for per-take undo. */
  #takePre = new Map();
  /** Takes that closed while others were still open: { base, events }. */
  #closedLog = [];
  /** Called with the pre-take event list each time a take completes. */
  #onTake;
```

`synth.js:1566-1597` — `capture()` maps a live touch onto the grid: a press floors onto the displayed step, a release rounds to keep the held length. Each re-press of the same finger bumps a take counter (`id#n`), and the first note-on of a take snapshots the whole event list into `#takePre` — that snapshot is the per-take undo unit:

```js
  capture(event, gesture) {
    if (!this.#recording) return false;
    const transport = this.#tone.getTransport();
    const ticksPerStep = (transport.PPQ || 192) / 4;
    const pos = transport.ticks / ticksPerStep;
    // A press lands on the displayed step (floor — the bar readout floors
    // too); a release snaps to the nearest boundary to keep the held length.
    let step = (event.type === 'up' ? Math.round(pos) : Math.floor(pos)) % this.#loopSteps;
    if (step < 0) step += this.#loopSteps;

    if (event.type === 'down') {
      this.#takes.set(event.id, (this.#takes.get(event.id) ?? 0) + 1);
    }
    const take = this.#takes.get(event.id) ?? 1;
    const voiceId = `${event.id}#${take}`;
    if (event.type === 'down' && !this.#takePre.has(voiceId)) {
      this.#takePre.set(voiceId, { events: this.exportEvents(), index: this.#closedLog.length });
    }

    // The caller may already hold the resolved gesture (attack/move both
    // describe the touch) — a second describe() here would repeat the work.
    const heard = gesture ?? (typeof this.#synth.describe === 'function' ? this.#synth.describe(event) : null);
    const degree = heard?.degree ?? event.degree;
    const pitched = { ...event, degree };

    // A re-press whose previous note-off never arrived must not orphan it.
    if (event.type === 'down' && take > 1) {
      const stale = `${event.id}#${take - 1}`;
      if (this.#chordTakes.has(stale) && this.#closeChordTake(stale, step, pitched)) this.#commitTake(stale);
      if (this.#line.has(stale) && this.#closeSingleTake(stale, step, pitched)) this.#commitTake(stale);
    }
```

`synth.js:2164-2204` — `notes()` collapses the event list into note rows (what the wire pack, the auto-bass analyser and the export all consume). One row per held pitch segment; a slide through several pitches splits one voice into `voice@@step` rows. Gate hits keep their sub-step `frac` end:

```js
  notes() {
    if (this.#notesCache) return this.#notesCache.slice();
    const rows = [];
    for (const [voiceId, group] of this.#byVoice) {
      const segments = [];
      for (const on of group.ons) {
        const key = storedPitchKey(on);
        const previous = segments[segments.length - 1];
        if (previous?.key === key) continue;
        if (previous) previous.end = on.step;
        segments.push({ on, key, end: null });
      }
      if (!segments.length) continue;
      // The 'up' may carry a sub-step frac — gate hits end off-grid.
      segments[segments.length - 1].end = group.up ? group.up.step + (group.up.frac || 0) : null;
      const split = segments.length > 1;
      for (const segment of segments) {
        const step = segment.on.step;
        let endStep = segment.end;
        if (endStep == null || endStep === step) endStep = (step + 1) % this.#loopSteps;
        rows.push({
          voiceId: split ? `${voiceId}@@${step}` : voiceId,
          x: segment.on.x, y: segment.on.y,
          instrument: segment.on.instrument, mode: segment.on.mode,
          degree: segment.on.degree, midi: segment.on.midi,
          sample: segment.on.sample, group: segment.on.group,
          step, endStep, seq: group.seq,
        });
      }
    }
    // Numeric creation order breaks step ties — localeCompare profiled hot here.
    rows.sort((a, b) => a.step - b.step || a.seq - b.seq);
    this.#notesCache = rows.map(({ seq, ...note }) => note);
    return this.#notesCache.slice();
  }
```

`synth.js:2211-2271` — the undo format in full: `exportEvents()` hands back the live (immutable) event objects; `restoreEvents()` rebuilds every index, parks over-long events in the shrink stash, and only releases voices whose signature actually changed:

```js
  exportEvents() {
    return this.#events.slice();
  }

  restoreEvents(events) {
    // Voices mid-note right now keep playing if the restore brings them back
    // unchanged — an undo must not silence notes it did not touch.
    const sounding = this.#soundingVoices();
    this.#disarmLoop();
    if ((events || []).some((event) => event.instrument === SAMPLER_INSTRUMENT)) {
      this.#sampler?.ensureLoaded();
    }
    this.#events = [];
    this.#byKey.clear(); this.#byStep.clear(); this.#byVoice.clear();
    this.#notesCache = null; this.#sampleCounts.clear(); this.#attackStep.clear();
    this.#chordTakes.clear(); this.#chordGen.clear(); this.#line.clear(); this.#openHits.clear();
    for (const event of events || []) {
      const original = Math.round(Number(event.step) || 0);
      const step = Math.max(0, Math.min(this.#loopSteps - 1, original));
      const next = {
        voiceId: String(event.voiceId),
        type: event.type === 'up' ? 'up' : 'on',
        x: event.x, y: event.y, mode: event.mode,
        instrument: event.instrument,
        direction: event.direction === 'up' ? 'up' : 'down',
        degree: storedDegree(event.degree), midi: storedMidi(event.midi),
        group: event.group || undefined, sample: event.sample,
        frac: Number.isFinite(Number(event.frac)) ? Number(event.frac) : undefined,
      };
      // Steps past the live loop end (a snapshot taken at a longer length)
      // park in the stash — a regrow puts them back, no collapse onto the last step.
      if (original >= this.#loopSteps) {
        this.#dropped.push({ ...next, step: original });
        continue;
      }
      this.#put({ ...next, step });
    }
    this.#rebaseTakeStashes();
    for (const [voiceId, sig] of sounding) {
      const entry = this.#byVoice.get(voiceId);
      if (entry && this.#voiceSig(entry) === sig) continue;
      this.#synth.release(`loop:${this.#playerId}:${voiceId}`);
      this.#synth.releaseMatching(`loop:${this.#playerId}:${voiceId}~`);
      this.#synth.releaseMatching(`loop:${this.#playerId}:${voiceId}@`);
      this.#sampler?.release(`loop:${this.#playerId}:${voiceId}`);
    }
  }
```

`synth.js:2301-2320` — `addNote()`: how anything that was *not* finger-recorded enters the loop (the auto-bass writer uses this). `placed:player:n` ids are their own undo-able note:

```js
  addNote({ step, x, y, instrument, mode = 'single', direction = 'down', degree, midi, sample, duration } = {}) {
    const voiceId = `placed:${this.#playerId}:${this.#placed}`;
    this.#placed += 1;
    const start = Math.max(0, Math.min(this.#loopSteps - 1, Math.round(Number(step) || 0)));
    const span = Math.max(1, Math.min(this.#loopSteps - 1, Math.round(Number(duration) || 1)));
    const end = (start + span) % this.#loopSteps;
    const next = {
      x, y: Number.isFinite(Number(y)) ? Number(y) : 0.55,
      mode: mode === 'chords' ? 'chords' : 'single',
      instrument: storedInstrument(instrument),
      direction: direction === 'up' ? 'up' : 'down',
      degree: storedDegree(degree), midi: storedMidi(midi), sample,
    };
    this.#put({ voiceId, step: start, type: 'on', ...next });
    this.#put({ voiceId, step: end, type: 'up', ...next });
    return voiceId;
  }
```

`synth.js:2435-2453` — `removeNote()` deletes one note (plus its note-off); a `voice@@step` segment removes just that split strip, and the shrink stash is scrubbed so a delete cannot resurrect on regrow. (The remainder re-indexes `#byKey`/`#byStep`/`#byVoice`, drops the base's `up` when its last `on` is gone, then calls `#syncTick()` — `synth.js:2454-2490`.)

```js
  removeNote(voiceId) {
    this.#notesCache = null;
    const segment = segmentVoice(voiceId);
    // A deliberate delete must not come back on a later regrow.
    this.#dropped = this.#dropped.filter((event) => event.voiceId !== (segment?.base ?? voiceId));
    if (segment) {
      const removed = [];
      this.#events = this.#events.filter((event) => {
        if (event.voiceId !== segment.base || event.type !== 'on' || event.step !== segment.step) return true;
        removed.push(event);
        return false;
      });
      const entry = this.#byVoice.get(segment.base);
      if (entry) entry.ons = entry.ons.filter((event) => event.step !== segment.step);
      for (const event of removed) {
        this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
        this.#unindexEvent(event);
        this.#countSample(event, -1);
      }
      /* …when no ons remain the base's 'up' is dropped too; #syncTick re-arms the loop… */
    }
```

## Takeaways

- The pad's output vocabulary is tiny — `{id, x, y, pressure, direction, type}` — and `resolveGesture` is the single authority that turns it into labels, degrees and sounding midis on both host and guest.
- Loop state = a flat list of immutable `{voiceId, step, type:'on'|'up', x, y, mode, instrument, direction, degree, midi, group, sample, frac}` events. `notes()` derives rows; undo is a raw `exportEvents()` slice fed back to `restoreEvents()`.
- Voice-id namespaces tell the provenance of a note: `id#take` (finger takes), `id@n~i` (chord members), `hit:player:n` (sampler), `placed:player:n` (programmatic/auto-bass), `dup:player:n` (loop-grow copies), `voice@@step` (split segments).
- Marks are per-degree dots with `{s,e}` step ranges — the same `notes()` rows drive the on-pad dots on host *and* guest.
