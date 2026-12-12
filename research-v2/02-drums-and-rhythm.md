# research-v2 · 02 — Rhythm: `drums.js` source + where grid state lives

> `drums.js` raw is ~27 KB — too big for one digest page. Below is the
> full file with two elided regions (sample-pack metadata/loader internals
> and per-voice synth constructor params); every rhythm-relevant symbol —
> TRACKS, DRUM_PRESETS, tileCells, repeatSpanSteps/repeatTargets, the
> {s,d:3} cell, triplets, the tick scheduler — is verbatim.

## `src/audio/drums.js`

```js
import { normalizeLoopSteps } from './synth.js';

/**
 * Drum machine — HOST only.
 * 32-step editable grid. Kick, snare, hi-hat and clap load the Michael Fischer
 * TR-808 set from the public jsDelivr CDN. If a file cannot be fetched, that
 * voice stays on the synthesised fallback built below.
 */

export const STEPS = 32;
export const DRUM_STEPS_MAX = 64;
/** Presets are written as one bar of sixteenths and tile to the live drum length. */
export const PRESET_STEPS = 16;

/**
 * Tile a preset pattern over the live loop. Entries are bare step numbers or
 * `{ s: step, d: 3 }` for a triplet cell. Returns Map(step → division).
 */
export function tileCells(hits, length, native = PRESET_STEPS) {
  const cells = new Map();
  const span = Math.max(1, native);
  const total = Math.max(0, length);
  for (const hit of hits || []) {
    const raw = typeof hit === 'object' && hit !== null ? Number(hit.s) : Number(hit);
    if (!Number.isFinite(raw)) continue;
    const base = ((Math.round(raw) % span) + span) % span;
    const division = typeof hit === 'object' && hit !== null && Number(hit.d) === 3 ? 3 : 1;
    for (let step = base; step < total; step += span) cells.set(step, division);
  }
  return cells;
}

export const TRACKS = [
  { id: 'kick', label: 'Kick', shortLabel: 'bd', bank: 'main' },
  { id: 'snare', label: 'Snare', shortLabel: 'sr', bank: 'main' },
  { id: 'hat', label: 'Hi-Hat', shortLabel: 'hh', bank: 'main' },
  { id: 'clap', label: 'Clap', shortLabel: 'cp', bank: 'main' },
  { id: 'openhat', label: 'Open Hat', shortLabel: 'oh', bank: 'extra' },
  { id: 'tom', label: 'Tom', shortLabel: 'tm', bank: 'extra' },
  { id: 'cowbell', label: 'Cowbell', shortLabel: 'cb', bank: 'extra' },
  { id: 'rimshot', label: 'Rimshot', shortLabel: 'rs', bank: 'extra' },
];


/* ⋯ elided: SAMPLE_LIBRARY CDN strings + free-use license note — see src/audio/drums.js:44-77 ⋯ */

const SAMPLE_GAIN = {
  kick: 1,
  snare: 0.78,
  hat: 0.68,
  openhat: 0.3,
  tom: 0.78,
  cowbell: 0.62,
  clap: 0.45,
  rimshot: 0.45,
};

const SAMPLE_RATE = { snare: 0.87, clap: 1.15 };

const SAMPLE_DURATION = { clap: 0.24 };

/* ⋯ elided: clapTrimStart/trimClap — decodes the clap WAV once and trims its leading silence — see src/audio/drums.js:101-148 ⋯ */

const SLOTS_PER_TRACK = 3;
const CHOKE_SECONDS = 0.008;
const LOAD_TIMEOUT_MS = 4000;

export const DRUM_PRESETS = {
  four: {
    id: 'four',
    label: 'Four',
    pattern: { kick: [0, 4, 8, 12], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], clap: [], openhat: [], tom: [], cowbell: [] },
  },
  break: {
    id: 'break',
    label: 'Break',
    pattern: { kick: [0, 3, 10], snare: [4, 12], hat: [2, 6, 8, 10, 14], clap: [4], openhat: [], tom: [], cowbell: [] },
  },
  offbeat: {
    id: 'offbeat',
    label: 'Offbeat',
    pattern: { kick: [0, 8], snare: [4, 12], hat: [2, 6, 10, 14], clap: [12], openhat: [6, 14], tom: [10], cowbell: [] },
  },
  drill: {
    id: 'drill',
    label: 'Drill',
    span: 32,
    repeat: 2,
    pattern: {
      // UK drill: hats run the tresillo 3+3+2 (0,3,6 | 8,11,14 per bar)
      // with a triplet roll closing each bar. The snare sits on beat 3
      // with a pickup on the back half of bar two, kicks stagger around
      // the backbeat, rimshot ticks answer the snare.
      kick: [0, 6, 10, 16, 22, 27],
      snare: [8, 24, 30],
      hat: [
        0, 3, 6, 8, 11, 14, { s: 15, d: 3 },
        16, 19, 22, 24, 27, 30, { s: 31, d: 3 },
      ],
      clap: [],
      openhat: [14, 26],
      tom: [],
      cowbell: [],
      rimshot: [3, 19, 28],
    },
  },
  dnb: {
    id: 'dnb',
    label: 'DnB',
    title: 'Drum & Bass',
    pattern: {
      // One bar: kick only on the 1, backbeat snare on 2 and again on the
      // 'and' after 3, ghost notes ride the clap voice in the 16th pockets
      // (the grid has no velocity, so the ghost lane borrows the clap),
      // hats on 8ths.
      kick: [0],
      snare: [4, 10],
      hat: [0, 2, 4, 6, 8, 10, 12, 14],
      clap: [7, 9, 13, 15],
      openhat: [],
      tom: [],
      cowbell: [],
      rimshot: [],
    },
  },
  jersey: {
    id: 'jersey',
    label: 'Jersey',
    title: 'Jersey Club',
    span: 32,
    repeat: 2,
    pattern: { kick: [0, 4, 8, 11, 16, 20, 24, 27, 30], snare: [], hat: [], clap: [], openhat: [], tom: [], cowbell: [] },
  },
  trap: {
    id: 'trap',
    label: 'Trap',
    span: 32,
    repeat: 2,
    pattern: {
      kick: [0, 10, 16, 26, 30],
      snare: [8, 24],
      // First bar rides eighths; the second runs sixteenths. { s, d: 3 } cells
      // are the closed-hat rolls — three hits squeezed into one step.
      hat: [
        0, 2, 4, 6, { s: 7, d: 3 }, 8, 10, 12, 14, { s: 15, d: 3 },
        16, 17, 18, 19, 20, 21, { s: 22, d: 3 }, 23, 24, 25, 26, 27, 28, 29, 30, { s: 31, d: 3 },
      ],
      clap: [],
      openhat: [4, 20],
      tom: [],
      cowbell: [],
    },
  },
  clear: {
    id: 'clear',
    label: 'Empty',
    pattern: { kick: [], snare: [], hat: [], clap: [], openhat: [], tom: [], cowbell: [] },
  },
};


export function repeatSpanSteps(mode, length) {
  const bars = Number(mode) || 0;
  const span = bars * PRESET_STEPS;
  return span > 0 && span < length ? span : 0;
}

export function repeatTargets(mode, length, step) {
  const span = repeatSpanSteps(mode, length);
  if (!span) return [step];
  const targets = [];
  for (let s = step % span; s < length; s += span) targets.push(s);
  return targets;
}

const DEFAULT_PATTERN = DRUM_PRESETS.break.pattern;

function cell(on = false, division = 1) {
  return { on: Boolean(on), division: division === 3 ? 3 : 1 };
}

function emptyGrid() {
  return Object.fromEntries(TRACKS.map(({ id }) => [id, Array.from({ length: STEPS }, () => cell())]));
}


/* ⋯ elided: withTimeout — promise race used only by the loader — see src/audio/drums.js:276-290 ⋯ */

export class DrumMachine {
  #tone;
  #voices = {};
  #slots = {};
  #buffers = {};
  #cursors = {};
  #sampleGains = {};
  #snareShape;
  #snareAir;
  #clapShape;
  #clapLead = 0;
  #sequence = null;
  #output;
  #pitch = 0;
  #grid = emptyGrid();
  #length = STEPS;
  #running = false;
  #onStep = null;
  #currentStep = -1;
  #sampleState = {
    mode: 'synth',
    usingSamples: false,
    fallback: true,
    tracks: Object.fromEntries(TRACKS.map(({ id }) => [id, 'synth'])),
    source: SAMPLE_LIBRARY.cdn,
    license: SAMPLE_LIBRARY.license,
  };


  constructor(engine, { pattern = DEFAULT_PATTERN } = {}) {
    this.#tone = engine.tone;
    this.#output = new this.#tone.Gain(1.35);


/* ⋯ elided: per-voice synth params (kick MembraneSynth C1-family, snare
NoiseSynth + shelf pair, hat/clap/cowbell/rimshot MetalSynth, openhat
MetalSynth A5, tom MembraneSynth B2) — tuning detail, see src/audio/drums.js:325-410 ⋯ */

    for (const [track, steps] of Object.entries(pattern)) {
      for (const step of steps) this.setStep(track, step, true);
    }

    this.#sequence = new this.#tone.Sequence(
      (time, step) => this.#tick(time, step),
      Array.from({ length: STEPS }, (_, i) => i),
      '16n',
    );
  }

  get output() {
    return this.#output;
  }

  get grid() {
    return this.#grid;
  }

  get length() {
    return this.#length;
  }

  setLength(length) {
    const next = normalizeLoopSteps(length);
    if (next === this.#length) return next;
    for (const row of Object.values(this.#grid)) {
      while (row.length < next) row.push(cell());
      if (row.length > next) row.length = next;
    }
    const wasRunning = this.#running;
    try {
      this.#sequence?.stop();
    } catch {
    }
    this.#sequence?.dispose();
    this.#length = next;
    this.#sequence = new this.#tone.Sequence(
      (time, step) => this.#tick(time, step),
      Array.from({ length: next }, (_, i) => i),
      '16n',
    );
    if (wasRunning) this.#sequence.start(0);
    return next;
  }

  get currentStep() {
    return this.#currentStep;
  }

  get clapLead() {
    return this.#clapLead;
  }

  get sampleState() {
    return {
      ...this.#sampleState,
      tracks: { ...this.#sampleState.tracks },
    };
  }

  onStep(callback) {
    this.#onStep = callback;
  }

  setStep(track, step, on, division = 1) {
    const row = this.#grid[track];
    if (!row || step < 0 || step >= this.#length) return null;
    row[step] = cell(on, division);
    return { ...row[step] };
  }

  cycleStep(track, step) {
    const current = this.#grid[track]?.[step];
    if (!current) return null;
    if (!current.on) return this.setStep(track, step, true, 1);
    if (current.division !== 3) return this.setStep(track, step, true, 3);
    return this.setStep(track, step, false, 1);
  }

  toggleStep(track, step) {
    const current = this.#grid[track]?.[step];
    return this.setStep(track, step, !current?.on, current?.division === 3 ? 3 : 1);
  }

  clear() {
    this.#grid = emptyGrid();
  }

  get running() {
    return this.#running;
  }

  get pitch() {
    return this.#pitch;
  }

  setPitch(semitones) {
    const next = Math.min(12, Math.max(-12, Math.round(Number(semitones) || 0)));
    if (next === this.#pitch) return this.#pitch;
    this.#pitch = next;
    const rate = Math.pow(2, next / 12);
    for (const [track, slots] of Object.entries(this.#slots)) {
      for (const slot of slots) {
        if (slot.source) {
          slot.source.playbackRate.setValueAtTime((SAMPLE_RATE[track] ?? 1) * rate, this.#tone.now());
        }
      }
    }
    return this.#pitch;
  }

  #pitched(note) {
    if (!this.#pitch) return note;
    return this.#tone.Frequency(note).transpose(this.#pitch).toNote();
  }

  start() {
    try {
      this.#sequence.stop();
    } catch {
    }
    this.#running = true;
    this.#sequence.start(0);
  }

  silence() {
    const when = Math.max(0, this.#tone.now());
    for (const slots of Object.values(this.#slots)) {
      for (const slot of slots) this.#chokeSlot(slot, when);
    }
    for (const voice of Object.values(this.#voices)) {
      try {
        voice.triggerRelease(when);
      } catch {
      }
    }
  }

  stop() {
    this.#running = false;
    try {
      this.#sequence.stop();
    } catch {
    }
    this.#currentStep = -1;
    this.#cancelPaints();
    this.#onStep?.(-1);
  }


/* ⋯ elided: #schedulePaint/#cancelPaints (Draw scheduling) — see src/audio/drums.js:594-611 ⋯ */

/* ⋯ elided: loadSamples — fetch/decode each TRACKS slot, slot gains, ready state — see src/audio/drums.js:612-672 ⋯ */

/* ⋯ elided: #chokeSlot/#triggerSample/#retriggerSynth — 3-slot buffer rotation with 8 ms choke — see src/audio/drums.js:673-735 ⋯ */

  #hit(track, time) {
    if (this.#triggerSample(track, time)) return;
    const voice = this.#voices[track];
    if (track === 'kick') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('C1'), time));
    else if (track === 'snare') this.#retriggerSynth(voice, time, () => voice.triggerAttack(time));
    else if (track === 'hat') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('G5'), time));
    else if (track === 'openhat') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('A5'), time));
    else if (track === 'tom') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('B2'), time));
    else if (track === 'cowbell') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('G5'), time));
    else if (track === 'clap') this.#retriggerSynth(voice, time, () => voice.triggerAttack(time));
    else if (track === 'rimshot') this.#retriggerSynth(voice, time, () => voice.triggerAttack(this.#pitched('G6'), time));
  }

  #tick(time, step) {
    this.#currentStep = step;
    const slice = 15 / (this.#tone.getTransport().bpm.value || 120);
    for (const { id } of TRACKS) {
      const slot = this.#grid[id][step];
      if (!slot?.on) continue;
      const hits = slot.division === 3 ? 3 : 1;
      for (let i = 0; i < hits; i += 1) this.#hit(id, time + (slice * i) / hits);
    }
    this.#schedulePaint(step, time);
  }


/* ⋯ elided: dispose — standard node teardown — see src/audio/drums.js:762-783 ⋯ */
```

