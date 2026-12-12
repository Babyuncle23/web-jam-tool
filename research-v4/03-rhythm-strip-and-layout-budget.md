# 03 — Rhythm strip (bar readout, playhead, ‹ Last ▾ ›) and the layout budget

> What it takes to replace the `‹ Last ▾ ›` capsule with a 1D rhythm strip in
> the main UI: the recorder's note model, the strip-drawing code that already
> exists in `note-roll.js`, playhead sync, and — measured with
> `getBoundingClientRect` on four screens — where every chrome block lands
> and what a strip would cost.

## 1. The strip today: bar readout + beat dots + capsule

Markup, `index.html:157-165` (host) / `545-553` (controller):

```js
            <div class="bar-readout">
              <p id="bar-label" class="bar-label">Bar —</p>
              <div id="beat-dots" class="beat-dots" aria-hidden="true">
                <span class="beat-dot"></span>
                <span class="beat-dot"></span>
                <span class="beat-dot"></span>
                <span class="beat-dot"></span>
              </div>
            </div>
```

Playhead/pulse ride the transport draw loop — `pulseNow` L1017 /
`paintNotePlayhead` L1024 write `--beat-seconds`/`--pulse-delay`; the
`.pad__pulse` animation then runs off the compositor (`style.css:2619-2636`):

```js
  function parkedLoopStep() {
    const absolute = transportAbsoluteStep();
    if (absolute < 0) return null;
    return absolute % Math.max(1, state.noteSteps);
  }

  /** Authoritative pulse for boundaries guests can't guess (start/stop/bpm/join). */
  function pulseNow(reliable = false) {
    if (!state.peers.size) return;
    const at = transportAbsoluteStep();
    if (at < 0) return;
    socket.pulse(at, { reliable, running: Boolean(audio?.engine.transportRunning), bpm: displayBpm() });
  }

  function paintNotePlayhead(drumStep) {
    const absolute = drumStep < 0 ? -1 : transportAbsoluteStep();
    const local = absolute < 0 || !state.noteSteps ? -1 : absolute % state.noteSteps;
    if (!el.notesSheet.hidden) setRollPlayhead(el.noteTape, local);
    // Live ticks ride once per quarter note (2 Hz at 120 bpm); guests
    // interpolate the 16ths in between. Reliable boundary ticks go through
    // pulseNow so a dropped volatile frame can't hold a stale step.
    if (state.peers.size && absolute >= 0 && absolute % 4 === 0) {
      socket.pulse(absolute, { running: audio.engine.transportRunning, bpm: displayBpm() });
    }
  }

  function ensureDrumRows(length) {
    for (const track of TRACKS) {
      const row = state.grid[track.id];
      while (row.length < length) row.push({ on: false, division: 1 });
    }
  }

  function applyPattern(pattern, span) {
    const length = state.drumSteps;
    ensureDrumRows(length);
    for (const track of TRACKS) {
      const cells = tileCells(pattern[track.id] ?? [], length, span);
      for (let i = 0; i < length; i += 1) {
        const slot = { on: cells.has(i), division: cells.get(i) ?? 1 };
        state.grid[track.id][i] = slot;
        audio?.drums.setStep(track.id, i, slot.on, slot.division);
      }
    }
    renderSequencer();
  }

  function markDrumPreset(id) {
    for (const row of [el.drumPresets, el.drumPresetsMain]) {
      row?.querySelectorAll('.chip').forEach((chip) => chip.classList.toggle('is-picked', chip.dataset.preset === id));
    }
    paintSecValues();
  }

  function pickDrumPreset(id) {
    const preset = DRUM_PRESETS[id];
    if (!preset) return;
    state.drumPreset = id;
    // Every pattern ships with a repeat default: one bar everywhere but
    // Jersey Club, which repeats its two bars over a 4-bar loop.
    state.drumRepeat = preset.repeat ?? 1;
    markDirty();
    paintDrumEditRows();
    applyPattern(preset.pattern, preset.span);
    markDrumPreset(id);
    publishDrums();
```

Guest mirror — `scheduleGuestTick`/`guestStep`/`syncGuestPulse`,
`src/views/controller.js:1102-1180`:

```js
  let guestStep = null;
  let guestTickTimer = 0;
  /** Tempo for the local 16th extrapolation — pulse.bpm, else the snapshot's. */
  let guestTickBpm = 96;

  function paintGuestBeats(step) {
    const beat = step == null || step < 0 ? -1 : Math.floor((Math.floor(step) % 16) / 4);
    const dots = el.beatDots?.children;
    if (!dots) return;
    for (let i = 0; i < dots.length; i += 1) {
      const on = i === beat;
      if (dots[i].classList.contains('is-on') !== on) dots[i].classList.toggle('is-on', on);
    }
  }

  function paintGuestBar(step) {
    if (!(step >= 0)) return;
    guestStep = step;
    const total = Math.max(1, Math.round(state.noteSteps / 16));
    const text = `Bar ${(Math.floor(step / 16) % total) + 1} / ${total}`;
    if (el.barLabel.textContent !== text) el.barLabel.textContent = text;
    paintGuestBeats(step);
  }

  let lastBeatSeconds = 0;

  function syncGuestPulse(running, step = 0, { retune = false } = {}) {
    const pad = el.pad;
    if (!pad) return;
    const bpm = Math.min(200, Math.max(40, Number(guestDisplayBpm()) || 96));
    const seconds = 60 / bpm;
    if (seconds !== lastBeatSeconds) {
      lastBeatSeconds = seconds;
      pad.style.setProperty('--beat-seconds', `${seconds}s`);
    }
    if (!running) {
      pad.classList.remove('is-pulsing');
      return;
    }
    if (!pad.classList.contains('is-pulsing') || retune) {
      const into = step >= 0 ? (Math.floor(step) % 16) / 16 : 0;
      pad.style.setProperty('--pulse-delay', `-${into * seconds * 4}s`);
      pad.classList.remove('is-pulsing');
      void pad.offsetWidth;
      pad.classList.add('is-pulsing');
    }
  }

  function paintGuestTransport() {
    el.transport.replaceChildren(chipIcon(state.transportRunning ? 'stop' : 'play'));
    el.transport.classList.toggle('is-on', state.transportRunning);
    el.transport.setAttribute('aria-pressed', state.transportRunning ? 'true' : 'false');
    if (el.drumTransport) {
      el.drumTransport.textContent = state.transportRunning ? 'Stop' : 'Play';
      el.drumTransport.classList.toggle('is-on', state.transportRunning);
      el.drumTransport.setAttribute('aria-pressed', state.transportRunning ? 'true' : 'false');
    }
  }

  function syncGuestTransport(running) {
    const next = Boolean(running);
    if (next === state.transportRunning) return;
    state.transportRunning = next;
    paintGuestTransport();
  }

  /** The wire pulse now ticks only every 4th step — between pulses the guest
     extrapolates 16ths locally, but only while a sheet, the sampler grid, or
     recorded marks give them something visible to animate. */
  function pulseVisualsNeeded() {
    return !el.notesSheet.hidden || !el.drumsSheet.hidden || state.padMode === 'sampler' || state.marks.length > 0;
  }

  /** The paint work of one tick — wire pulses and local interpolation both
     run through here so the two paths look identical. */
  function applyPulseStep(step, running) {
    paintGuestBar(step);
    if (typeof running === 'boolean') syncGuestTransport(running);
    syncGuestPulse(Boolean(running), step);
```

## 2. The ‹ Last ▾ › capsule being replaced

`.pad-nudge` — absolute, top-right of the pad (`style.css:2774-2863`):

