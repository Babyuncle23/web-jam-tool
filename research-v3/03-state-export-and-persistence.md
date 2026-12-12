# 03 — State, Export & Persistence

> Self-contained digest: the host `state` object field by field, the recorder event structure, a Node-computed JSON byte-size estimate for a realistic 2-bar and 4-bar multi-player jam, the export pipeline (`export-loop.js`, the export sheet, `exportSnapshot`), and where persistence does and does not live (`main.js`, `server.js`). Code is verbatim; line ranges cite the source file.

## The host `state` object

`host.js:225-270` — every mutable session field, in one literal. `grid` is the drum grid (8 tracks × STEPS cells `{on, division}`); loop/note lengths are `drumSteps`/`noteSteps` (separate: drums and note loops can be different lengths); everything else is a scalar, a flags object, or a `Map`/`Set`:

```js
  const state = {
    grid: Object.fromEntries(
      TRACKS.map(({ id }) => [id, Array.from({ length: STEPS }, () => ({ on: false, division: 1 }))]),
    ),
    mode: 'chords',
    root: 'C',
    scale: 'major',
    instrument: 'pad',
    // Instrument whose sliders the More sheet shows — follows the card it
    // was opened from, not always the playing instrument.
    fxFor: 'pad',
    bpm: 120,
    peers: new Map(),
    effects: defaultFxState(),
    levels: defaultLevels(),
    octaves: defaultOctaves(),
    mute: { pad: false, bass: false, organ: false, kalimba: false, synth: false, drums: false },
    solo: { pad: false, bass: false, organ: false, kalimba: false, synth: false, drums: false },
    masterFx: { division: '16n', cutoff: 0, hipass: 0, grit: 0, wah: 0, hold: false, volume: DEFAULT_MASTER_GAIN },
    padMode: 'notes',
    // Every voice id Auto ever wrote — undo can bring a rolled line back, so
    // the whole history is what a re-roll removes, not just the newest take.
    autoBassIds: new Set(),
    // Re-roll deck position + the harmony/rhythm context the last roll heard.
    // A changed context (spans, drum grid, BPM, key, loop length) rewinds the
    // deck to variant 0; a same-context tap walks it forward.
    autoBassRollIdx: 0,
    autoBassContextKey: '',
    // 'sampler' parks the roll on the lane view; anything else follows the
    // pad instrument.
    rollView: null,
    /** '' | 'edit' — the pad grid's tune/erase layer while in SMP mode. */
    samplerEdit: '',
    sampleParams: defaultSampleParams(),
    activeTouches: new Set(),
    audioReady: false,
    audioError: null,
    booting: false,
    lastRemote: null,
    drumSteps: STEPS,
    noteSteps: LOOP_STEPS,
    drumPreset: 'break',
    drumWrite: 'single',
    drumRepeat: DRUM_PRESETS.break.repeat ?? 1,
    drumPitch: 0,
  };
```

`host.js:271-279` — the initial drum preset is tiled into `state.grid` at boot; all live audio objects sit behind one nullable `audio` handle:

```js
  const initialPreset = DRUM_PRESETS[state.drumPreset];
  for (const track of TRACKS) {
    for (const [step, division] of tileCells(initialPreset.pattern[track.id] ?? [], state.drumSteps, initialPreset.span)) {
      state.grid[track.id][step] = { on: true, division };
    }
  }

  /** @type {{ engine: AudioEngine, drums: DrumMachine, synth: TouchSynth, bus: …, drumsFx: …, loops: Map<string, PerformanceRecorder> } | null} */
  let audio = null;
```

Note what's **not** in `state`: the recorded notes themselves. Those live in `audio.loops: Map<playerId, PerformanceRecorder>` — one recorder per player, built on demand (`host.js:2022-2029`):

```js
  function recorderFor(playerId) {
    if (!audio || !playerId) return null;
    let recorder = audio.loops.get(playerId);
    if (!recorder) {
      recorder = new PerformanceRecorder(audio.engine, audio.synth, {
        playerId,
        sampler: audio.sampler,
        loopSteps: state.noteSteps,
      /* … */
```