## Host: where the grid lives — `src/views/host.js`

Loop/drum state init (host.js:224-264; the fx/peer middle is elided —
full block sits in 01) — `state.grid` is the shared 16-step mirror the
sequencer paints; `drumSteps/drumPreset/drumRepeat/noteSteps` feed both the
drum machine and the auto-bass roller:

```js
  const state = {
    grid: Object.fromEntries(
      TRACKS.map(({ id }) => [id, Array.from({ length: STEPS }, () => ({ on: false, division: 1 }))]),
    ),
    mode: 'chords',

/* ⋯ elided: mode/scale/fx/peers/undo fields — same block verbatim in 01-context-and-auto-bass.md — see src/views/host.js:229-257 ⋯ */

    drumSteps: STEPS,
    noteSteps: LOOP_STEPS,
    drumPreset: 'break',
    drumWrite: 'single',
    drumRepeat: DRUM_PRESETS.break.repeat ?? 1,
    drumPitch: 0,
  };
```

Outbound state → guest: `drumsPayload()` and the cell edit path
`setDrumCell`/`applyDrumCell` (host.js:662-760):

```js
  function drumsPayload() {
    return {
      steps: state.drumSteps,
      preset: state.drumPreset,
      repeat: state.drumRepeat,
      pitch: state.drumPitch,
      gridFmt: 'str',
      grid: Object.fromEntries(
        TRACKS.map(({ id }) => [
          id,
          (state.grid[id] || [])
            .slice(0, state.drumSteps)
            .map((slot) => (!slot?.on ? '0' : slot.division === 3 ? '3' : '1'))
            .join(''),
        ]),
      ),
    };
  }
```