```js
.pad-nudge {
  position: absolute;
  top: 8px;
  right: 10px;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: rgba(18, 24, 14, 0.72);
  border: 1px solid rgba(242, 236, 216, 0.16);
  color: var(--ink);
  transition: opacity 0.15s ease;
}

.pad-nudge[hidden] {
  display: none;
}

/* .pad-wrap's 12px side padding puts the pad edge 12px in — keep the same
   10px visual inset the host's unpadded .pad-stage gets. */
.pad-wrap > .pad-nudge {
  right: 22px;
}

.pad-nudge__btn {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  height: 44px;
  padding: 0 4px;
  border-radius: 999px;
  font-weight: 800;
  cursor: pointer;
}

.pad-nudge__btn:active {
  background: rgb(var(--ink-rgb) / 0.12);
}

.pad-nudge__btn .ico {
  width: 22px;
  height: 22px;
}

.pad-nudge__menu {
  gap: 4px;
}

.pad-nudge__text {
  max-width: 92px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 1;
}

.pad-nudge__caret {
  font-size: 12px;
  line-height: 1;
}

/* Narrow phones: the word goes, the ▾ button keeps its 44px area — no
   overlap with .bar-readout at 320px. */
@media (max-width: 380px) {
  .pad-nudge__text {
    display: none;
  }
}

/* A finger on the pad dims the capsule and drops its hit areas — a stray
   touch mid-gesture can't nudge under the player's hand. */
.pad.is-active ~ .pad-nudge {
  pointer-events: none;
  opacity: 0.25;
}

/* A locked pad keeps the whole surface dead — capsule with it. */
.pad.is-locked ~ .pad-nudge {
  display: none;
}

/* Chords mode: the '9' zone label would sit right under the capsule — the
   column slides below its 52px bottom and stays inside its own quarter. */
.pad.has-nudge .y-zones {
  top: 56px;
}
```

Cost: `44 px` buttons, `≤92 px` label; hidden until a take exists,
`pointer-events:none` while a finger is down; ≤380 px drops the word "Last".

## 3. The recorder's note model — what a strip can draw on

`PerformanceRecorder` (`src/audio/synth.js`) stores quantized `on`/`up`
events keyed `{voiceId}:{step}:{type}`. A *note* = one `on` + one `up`
sharing `voiceId`; per-event fields: `step`, `x`, `y`, `mode`, `instrument`,
`direction`, `degree`, `midi`, `sample`, `group`; derived per note: `endStep`
(wrap-aware), `frac` (sub-step fraction within the anticipation window),
segment ids `base~n{step}` / `base@@step` for wrap-slide pieces.