## The recorder event structure (recap)

Digest 01 has the full picture; the shape that matters for sizing is the stored event — a small flat object, `type: 'on' | 'up'`, written by `capture()`/`captureHit()`/`addNote()`:

```js
{ voiceId: '37#2', step: 18, type: 'on', x: 0.417, y: 0.802,
  mode: 'single', instrument: 'kalimba', direction: 'down', degree: 9,
  midi: undefined, group: '37#2@1' /* chord members only */,
  sample: 'boombap' /* sampler hits only */,
  frac: 0.4 /* gate-hit note-offs only, sub-step fraction */ }
```

Two wire/consumer formats derive from it:

- `notes()` rows — `{voiceId, x, y, instrument, mode, degree, midi, sample, group, step, endStep}` — what `host:loop` packs, the pad marks, auto-bass and exports consume.
- `exportEvents()` — the raw `on`/`up` list — the export snapshot's `players[]` and the undo unit.

## Byte-size estimate (measured in Node)

Rather than estimate by hand, a synthetic jam was built and `JSON.stringify`'d. Profile per 2 bars of 3 players — the density matches a real session (a chords take writes one `group` member per chord tone; an auto-bass roll writes ~12 `placed:` notes; gate/oneshot sampler taps write hit pairs):

| 32 steps (2 bars) | host | guest-a | guest-b |
|---|---|---|---|
| chord takes | 3 (11 member notes) | 1 (3) | — |
| single takes | 2 | 2 | 3 |
| auto-bass notes | 12 | — | — |
| sampler hits | 2 | — | 1 |

→ **36 notes / 72 raw events** at 2 bars; doubled to **72 notes / 144 events** at 4 bars. Measured results (`Buffer.byteLength(JSON.stringify(...))`, `zlib.gzipSync` level 9):

```
JAM 32-step (2 bars), 3 players: 36 notes / 72 raw events
  loopNotes pack (notes rows):    raw 4638 B | compact 1900 B | gzip 637 B
  export snapshot (raw events):   raw 21385 B | gzip 1526 B
JAM 64-step (4 bars), 3 players: 72 notes / 144 raw events
  loopNotes pack (notes rows):    raw 9039 B | compact 3809 B | gzip 939 B
  export snapshot (raw events):   raw 42464 B | gzip 2339 B
```

Where:

- **`loopNotes` pack** is what `shareLoop()` broadcasts — `{v:7, noteSteps, players:{id:{notes:[notes() rows, coords rounded to 3 decimals], noteSteps, canUndo, canRedo, recording}}}`. ~4.6 KB for a 2-bar jam, ~9 KB for 4 bars — comfortably inside one socket frame; the "compact" column is the same rows as positional arrays (~55% smaller), shown only to quantify the JSON key overhead, since the wire keeps named keys.
- **Export snapshot** adds `players[]` = raw `exportEvents()` lists (on+up pairs carry more fields per entry), plus drums/effects/levels/octaves/mute/solo/masterFx/drumPitch/sampleParams — hence ~21 KB raw at 2 bars, ~42 KB at 4 bars. This stays in-page (it feeds `buildLoopMidi`/`renderLoopAudio`), so raw size is the working number; the gzip column shows what it would cost over the wire.
- Scaling is linear in notes for `notes()` rows (~125 B/note raw, ~53 B/note compact) and roughly linear in events for the snapshot (~290 B/event raw). A dense 8-player 4-bar jam (~4× this) lands near **~36 KB loop pack / ~170 KB export** — still trivially small; there is no compression pressure.

## The export pipeline

`export-loop.js:1-44` — the file's contract: MIDI is the layout, WAV/MP3 is an offline render of the same rig (not a mic recording), and sampler pads are excluded by default for licensing:

```js
/**
 * Loop export. MIDI is the layout. WAV is an offline mix of the same
 * instrument, drum, and master chain, including the limiter. Not a recording
 * of the live speakers. Sampler pads render only when `spec.includeSamples`
 * is set — the meme sounds are not cleared for commercial use, so the
 * default WAV is built without them (no PadSampler is even created).
 */
import { DrumMachine, TRACKS } from './drums.js';
import { createDrumBus, createInstrumentBus, createMasterFx, clampFx } from './effects.js';
import { PerformanceRecorder, SAMPLER_INSTRUMENT, TouchSynth, normalizeInstrument, resolveGesture } from './synth.js';
import { PadSampler } from './sampler.js';

export const REPEAT_GUARD = 128;
const PPQ = 480;
const DRUM_NOTES = { kick: 36, snare: 38, hat: 42, clap: 39, openhat: 46, tom: 45, cowbell: 56, rimshot: 37 };
const INSTRUMENT_CHANNEL = { pad: 0, bass: 1, organ: 2, kalimba: 3, synth: 4 };

export function loopSeconds(bpm, steps) {
  const tempo = Math.min(200, Math.max(40, Number(bpm) || 96));
  const length = Math.max(1, Math.round(Number(steps) || 1));
  return (length / 4) * (60 / tempo);
}

export function readRepeats(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > REPEAT_GUARD) return null;
  return number;
}
```

`export-loop.js:96-135` — `buildLoopMidi` walks the `notes()` rows × repeats: each note's step span becomes MIDI ticks (PPQ 480, one 16th = 120 ticks), resolved through `resolveGesture` → `noteMidis`; the drum grid writes one note per `on` cell:

```js
export function buildLoopMidi({
  /* notes, drums, steps, bpm, repeats, root, scale, octaves */
}) {
  const times = readRepeats(repeats) ?? 1;
  const length = Math.max(1, Math.round(steps));
  const ticksPerStep = PPQ / 4;
  const loopTicks = length * ticksPerStep;
  const tempo = Math.min(200, Math.max(40, Number(bpm) || 96));
  const events = [];
  const add = (tick, bytes) => events.push({ tick: Math.max(0, tick), bytes });
  /* …for each repeat copy:
      for each note: stepSpan(start,end,length) → noteOn/noteOff pairs per midi
      for each drum track: on-cells → fixed DRUM_NOTES pitch hits… */
}
```

`export-loop.js:201-282` — `renderLoopAudio` rebuilds the entire host chain inside `tone.Offline`: limiter ← masterFx ← compressor ← master gain ← {instrument bus, drum bus, sampler}; per-player `PerformanceRecorder`s are rehydrated with `restoreEvents(bundle.events)` so *raw events*, not just note rows, reproduce the loop:

```js
export async function renderLoopAudio(tone, spec) {
  const times = readRepeats(spec.repeats);
  if (!times) throw new Error('Repeats must be a whole number from 1 to 128.');
  const seconds = loopSeconds(spec.bpm, spec.steps) * times;
  const rendered = await tone.Offline(async () => {
    const context = tone.getContext();
    if (Number(context.lookAhead) > 0) context.lookAhead = 0;
    tone.getTransport().bpm.value = Math.min(200, Math.max(40, Number(spec.bpm) || 96));
    const limiter = new tone.Limiter(-2).toDestination();
    const compressor = new tone.Compressor({ threshold: -16, ratio: 2.2, attack: 0.012, release: 0.22, knee: 8 });
    const masterFx = createMasterFx(tone, spec.bpm);
    masterFx.setDivision(spec.masterFx?.division || '16n');
    masterFx.setCutoff(spec.masterFx?.cutoff || 0);
    masterFx.setCrush(spec.masterFx?.grit || 0);
    masterFx.setWah(spec.masterFx?.wah || 0);
    compressor.connect(masterFx.input);
    masterFx.output.connect(limiter);
    const master = new tone.Gain(clampFx(spec.masterFx?.volume ?? 0.78)).connect(compressor);
    const engine = { tone };
    const bus = createInstrumentBus(tone);
    const drumsFx = createDrumBus(tone);
    const sampler = spec.includeSamples ? new PadSampler(engine, { params: spec.sampleParams, eager: true }) : null;
    await Promise.all([bus.ready, drumsFx.ready, sampler?.ready]);
    const synth = new TouchSynth(engine, bus, { root: spec.root, scale: spec.scale });
    for (const [id, octave] of Object.entries(spec.octaves || {})) synth.setInstrumentOctave(id, octave);
    const drums = new DrumMachine(engine);
    drums.setLength(spec.steps);
    drums.setPitch(spec.drumPitch || 0);
    drums.output.connect(drumsFx.input);
    drumsFx.output.connect(master);
    bus.mix.connect(master);
    sampler?.output.connect(master);
    /* …per-instrument FX/levels, mute/solo, drum cells… */
    const players = new Map();
    for (const bundle of spec.players || []) {
      const recorder = new PerformanceRecorder(engine, synth, {
        playerId: bundle.playerId,
        loopSteps: spec.steps,
        sampler,
      });
      recorder.restoreEvents(bundle.events || []);
      players.set(bundle.playerId, recorder);
    }
    tone.getTransport().bpm.value = spec.bpm;
    drums.start();
    tone.getTransport().start(0);
    return { drums, synth, bus, drumsFx, masterFx, limiter, compressor, master, players };
  }, seconds, 2, 44100);
  return rendered;
}
```

## The export sheet

`index.html:406-428` — one `.fx-sheet` card: repeats input, samples-exclusion checkbox (checked = memes kept out), MIDI button, WAV/MP3 carousel, Done:

```html
      <div id="host-export-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card">
          <h2>Export</h2>
          <label class="fx-slider" for="export-repeats">
            <span>Repeats</span>
            <input id="export-repeats" type="number" min="1" step="1" value="1" inputmode="numeric" />
          </label>
          <p class="export-hint">The loop, played this many times. MIDI is the layout. WAV/MP3 is an offline mix.</p>
          <label class="adv-check" for="export-samples">
            <input id="export-samples" type="checkbox" checked />
            <span>Keep meme samples out of the audio file</span>
          </label>
          <p class="export-hint export-hint--warn">Uncheck to bake sampler pads into the audio file — that audio is not cleared for commercial use.</p>
          <p id="export-error" class="splash__error" role="alert" hidden></p>
          <button id="export-midi" class="btn btn--ghost btn--xl" type="button">MIDI</button>
          <div class="inst-carousel export-format" role="group" aria-label="Audio format">
            <button class="btn btn--ghost inst-carousel__arrow" type="button" data-export-cycle="-1" aria-label="Previous format"></button>
            <button id="export-wav" class="btn btn--ghost inst-carousel__name" type="button" aria-live="polite">WAV</button>
            <button class="btn btn--ghost inst-carousel__arrow" type="button" data-export-cycle="1" aria-label="Next format"></button>
          </div>
          <button id="export-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>
```

`host.js:3090-3124` — `exportSnapshot()` is the whole session flattened to plain JSON: flat `notes` for MIDI, per-player raw `events` for the offline renderers, drum cells trimmed to `noteSteps`, plus every state field the render chain needs:

```js
  function exportSnapshot() {
    const steps = state.noteSteps;
    const notes = [];
    const players = [];
    if (audio) {
      for (const recorder of audio.loops.values()) {
        notes.push(...recorder.notes());
        players.push({ playerId: recorder.playerId, events: recorder.exportEvents() });
      }
    }
    const drums = {};
    for (const track of TRACKS) {
      drums[track.id] = (state.grid[track.id] || []).slice(0, steps).map((slot) => ({
        on: Boolean(slot?.on),
        division: slot?.division === 3 ? 3 : 1,
      }));
    }
    return {
      bpm: state.bpm,
      steps,
      notes,
      drums,
      players,
      root: state.root,
      scale: state.scale,
      effects: state.effects,
      levels: state.levels,
      octaves: state.octaves,
      mute: state.mute,
      solo: state.solo,
      masterFx: { ...state.masterFx },
      drumPitch: state.drumPitch,
      sampleParams: state.sampleParams,
    };
  }
```