```js
  function setDrumCell(track, step, value) {
    const row = state.grid[track];
    if (!row || step < 0 || step >= state.drumSteps) return false;
    const next = { on: Boolean(value?.on), division: value?.on && Number(value?.division) === 3 ? 3 : 1 };
    const prev = row[step];
    if (prev && prev.on === next.on && (prev.division || 1) === next.division) return false;
    row[step] = next;
    audio?.drums.setStep(track, step, next.on, next.division);
    drumGrid.paintCell(track, step);
    return true;
  }

  function markDrumEdited() {
    if (!state.drumPreset) return;
    state.drumPreset = '';
    markDrumPreset('');
  }

  function applyDrumCell(track, step, value) {
    let changed = false;
    for (const s of repeatTargets(state.drumRepeat, state.drumSteps, step)) {
      changed = setDrumCell(track, s, value) || changed;
    }
    if (!changed) return;
    markDrumEdited();
    queueDrumPush();
  }

  const drumGrid = createDrumGrid(el.sequencer, {
    tracks: TRACKS,
    steps: () => state.drumSteps,
    cell: (track, step) => state.grid[track]?.[step],
    cellPx: drumCellPx,
    iconFor: (track) => chipIcon(track.id),
    mirrorSpan: () => repeatSpanSteps(state.drumRepeat, state.drumSteps),
    writeMode: () => state.drumWrite,
    applyCell: applyDrumCell,
    onGesture: (phase) => {
      if (phase === 'end') flushDrumPush();
    },
    onZoom: applyDrumCellPx,
  });

  function renderSequencer() {
    if (el.drumsSheet.hidden) return;
    drumGrid.render();
  }

```