`notes()` / `exportEvents` / `restoreEvents`, `synth.js:2249-2310`:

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
          x: segment.on.x,
          y: segment.on.y,
          instrument: segment.on.instrument,
          mode: segment.on.mode,
          degree: segment.on.degree,
          midi: segment.on.midi,
          sample: segment.on.sample,
          group: segment.on.group,
          step,
          endStep,
          seq: group.seq,
        });
      }
    }
    // Numeric creation order breaks step ties — localeCompare profiled hot here.
    rows.sort((a, b) => a.step - b.step || a.seq - b.seq);
    this.#notesCache = rows.map(({ seq, ...note }) => note);
    return this.#notesCache.slice();
  }

  /**
   * Live event objects for undo — immutable by contract, so a snapshot
   * keeps exactly what it captured while the loop edits around it.
   * No audio nodes, no buffers, no copies.
   */
  exportEvents() {
    return this.#events.slice();
  }

  restoreEvents(events) {
    // Voices mid-note right now keep playing if the restore brings them back
    // unchanged — an undo must not silence notes it did not touch.
    const sounding = this.#soundingVoices();
    this.#disarmLoop();
    // Sample hits in the snapshot pull the lazy pad buffers — the first
    // replayed hit sounds instead of waiting out a fetch.
    if ((events || []).some((event) => event.instrument === SAMPLER_INSTRUMENT)) {
      this.#sampler?.ensureLoaded();
    }
    this.#events = [];
```

`addNote` `2386-2405` / `moveNote` `2408-2460` / `removeNote` `2520-2570`:

```js
  addNote({ step, x, y, instrument, mode = 'single', direction = 'down', degree, midi, sample, duration } = {}) {
    const voiceId = `placed:${this.#playerId}:${this.#placed}`;
    this.#placed += 1;
    const start = Math.max(0, Math.min(this.#loopSteps - 1, Math.round(Number(step) || 0)));
    const span = Math.max(1, Math.min(this.#loopSteps - 1, Math.round(Number(duration) || 1)));
    const end = (start + span) % this.#loopSteps;
    const next = {
      x,
      y: Number.isFinite(Number(y)) ? Number(y) : 0.55,
      mode: mode === 'chords' ? 'chords' : 'single',
      instrument: storedInstrument(instrument),
      direction: direction === 'up' ? 'up' : 'down',
      degree: storedDegree(degree),
      midi: storedMidi(midi),
      sample,
    };
    this.#put({ voiceId, step: start, type: 'on', ...next });
    this.#put({ voiceId, step: end, type: 'up', ...next });
    return voiceId;
  }

  /** Slide one recorded note in time and pitch. Pass `duration` to resize it, `sample` to re-lane a hit. */
  moveNote(voiceId, change = {}) {
    const segment = segmentVoice(voiceId);
    if (segment) return this.#moveSegment(segment, change);
```

```js
  /** Drop one recorded note and its note-off. The rest of the loop stays. */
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
      const still = Boolean(entry?.ons.length);
      if (!still) {
        const ups = [];
        this.#events = this.#events.filter((event) => {
          if (event.voiceId !== segment.base || event.type !== 'up') return true;
          ups.push(event);
          return false;
        });
        if (entry) entry.up = null;
        for (const event of ups) {
          this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
          this.#unindexEvent(event);
        }
      }
      if (entry && !entry.ons.length && !entry.up) this.#byVoice.delete(segment.base);
      if (removed.length) this.#synth.release(`loop:${this.#playerId}:${segment.base}`);
      this.#syncTick();
      return removed.length > 0;
    }
    const removed = [];
    this.#events = this.#events.filter((event) => {
      if (event.voiceId !== voiceId) return true;
      removed.push(event);
      return false;
    });
    this.#byVoice.delete(voiceId);
    for (const event of removed) {
      this.#byKey.delete(`${event.voiceId}:${event.step}:${event.type}`);
      this.#unindexEvent(event);
      this.#countSample(event, -1);
    }
    this.#attackStep.delete(voiceId);
```

`nudge` / `snapEighths`, `synth.js:2702-2748`:

```js
  nudge(delta, { scope = 'last', instrument } = {}) {
    const steps = Math.round(Number(delta) || 0);
    if (!steps) return 0;
    const voices = this.#scopeVoices(scope, instrument);
    if (!voices.size) return 0;
    const shifts = new Map();
    for (const event of this.#events) {
      if (voices.has(event.voiceId)) shifts.set(event, steps);
    }
    return this.#applyStepShifts(shifts);
  }

  /**
   * Soft-quantize the scope's attacks onto eighth notes: every cluster whose
   * attack sits on an odd sixteenth slides one step forward — the note
   * keeps its exact length and wrap shape. Chord members share `group`,
   * slide segments share the take base (`base~n{step}` — the 'n' is part
   * of the id), lone voices stand alone: a groove never tears mid-voice.
   */
  snapEighths({ scope = 'last', instrument } = {}) {
    const voices = this.#scopeVoices(scope, instrument);
    if (!voices.size) return 0;
    const clusters = new Map();
    for (const voiceId of voices) {
      const entry = this.#byVoice.get(voiceId);
      if (!entry?.ons.length) continue;
      const group = entry.ons.find((event) => event.group)?.group;
      const key = group ?? voiceId.replace(/~n\d+$/, '');
      const members = clusters.get(key);
      if (members) members.push(voiceId);
      else clusters.set(key, [voiceId]);
    }
    const shifts = new Map();
    for (const [key, members] of clusters) {
      // Anchor: the base voice's first attack — for a wrap slide the 'on'
      // before the seam, not the earliest segment by step number.
      const base = this.#byVoice.get(key);
      const anchor = base?.ons[0]?.step
        ?? Math.min(...members.flatMap((id) => (this.#byVoice.get(id)?.ons ?? []).map((event) => event.step)));
      if (!Number.isFinite(anchor) || anchor % 2 === 0) continue;
      const memberSet = new Set(members);
      for (const event of this.#events) {
        if (memberSet.has(event.voiceId)) shifts.set(event, 1);
      }
    }
    return this.#applyStepShifts(shifts);
  }
```

## 4. `note-roll.js` — the strip code that already exists

`wrapSegments` (L229-241): a note crossing the loop seam draws as two strips
sharing one `voiceId` — head ends flat at the last step, tail restarts at 0:

```js
/**
 * A note crossing the loop seam draws as two strips sharing one voiceId:
 * the head ends flat at the last step, the tail continues from step 0.
 * 'main' is an unwrapped note's only segment.
 */
function wrapSegments(note, duration, steps) {
  const head = Math.max(1, Math.min(duration, steps - note.step));
  if (head >= duration) return [{ start: note.step, len: duration, part: 'main' }];
  return [
    { start: note.step, len: head, part: 'head' },
    { start: 0, len: duration - head, part: 'tail' },
  ];
}
```

`makeStrip` (L286-…): one strip = geometry + colors + drag/resize pointer
bindings (`onResize` → `moveNote(voiceId, {step, duration})`):

```js
function makeStrip(scrollEl, note, midi, row, duration, seg, { steps, stepPx, rowPx = ROW_PX, colorFor, onResize, owner }) {
  const lanes = scrollEl.__lanes;
  const lane = lanes ? lanes[midi] : null;
  const strip = pressable('roll__note');
  strip.dataset.voice = note.voiceId;
  strip.dataset.step = String(note.step);
  strip.dataset.midi = String(midi);
  strip.dataset.duration = String(duration);
  strip.dataset.part = seg.part;
  strip.dataset.instrument = note.instrument || '';
  strip.dataset.owner = note.owner || '';
  /* Z-order used to come from a DOM re-append pass over every strip on each
     patch; now it rides a custom property. The viewed instrument's strips
     sit above the rest, and among them shorter strips sit above longer —
     same stacking the old sort produced, with no layout work. */
  const ownStrip = strip.dataset.instrument === scrollEl.__instrument;
  strip.style.setProperty('--strip-z', String(ownStrip ? 10 + Math.max(0, 64 - Math.round(duration)) : 2));
  if (note.owner && owner && note.owner !== owner) strip.classList.add('is-remote');
  if (scrollEl.__selected?.has(note.voiceId)) strip.classList.add('is-selected');
  if (seg.part !== 'main') strip.classList.add(`roll__note--${seg.part}`);
  const width = Math.max(stepPx - 2, seg.len * stepPx - 2);
  strip.style.left = `${seg.start * stepPx + 1}px`;
  strip.style.width = `${width}px`;
  strip.style.top = `${row * rowPx + 3}px`;
  strip.style.height = `${Math.max(6, rowPx - 6)}px`;
  strip.style.background = colorFor(note);
  strip.textContent = lane ? lane.label : midiToName(midi);
  if (rowPx < 20) strip.classList.add('is-tiny');
  strip.setAttribute(
    'aria-label',
    seg.part === 'tail'
      ? `${lane ? lane.label : midiToName(midi)}, continues from the loop start`
      : lane
        ? `${lane.label} hit, delete or drag`
        : `${midiToName(midi)}, delete, move, or drag the right edge`,
  );
  // One-shot hits are fixed at one step; gate pads stretch like notes. Both
  // halves of a wrapped note carry the grip — the head's right edge is the
  // seam, and pulling it grows or sheds the tail live.
  if (!lane || sampleMode(lane.id) === 'gate') {
    const grip = document.createElement('span');
    grip.className = 'roll__resize';
    grip.setAttribute('aria-hidden', 'true');
    grip.style.width = `${Math.min(22, Math.max(8, Math.round(width * 0.3)))}px`;
    strip.append(grip);
    bindResize(grip, strip, note, duration, steps, onResize);
  }
  bindStrip(strip, scrollEl, steps);
  strip.__sig = stripSignature(note, midi, row, duration, seg.part, colorFor, owner);
  // A resize that crosses the seam grows the tail here — waiting for the
  // commit repaint would leave the drag looking dead-ended at the edge.
  if (seg.part !== 'tail') {
    strip.__spawnTail = () => {
      const found = findTailStrip(strip);
      if (found) return found;
      const span = Number(strip.dataset.duration) || duration;
      const room = Math.max(1, steps - note.step);
      if (span <= room) return null;
      strip.classList.add('roll__note--head');
      const tail = makeStrip(
        scrollEl,
        note,
        midi,
        row,
        span,
        { start: 0, len: span - room, part: 'tail' },
        { steps, stepPx: stepSize(scrollEl), rowPx: rowSize(scrollEl), colorFor, onResize, owner },
      );
      strip.parentElement?.append(tail);
      return tail;
    };
  }
  return strip;
}
```

`patchRollNotes` (L367-412) already does keyed diffing — a 1D strip view can
reuse the same `wanted`-map approach with one row instead of `rowOf` pitches.

## 5. Measured layout budget (`getBoundingClientRect`, dpr 1)

Probe: `_rv4/layout-probe.mjs` (removed after run) → `%TEMP%/rv4-layout.json`.
`[x,y,w,h]` CSS px.

### host 1366×800 (desktop, `coarse:false`)

| block | rect | note |
|---|---|---|
| `.topbar` | 0,0,1366,**133** | QR card + actions |
| `.play-bar` | 0,133,1366,56 | modes + Rec + undo/redo/clear |
| `.pad-stage` | 0,189,766,611 | left column (56%) |
| `.pad` | 0,189,766,**544** | aspect 1.41 |
| `.pad-mode` | 0,733,766,67 | Keys/SMP/FX |
| `.host-tools` | 766,189,600,611 | right column |
| `.tempo-panel` | 767,189,599,77 | 2 bars + BPM pill |

`scrollH = 800` — zero scroll.

### host 390×844 portrait (`coarse:true`)

| block | rect | note |
|---|---|---|
| `.topbar` | 0,0,390,77 | |
| `.tempo-panel` | 0,77,390,76 | **above** `.play-bar` on narrow screens |
| `.play-bar` | 0,153,390,**110** | wraps two rows |
| `.pad` | 0,263,390,473 | aspect 0.83 |
| `.pad-mode` | 0,735,390,67 | |

`scrollH = 1334`. Fixed chrome above pad = **263 px** (46% of a 568-tall
viewport — that's the budget the strip must fit in, or go inside the pad).

### host 320×568

`.pad` 0,263,320,**318** (aspect ~1.0), `.pad-mode` 0,581 → bottom 648,
**~80 px below the 568 fold**; `scrollH 1237`.

### host 844×390 landscape (`landscapeQuery:true`)

`.topbar` `display:none`; `.play-bar` 0,0,591,52 (left 7fr col, JS parks
Play/Back); `.pad` 0,52,591,**289**; `.pad-mode` 0,341,591,49; `.host-tools`
591,0,253,390; `#btn-save` 600,0,**236,52**. `scrollH = 390` — no scroll;
all beat chrome must live inside the 289 px pad.

### guest 390×844 portrait (Live mode)

`.controller-bar` 0,0,390,**116** (wraps; `#cue-segment` sits at
12,60,140,48 — the host has no such control); `.pad-wrap` 0,226,390,473;
`.controller-foot` 0,699,390,482; `scrollH 1181`.

### guest 844×390 landscape

`.controller-bar` hidden; `.pad-wrap` 0,52,591,338; `#controller-transport`
parked at 206,4,44,48; `.controller-foot` right column 591,0,253,390.

## 6. Where a 1D rhythm strip fits

- **Inside `.pad`, under the bar-readout** — costs 0 chrome height; the
  capsule's slot (top-right, `top:8px right:10px`, z≤3) already proves a
  ≤48 px overlay doesn't collide with `y-zones` (`has-nudge` slides them to
  `top:56px`). A full-width strip (`left:0 right:0`, ~40-56 px, same z band)
  replaces the capsule without touching flex flow.
- **Between `.play-bar` and `.pad-stage`** — portrait phone has no slack
  (play-bar already wraps at 110 px); a strip here pushes the pad at 320×568.
- Draw source: `recorder.notes()` → one row, `wrapSegments` logic for seam
  splits, `paintNotePlayhead` for the cursor; guest mirrors via the existing
  `loopNotes` broadcast (`shareLoop`, host.js:3040-3076).
- No overflow-X anywhere measured; a strip must stay `overflow:hidden`
  inside the pad.