`host.js:3132-3169` — open/close and the MIDI path; `export-loop.js` itself is lazy-loaded (`loadExportLoop()`):

```js
  el.exportOpen?.addEventListener('click', () => {
    loadExportLoop();
    showExportError('');
    el.exportSheet.hidden = false;
  });
  el.exportClose?.addEventListener('click', () => {
    el.exportSheet.hidden = true;
  });
  /* Audio export format cycles through EXPORT_FORMATS on the ‹ › arrows;
     the middle button is both the label and the action. `pendingExport`
     holds rendered bytes when the share sheet lost its user activation —
     the button then reads "Tap to save" and the next tap retries. */
  let exportFormat = EXPORT_FORMATS[0];
  let pendingExport = null;

  el.exportMidi?.addEventListener('click', async () => {
    const { buildLoopMidi, exportFile, readRepeats } = await loadExportLoop();
    const repeats = readRepeats(el.exportRepeats.value);
    if (!repeats) {
      showExportError('Use a whole number of repeats from 1 to 128.');
      return;
    }
    showExportError('');
    const bytes = buildLoopMidi({ ...exportSnapshot(), repeats });
    await exportFile(bytes, 'jam-loop.mid', 'audio/midi');
  });
```

`host.js:3171-3234` (abridged) — the audio path: render → encode (worker first, inline lamejs fallback) → `exportFile`; a share-sheet activation loss caches bytes in `pendingExport` so the next tap saves without re-rendering:

```js
  el.exportWav?.addEventListener('click', async () => {
    const { encodeAudioOffThread, exportFile, mp3Bytes, readRepeats, renderLoopAudio, wavBytes } =
      await loadExportLoop();
    if (pendingExport) {
      const result = await exportFile(pendingExport.bytes, pendingExport.filename, pendingExport.mime);
      if (result === 'retry') { el.exportWav.textContent = 'Tap to save'; return; }
      pendingExport = null;
      paintExportFormat();
      return;
    }
    /* …validate repeats; require globalThis.Tone… */
    const rendered = await renderLoopAudio(globalThis.Tone, {
      ...exportSnapshot(),
      repeats,
      includeSamples: el.exportSamples ? !el.exportSamples.checked : false,
    });
    if (format === 'mp3') {
      bytes = await encodeAudioOffThread(rendered, { format: 'mp3', kbps: 192, lameSrc: LAME_SRC });
      if (!bytes) {
        // The worker could not run — encode inline and load lamejs here.
        await loadScript(LAME_SRC, 30000);
        bytes = mp3Bytes(rendered);
      }
      filename = 'jam-loop.mp3';
    } else {
      bytes = (await encodeAudioOffThread(rendered, { format: 'wav' })) ?? wavBytes(rendered);
      filename = 'jam-loop.wav';
    }
    const result = await exportFile(bytes, filename, mime);
    if (result === 'retry') {
      pendingExport = { bytes, filename, mime };
      el.exportWav.textContent = 'Tap to save';
      return;
    }
  });
```

## Persistence — or rather, its absence

**Client.** `main.js` never touches `localStorage`/`sessionStorage`/IndexedDB — the only state that survives a reload is in the URL. `main.js:15-16` lazy-loads Tone (~1.5 MB, host only); `main.js:75-84` keeps *pristine DOM clones* of both screens so re-entering a role starts clean; `main.js:109-120` host entry = Tone + socket.io fetch, then the view module; `main.js:287-296` deep links:

```js
/** Tone.js is ~1.5 MB of UMD and only the host evaluates it — fetch on demand, not for guest phones. */
const TONE_SRC = 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js';
```

```js
const pristineScreens = {
  host: screens.host.cloneNode(true),
  controller: screens.controller.cloneNode(true),
};

function resetScreen(name) {
  const fresh = pristineScreens[name].cloneNode(true);
  screens[name].replaceWith(fresh);
  screens[name] = fresh;
}
```