Preset + shared-length + BPM plumbing (host.js:971-998, 1967-1978,
2439-2485) — length changes rescale BOTH note loops and the drum grid:

```js
  function pickDrumPreset(id) {
    const preset = DRUM_PRESETS[id];
    if (!preset) return;
    state.drumPreset = id;
    state.drumRepeat = preset.repeat ?? 1;
    paintDrumEditRows();
    applyPattern(preset.pattern, preset.span);
    markDrumPreset(id);
    publishDrums();
  }

  function renderDrumPresets() {
    for (const row of [el.drumPresets, el.drumPresetsMain]) {
      if (!row) continue;
      row.replaceChildren();
      for (const preset of Object.values(DRUM_PRESETS)) {
        const button = pressable(`chip${preset.id === state.drumPreset ? ' is-picked' : ''}`);
        button.dataset.preset = preset.id;
        button.textContent = preset.label;
        button.title = preset.title || preset.label;
        button.addEventListener('click', () => pickDrumPreset(preset.id));
        row.append(button);
      }
    }
    markDrumPreset(state.drumPreset);
  }
```

```js
  function setSharedBpm(bpm) {
    state.bpm = Number(bpm);
    audio?.engine.setBpm(state.bpm);
    syncSamplerBpm();
    el.hostScreen.querySelectorAll('[data-group="bpm"]').forEach((row) => selectInRow(row, 'bpm', String(state.bpm)));
    syncPadPulse(Boolean(audio?.engine.transportRunning), transportAbsoluteStep(), { retune: true });
    publishHarmony();
    pulseNow(true);
  }

  el.hostScreen.querySelectorAll('[data-group="bpm"]').forEach((row) => {
    row.addEventListener('click', (event) => {
```