```js
if (params.get('role') === 'host') {
  enterHost(liteCheck?.checked);
} else if (params.get('role') === 'controller' && params.get('code')) {
  document.getElementById('join-code').value = params.get('code').toUpperCase();
  enterController(params.get('code').toUpperCase()).catch((error) => { /* … */ });
}
```

(`?lite=1|0` overrides the `detectLiteHost` heuristic — `cores <= 4 || memory <= 4`, `main.js:272-276`.)

**Server.** `server.js:61-76` — sessions are a process-local `Map`, nothing else. No database, no disk writes, no replay log:

```js
/** @type {Map<string, { hostId: string, controllers: Set<string>, createdAt: number }>} */
const sessions = new Map();

const CODE_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY2346789';

function createCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('');
  } while (sessions.has(code));
  return code;
}

function room(code) {
  return `jam:${code}`;
}
```

Everything else in the server is relay + loss policy (`server.js:177-239`): `controller:touch` forwards to the host (`move` volatile — a dropped down/up would desync a take); `controller:control` is volatile only when *every* key is a continuous drag value; `host:pulse` forwards boundary ticks reliably and live ticks volatile; `host:state` fans out verbatim:

```js
  socket.on('controller:touch', (payload) => {
    /* …guard role/session… */
    const outgoing = { ...payload, peerId: socket.id, name: socket.data.name, serverTime: Date.now() };
    // Only 'move' is loss-tolerant — a dropped down/up would desync a take.
    if (payload?.type === 'move') emitVolatile(session.hostId, 'controller:touch', outgoing, socket.id);
    else io.to(session.hostId).emit('controller:touch', outgoing);
  });

  socket.on('controller:control', (payload) => {
    /* …guard… */
    // Volatile only when EVERY key is a continuous drag value — discrete
    // controls (notes, undo, syncRequest, ...) must never be dropped.
    const keys = payload && typeof payload === 'object' ? Object.keys(payload) : [];
    const volatile = keys.length > 0 && keys.every((key) => CONTINUOUS_CONTROL_KEYS.has(key));
    const outgoing = { ...payload, peerId: socket.id, name: socket.data.name };
    if (volatile) emitVolatile(session.hostId, 'controller:control', outgoing, socket.id);
    else io.to(session.hostId).emit('controller:control', outgoing);
  });

  socket.on('host:pulse', (payload) => {
    /* …guard… */
    const tick = { step: Number(payload?.step) || 0, running: Boolean(payload?.running) };
    const bpm = Number(payload?.bpm);
    if (Number.isFinite(bpm)) tick.bpm = bpm;
    // Live ticks may be dropped; boundary ticks (start/stop/bpm change/join)
    // are flagged reliable by the host and must ride the ordered channel.
    const reliable = payload?.reliable === true;
    if (reliable) {
      tick.reliable = true;
      socket.to(room(code)).emit('host:pulse', tick);
      return;
    }
    /* …volatile fan-out per member… */
  });

  socket.on('host:state', (payload) => {
    /* …guard… */
    socket.to(room(code)).emit('host:state', payload);
  });
```

## Takeaways

- `state` is ~25 fields of UI/session config; the *music* lives outside it in `audio.loops` (per-player `PerformanceRecorder`s) and `state.grid` (drums).
- A realistic 3-player jam serializes to ~5–9 KB of loop pack and ~21–42 KB of export JSON — small enough that the app's "no persistence" model has no size excuse; it's a product choice, not a constraint.
- Export = `exportSnapshot()` → `buildLoopMidi` (layout) or `renderLoopAudio` (offline re-render of the exact live chain). The sheet, the repeats guard, the samples opt-in, and the activation-retry `pendingExport` are all in `host.js:3132-3234`.
- Nothing persists: no client storage APIs, sessions are a server-side `Map`, and the only "save" is the export file itself.