```js
  function setSharedLength(length, { duplicate = false, editor = 'host' } = {}) {
    const next = normalizeLoopSteps(length);
    if (next === state.noteSteps && next === state.drumSteps) {
      paintDrumLength();
      return next;
    }
    const previous = state.noteSteps;
    state.noteSteps = next;
    state.drumSteps = audio?.drums.setLength(next) ?? next;
    fitDrumRows(next);
    if (state.drumPreset && DRUM_PRESETS[state.drumPreset]) {
      const preset = DRUM_PRESETS[state.drumPreset];
      applyPattern(preset.pattern, preset.span);
    } else {
      tileDrumRepeat(duplicate && next > previous ? previous : 0);
      renderSequencer();
    }
    paintDrumEditRows();
    paintDrumLength();
    publishDrums();
    if (audio) {
      if (duplicate && next > previous) {
        const targets = snapshotOf(audio.loops.keys());
        if (targets.some((target) => target.events?.length)) pushEdit(editor, targets);
      }
      let copied = false;
      for (const recorder of audio.loops.values()) {
        const before = recorder.length;
        recorder.setLoopSteps(next, { duplicate });
        copied ||= recorder.length > before;
      }
      if (state.padMode === 'sampler') samplerUi.refreshErase();
      markAllLoopsDirty();
      shareLoop();
      if (copied) log('bars copied into the grown loop', 'loop');
    }
    setIconLabel(el.bars, barCountLabel(next));
    paintBar(audio?.engine.transportRunning ? litStep % Math.max(1, next) : parkedLoopStep());
    if (!el.notesSheet.hidden) paintHostRoll();
    publishHarmony();
    return next;
  }
```

## Controller mirror — `src/views/controller.js`

Guest-side drum state (controller.js:90-123, fx/peer middle elided) and
the cell apply path (controller.js:525-560):

```js
  const state = {
    mode: 'chords',
    root: 'C',
    scale: 'major',
    instrument: 'pad',

/* ⋯ elided: fx/levels/peers/sample fields — mirror of the host state block above — see src/views/controller.js:95-120 ⋯ */

    drumWrite: 'single',
    drums: { steps: DRUM_STEPS, preset: 'break', repeat: 1, grid: null, pitch: 0 },
```

```js
  function applyGuestDrumCell(track, step, value) {
    const write = {
      track,
      step,
      on: Boolean(value?.on),
      division: value?.on && Number(value?.division) === 3 ? 3 : 1,
    };
    pendingDrumWrites.push(write);
    let changed = false;
    for (const s of repeatTargets(state.drums.repeat, state.drums.steps, step)) {
      changed = setGuestDrumCell(track, s, write) || changed;
    }
    if (!changed) return;
    if (state.drums.preset) {
      state.drums.preset = '';
      paintGuestDrumPreset();
    }
  }

  function flushGuestDrumWrites() {
    if (!pendingDrumWrites.length) return;
    socket.sendControl({ drumSet: pendingDrumWrites.splice(0) });
  }

  const drumGrid = createDrumGrid(el.drumSequencer, {
    tracks: TRACKS,
    steps: () => state.drums.steps,
    cell: (track, step) => state.drums.grid[track]?.[step],
    cellPx: guestDrumCellPx,
    iconFor: (track) => chipIcon(track.id),
    mirrorSpan: () => repeatSpanSteps(state.drums.repeat, state.drums.steps),
    writeMode: () => state.drumWrite,
    applyCell: applyGuestDrumCell,
    onGesture: (phase) => {
      if (phase === 'flush' || phase === 'end') flushGuestDrumWrites();
    },
```

Guest preset/repeat sends (controller.js:601-660) and the inbound
`applyHostDrums` rebuild (controller.js:675-741):

```js
  function pickGuestDrumPreset(id) {
    const preset = DRUM_PRESETS[id];
    if (!preset) return;
    state.drums.preset = id;
    state.drums.repeat = preset.repeat ?? 1;
    applyGuestPattern(preset.pattern, preset.span);
    paintGuestDrumPreset();
    paintGuestDrumEditRows();
    drumGrid.render();
    socket.sendControl({ drumPreset: id });
  }

  function tileGuestDrumRepeat() {
    const span = repeatSpanSteps(state.drums.repeat, state.drums.steps);
    if (!span) return;
    for (const { id } of TRACKS) {
      const row = state.drums.grid[id];
      for (let s = span; s < state.drums.steps; s += 1) {
        const src = row[s % span];
        row[s] = { on: Boolean(src?.on), division: src?.division === 3 ? 3 : 1 };
      }
    }
  }

  function paintGuestDrumEditRows() {
    el.drumWriteRow?.querySelectorAll('[data-write]').forEach((chip) => {
      chip.classList.toggle('is-picked', chip.dataset.write === state.drumWrite);
    });
    el.drumRepeatRow?.querySelectorAll('[data-repeat-bars]').forEach((chip) => {
      const mode = chip.dataset.repeatBars;
      const picked = String(state.drums.repeat) === mode;
      const bars = mode === 'off' ? 0 : Number(mode) || 0;
      setControlEnabled(chip, bars === 0 || bars * 16 < state.drums.steps || picked);
      chip.classList.toggle('is-picked', picked);
      chip.setAttribute('aria-pressed', picked ? 'true' : 'false');
    });
  }

  function setGuestDrumRepeat(mode) {
    const next = mode === 'off' || mode === '0' || mode === 0 ? 'off' : Math.min(2, Math.max(1, Number(mode) || 1));
    state.drums.repeat = next;
    paintGuestDrumEditRows();
    if (next !== 'off') tileGuestDrumRepeat();
    drumGrid.render();
    socket.sendControl({ drumRepeat: next });
  }

  function paintGuestBpm() {
    el.drumsSheet?.querySelectorAll('[data-bpm]').forEach((chip) => {
      chip.classList.toggle('is-picked', chip.dataset.bpm === String(state.bpm));
    });
  }

  function paintGuestDrumLength() {
    el.drumLengthRow?.querySelectorAll('[data-steps]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.steps) === state.drums.steps);
    });
  }

  let guestPitchDrag = false;
```

```js
  function applyHostDrums(d) {
    const prevSteps = state.drums.steps;
    const prevRepeat = state.drums.repeat;
    let changed = false;
    if (Number.isFinite(Number(d.steps))) {
      const next = Math.max(16, Math.round(Number(d.steps)));
      if (next !== state.drums.steps) {
        state.drums.steps = next;
        changed = true;
      }
    }
    if (typeof d.preset === 'string' || d.preset === '') {
      const next = d.preset || '';
      if (next !== state.drums.preset) {
        state.drums.preset = next;
        changed = true;
      }
    }
    if (d.repeat === 'off' || Number(d.repeat) > 0) {
      const next = d.repeat === 'off' ? 'off' : Math.min(2, Math.max(1, Number(d.repeat)));
      if (next !== state.drums.repeat) {
        state.drums.repeat = next;
        changed = true;
      }
    }
    if (Number.isFinite(Number(d.pitch))) {
      const next = Math.min(12, Math.max(-12, Math.round(Number(d.pitch))));
      if (next !== state.drums.pitch) {
        state.drums.pitch = next;
        changed = true;
        syncGuestDrumPitch();
      }
    }
    if (d.grid && typeof d.grid === 'object') {
      for (const { id } of TRACKS) {
        const raw = d.grid[id];
        const isStr = typeof raw === 'string';
        const row = isStr ? raw : Array.isArray(raw) ? raw : [];
        const target = state.drums.grid[id] || (state.drums.grid[id] = []);
        for (let i = 0; i < row.length; i += 1) {
          const cell = row[i];
          const next = isStr
            ? { on: cell !== '0', division: cell === '3' ? 3 : 1 }
            : { on: Boolean(cell?.on), division: cell?.division === 3 ? 3 : 1 };
          const prev = target[i];
          if (prev && prev.on === next.on && (prev.division || 1) === next.division) continue;
          target[i] = next;
          changed = true;
        }
        if (target.length !== row.length) {
          target.length = row.length;
          changed = true;
        }
      }
    }
    if (!changed) return;
    ensureGuestDrumRows();
    paintGuestDrumPreset();
    paintGuestDrumEditRows();
    paintGuestDrumLength();
    if (el.drumsSheet.hidden) return;
    if (state.drums.steps !== prevSteps || state.drums.repeat !== prevRepeat) drumGrid.render();
    else drumGrid.paintAll();
  }
```

BPM send (controller.js:769-790):

```js
  el.drumsSheet?.querySelector('[data-group="bpm"]')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-bpm]');
    if (!chip || chip.getAttribute('aria-disabled') === 'true') return;
    socket.sendControl({ bpm: Number(chip.dataset.bpm) });
  });
  el.drumAdvCheck?.addEventListener('change', () => {
    const on = Boolean(el.drumAdvCheck.checked);
    if (el.drumAdvPanel) el.drumAdvPanel.hidden = !on;
    if (!on && state.drumWrite !== 'single') {
      state.drumWrite = 'single';
      paintGuestDrumEditRows();
    }
  });
  el.drumLengthRow?.querySelectorAll('[data-steps]').forEach((chip) => {
    bindHoldTap(chip, {
      arm: () => (Number(chip.dataset.steps) > state.drums.steps ? 'is-arming--dup' : ''),
      onTap: () => socket.sendControl({ drumLength: Number(chip.dataset.steps) }),
      onHold: () => socket.sendControl({ drumLength: Number(chip.dataset.steps), duplicate: true }),
    });
```
