# 04 — Guest Controller & Audio Architecture

> Self-contained digest: how a guest device runs with **zero Tone.js** — the controller boot, the touch path to `sendTouch`, the `host:state` / `host:loop` / `host:pulse` sync machinery, the socket layer, the host's inbound `handleTouch`/`shareLoop`, the lazy Tone loader in `main.js`, and the synth's voice-pool footprint for evaluating a guest-side cue synth. Code is verbatim; line ranges cite the source file.

## Guest boot: no audio, period

`controller.js:1-13` — the file header says it: no audio, harmony comes from the host, the caption reuses the host's own `resolveGesture`. The import list is the whole proof — every audio import is a *pure* helper (scales, names, `padNoteMarks`, `pitchChoice`) or a constants module (`SAMPLE_BANK`, `FX_COLORS`, `TRACKS`, `DRUM_PRESETS`); no `Tone`, no `AudioContext`, no synth classes:

```js
/**
 * CONTROLLER view (guest phone): no audio and no page zoom.
 * The page can scroll vertically. Harmony comes from the host.
 * The caption uses the same resolveGesture function the host plays.
 */

import { TouchPad, TouchPadRenderer } from '../ui/touch-pad.js';
import { INSTRUMENT_COLORS, INSTRUMENT_IDS, INSTRUMENTS, LOOP_STEPS, NOTE_NAMES, SCALE_LABELS, SCALES, SAMPLER_INSTRUMENT, defaultOctaves, extensionFromY, instrumentHomeMidi, midiInScale, normalizeInstrument, padNoteMarks, pitchChoice, resolveGesture, storedInstrument } from '../audio/synth.js';
import { SAMPLE_BANK, clampSampleVolume, defaultSampleParams, sampleMode } from '../audio/sampler.js';
import { FX_COLORS, FX_FULL_LABELS, FX_PAD_DIVISIONS, clampFx, defaultFxState, defaultLevels, instrumentFxSpecs, masterCutoffHz, masterHipassHz, REPEAT_ORDER } from '../audio/effects.js';
import { DEFAULT_MASTER_GAIN } from '../audio/engine.js';
import { TRACKS, DRUM_PRESETS, STEPS as DRUM_STEPS, tileCells, repeatTargets, repeatSpanSteps } from '../audio/drums.js';
import { JamSocket, EVENTS } from '../network/socket.js';
```

`controller.js:91-126` — the guest's `state` is a *shadow* of the host's: same field names, no grid write access of its own (`drums.grid` mirrors what `applyHostDrums` hands it), plus guest-local flags (`recording` follows the host's recorder flag, `lite` follows the advertised rig):

```js
  const state = {
    mode: 'chords',
    root: 'C',
    scale: 'major',
    instrument: 'pad',
    fxFor: 'pad',
    effects: defaultFxState(),
    levels: defaultLevels(),
    octaves: defaultOctaves(),
    audioReady: false,
    recording: false,
    transportRunning: false,
    marks: [],
    noteSteps: LOOP_STEPS,
    bpm: 120,
    masterFx: { division: '16n', cutoff: 0, hipass: 0, grit: 0, wah: 0, hold: false, volume: DEFAULT_MASTER_GAIN },
    padMode: 'notes',
    /** '' | 'edit' — the pad grid's tune/erase layer while in SMP mode. */
    samplerEdit: '',
    // Pad tuning mirrors the host's — the badges and drags are authoritative
    // over there, this copy just keeps the local grid responsive.
    sampleParams: defaultSampleParams(),
    // 'sampler' parks the roll on the lane view; anything else follows the
    // picked instrument.
    rollView: null,
    canUndo: false,
    canUndoAll: false,
    canRedo: false,
    peerId: null,
    drumWrite: 'single',
    drums: { steps: DRUM_STEPS, preset: 'break', repeat: 1, grid: null, pitch: 0 },
    /** True while the host runs the Lite rig — its FX chips are the trimmed set. */
    lite: false,
  };
```

## The touch path

`controller.js:1446-1482` — after `joinSession` the pad is live. The caption is computed locally through `resolveGesture` (identical math → identical label to what the host plays); a `fingerInstruments` map pins each pointer to the instrument it came down on so a mid-hold instrument switch can't re-voice a held finger:

```js
  let joined;
  try {
    joined = await socket.joinSession(code, name);
  } catch (error) {
    // A failed join must not leave the socket reconnecting in the
    // background — the screen it belonged to is already gone.
    socket.disconnect();
    throw error;
  }
  state.peerId = joined.peerId;
  setStatus(`${joined.name} · session ${joined.code}`, 'online');

  function caption(point) {
    return resolveGesture({
      x: point.x,
      y: point.y,
      mode: state.mode,
      root: state.root,
      scale: state.scale,
      instrument: state.instrument,
      octave: state.octaves[normalizeInstrument(state.instrument)],
      direction: point.direction,
    }).label;
  }

  /** Pointer id → instrument the finger came down on: an instrument switch
      mid-hold must not re-voice the held finger or write chord notes on the
      new pick. */
  const fingerInstruments = new Map();

  function touchPayload(point) {
    return {
      ...point,
      mode: state.mode,
      instrument: fingerInstruments.get(point.id) ?? state.instrument,
    };
  }
```

`controller.js:1484-1531` — the TouchPad handlers. Gate order: sampler mode returns early (grid has its own handlers), FX mode routes to `fxPadDown/Move/Up`, then `audioReady` gates the send. UI feedback (active class, glow, caption, zone paint) happens locally and immediately; only the send crosses the wire:

```js
  const pad = new TouchPad(el.pad, {
    locked: true,
    onStart: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadDown(point);
        return;
      }
      if (!state.audioReady) return;
      fingerInstruments.set(point.id, state.instrument);
      socket.sendTouch(touchPayload(point));
      el.pad.classList.add('is-active');
      renderer.update(point.id, point);
      setLabel(caption(point));
      paintZone(point.y);
    },
    onMove: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadMove(point);
        return;
      }
      if (!state.audioReady) return;
      renderer.update(point.id, point);
      setLabel(caption(point));
      paintZone(point.y);
      socket.sendTouch(touchPayload(point));
    },
    onEnd: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadUp(point);
        return;
      }
      renderer.update(point.id, null);
      if (!pad.activePointers.size) {
        el.pad.classList.remove('is-active');
        setLabel('—');
        paintZone(null);
      }
      if (!state.audioReady) {
        fingerInstruments.delete(point.id);
        return;
      }
      socket.sendTouch(touchPayload(point));
      fingerInstruments.delete(point.id);
    },
  });
```

## The socket layer

`socket.js:35-124` — the coalescing constants and event names:

```js
const CONTROL_THROTTLE_MS = 25;
/** One session request (create/join) may wait this long for a waking backend. */
const REQUEST_BUDGET_MS = 75000;
/** One emit+ack round-trip. Retried until the request budget runs out. */
const ACK_TIMEOUT_MS = 8000;
/* … */
export const EVENTS = {
  hostCreate: 'host:create',
  controllerJoin: 'controller:join',
  touch: 'controller:touch',
  control: 'controller:control',
  hostState: 'host:state',
  pulse: 'host:pulse',
  peerJoin: 'peer:join',
  peerLeave: 'peer:leave',
  sessionClosed: 'session:closed',
};
```

`socket.js:302-357` — the three outbound paths, each with its loss policy: `sendTouch` (moves volatile, down/up reliable), `sendControl` (always reliable, supersedes the pending volatile slot), `sendControlThrottled` (25 ms coalesced volatile per `controlSlotKey`), `pulse` (host → guests; `reliable` boundary ticks ride the ordered channel):

```js
  sendTouch(touch) {
    if (!this.#socket) return;
    const payload = { ...touch, clientTime: Date.now() };
    if (touch.type === 'move') this.#socket.volatile.emit(EVENTS.touch, payload);
    else this.#socket.emit(EVENTS.touch, payload);
  }

  sendControl(control) {
    if (!this.#socket || !control) return;
    // A reliable value supersedes whatever is queued for the same slot —
    // otherwise a stale volatile could flush after it and undo a release.
    this.#controlPending.delete(controlSlotKey(control));
    this.#socket.emit(EVENTS.control, control);
  }

  /**
   * Continuous controls (sliders, the guest FX pad) coalesce per target and
   * fly volatile — like move touches, a dropped frame only means the next
   * one lands sooner. Discrete edits keep using sendControl: the protocol
   * stays reliable where losing a message would corrupt state. The newest
   * value per slot always goes out when the throttle window opens.
   */
  sendControlThrottled(control) {
    if (!this.#socket || !control) return;
    this.#controlPending.set(controlSlotKey(control), control);
    const wait = CONTROL_THROTTLE_MS - (Date.now() - this.#controlSentAt);
    if (wait <= 0) this.#flushControls();
    else if (!this.#controlTimer) this.#controlTimer = setTimeout(() => this.#flushControls(), wait);
  }

  pulse(step, { reliable = false, running = true, bpm } = {}) {
    if (!this.#socket) return;
    const payload = { step, running: Boolean(running) };
    if (Number.isFinite(bpm)) payload.bpm = bpm;
    if (reliable) {
      payload.reliable = true;
      this.#socket.emit(EVENTS.pulse, payload);
    } else {
      this.#socket.volatile.emit(EVENTS.pulse, payload);
    }
  }
```

`socket.js:65-106` — `mergeSharedPatch`: the host's `#shared` accumulates every patch so `broadcastSnapshot()` can serve a full state to late joiners; `loopNotes` gets special handling — partial pushes merge only the players they carry, and the transient routing fields (`partial`/`prevV`/`addedFor`) never enter the accumulated copy:

```js
/**
 * Merge a live patch into the accumulated snapshot state. Plain objects merge
 * recursively so a minimal patch ({ masterFx: { cutoff } }) cannot wipe
 * sibling keys; arrays and scalars replace whole.
 */
function mergeSharedPatch(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'loopNotes' && isPatchObject(value)) {
      out.loopNotes = mergeLoopNotes(base?.loopNotes, value);
    } else {
      out[key] =
        isPatchObject(value) && isPatchObject(base?.[key]) ? mergeSharedPatch(base[key], value) : value;
    }
  }
  return out;
}

/**
 * #shared.loopNotes always keeps the FULL players map — broadcastSnapshot()
 * serves it to late joiners. A partial push only contributes its changed
 * players; the transient routing fields (partial/prevV/addedFor) never enter
 * #shared.
 */
function mergeLoopNotes(base, patch) {
  if (patch.partial) {
    const players = { ...(isPatchObject(base?.players) ? base.players : {}) };
    for (const [peerId, entry] of Object.entries(patch.players ?? {})) {
      if (entry == null) delete players[peerId];
      else players[peerId] = entry;
    }
    return {
      ...(isPatchObject(base) ? base : {}),
      v: patch.v,
      noteSteps: patch.noteSteps,
      canUndoAll: patch.canUndoAll,
      players,
    };
  }
  const { v, noteSteps, canUndoAll, players } = patch;
  return { v, noteSteps, canUndoAll, players };
}
```

## Guest state application

`controller.js:1279-1347` — one `host:state` handler dispatches every field. Highlights: lite flag swaps both the renderer and the FX chip specs; `masterFx` merges while a local drag owns the key (`dragKey`/`fxFingers` guards); a `bpm` change retunes the local 16th extrapolation:

```js
  socket.on(EVENTS.hostState, (payload) => {
    const previousRoot = state.root;
    const previousScale = state.scale;
    if (payload?.root && NOTE_NAMES.includes(payload.root)) state.root = payload.root;
    if (payload?.scale && SCALES[payload.scale]) state.scale = payload.scale;
    // A lite host advertises its trimmed FX set once — swap the chip specs
    // before the effects patch below repaints them.
    if (typeof payload?.lite === 'boolean' && payload.lite !== state.lite) {
      state.lite = payload.lite;
      renderer.setLite(payload.lite);
      el.screen.classList.toggle('is-lite', payload.lite);
      if (!el.fxSheet.hidden) renderGuestSliders();
      // The master sheet swaps its 3 sliders for the volume-only one.
      if (!el.masterSheet.hidden) renderGuestMaster();
    }
    if (payload?.masterFx && typeof payload.masterFx === 'object') {
      const next = payload.masterFx;
      const dragKey = guestMasterDrag?.dataset?.master;
      if (GUEST_DIVISIONS.has(next.division) && !fxFingers.size) state.masterFx.division = next.division;
      // Mid-gesture the finger's own hold flag is authoritative — except a
      // released flag: if the host dropped our hold (another finger took it,
      // a reconnect cleared it) the next move must re-send masterHold, or
      // the stutter silently never re-engages while the finger keeps moving.
      if (typeof next.hold === 'boolean' && (!fxFingers.size || next.hold === false)) {
        state.masterFx.hold = next.hold;
      }
      for (const key of ['cutoff', 'hipass', 'grit', 'wah', 'volume']) {
        if (!Number.isFinite(Number(next[key])) || dragKey === key) continue;
        if ((key === 'cutoff' || key === 'hipass') && fxFingers.size) continue;
        state.masterFx[key] = clampFx(next[key]);
      }
      syncGuestMasterSliders();
    }
    /* …effects merge (per-key, changed-gated repaint), levels, octaves… */
    if (Number.isFinite(Number(payload?.bpm))) {
      const next = Math.min(200, Math.max(40, Number(payload.bpm)));
      if (next !== state.bpm) {
        state.bpm = next;
        syncGuestPulse(el.pad.classList.contains('is-pulsing'), guestStep ?? 0, { retune: true });
        paintGuestBpm();
      }
    }
```

`controller.js:1266-1277` + `1379-1435` — the `loopNotes` pack machinery, the heart of guest sync. `loopPlayers` mirrors the host's player map; partial packs chain on `prevV` — a gap means a dropped frame, so instead of half-merging the guest asks the host for a full snapshot (`syncRequest` control); a version check skips rebuilding marks on an identical echo; and the pack also carries the authoritative `recording`/`canUndo` flags for *this* peer:

```js
  /** Last loopNotes version seen — identical echoes skip the note rebuild. */
  let hostLoopVersion = -1;
  /** playerId → loop entry — partial packs merge into it, full packs replace. */
  const loopPlayers = new Map();
  /** Set after a prevV gap until the full snapshot answering it lands. */
  let loopSyncPending = false;

  function requestLoopSync() {
    if (loopSyncPending) return;
    loopSyncPending = true;
    socket.sendControl({ syncRequest: true });
  }
```

```js
      const players = pack.players && typeof pack.players === 'object' ? pack.players : {};
      const version = Number(pack.v);
      const seenVersion = hostLoopVersion;
      // Partial packs chain on prevV and merge only the players they carry.
      // A gap means a frame was missed: keep the old map and ask the host
      // for a full snapshot rather than painting a half-merged state.
      let applied = true;
      if (pack.partial && Number.isFinite(version)) {
        if (pack.prevV === hostLoopVersion) {
          for (const [owner, entry] of Object.entries(players)) {
            if (entry == null) loopPlayers.delete(owner);
            else loopPlayers.set(owner, entry);
          }
        } else {
          applied = false;
          requestLoopSync();
        }
      } else if (!pack.partial) {
        loopPlayers.clear();
        for (const [owner, entry] of Object.entries(players)) loopPlayers.set(owner, entry);
        loopSyncPending = false;
      }
      if (Number.isFinite(version) && applied) hostLoopVersion = version;
      const mine = loopPlayers.get(state.peerId);
      state.canUndo = Boolean(mine?.canUndo);
      state.canUndoAll = Boolean(pack.canUndoAll);
      state.canRedo = Boolean(mine?.canRedo);
      // The host's recorder flag is authoritative — the Rec chip follows it,
      // not our local toggle, so a rejoin or a drifted tap can't desync it.
      if (typeof mine?.recording === 'boolean' && mine.recording !== state.recording) {
        state.recording = mine.recording;
        el.loop.classList.toggle('is-on', state.recording);
        el.loop.setAttribute('aria-pressed', state.recording ? 'true' : 'false');
        el.pad?.classList.toggle('is-recording', state.recording);
      }
      syncGuestHistory();
      // `v` bumps on the host only when the loop really changed, so an
      // identical echo (a snapshot after another guest joined) skips the
      // note rebuild and the pad/roll repaints entirely. Hosts without `v`
      // fall through to the old always-rebuild behaviour.
      if (applied && (!Number.isFinite(version) || version !== seenVersion)) {
        const marks = [];
        for (const [owner, entry] of loopPlayers) {
          for (const note of entry?.notes || []) marks.push({ ...note, owner });
        }
        state.marks = marks;
        syncPadMarks();
        syncClearEnabled();
        samplerUi.refreshErase();
        if (!el.notesSheet.hidden) {
          if ([...loopPlayers.values()].some((entry) => entry?.recording)) queueGuestNotes();
          else paintGuestNotes();
        }
        // A duplicate lights its fresh copies once they land — the strips
        // pick up is-selected whenever they render.
        const added = pack.addedFor?.[state.peerId];
        if (added?.length) selectRollNotes(el.noteTape, added);
```

`controller.js:225` — marks reach the pad through the same `padNoteMarks` pure function the host uses:

```js
    renderer.setMarks(padNoteMarks(state.marks, state.instrument));
```

## Host side: receiving the guest

`host.js:3333-3339` — `handleTouch` namespaces the finger (`peerId:id`) and feeds the same `soundTouch` the host's own pad uses — one code path for every finger regardless of origin:

```js
  function handleTouch(data) {
    const id = `${data.peerId}:${data.id}`;
    soundTouch({ ...data, id });
    if (data.type !== 'move') {
      log(`${data.name ?? 'guest'} · ${data.type} · x=${data.x.toFixed(2)} y=${data.y.toFixed(2)}`, 'touch');
    }
  }
```

`host.js:3270-3297` — `soundTouch` resolves instrument/mode defaults, attacks/moves/releases the voice, repaints, then writes the event into the owning player's recorder (`playerIdFromTouch` splits the `peerId:id` namespace) and marks the loop dirty:

```js
  function soundTouch(data) {
    if (!audio || !state.audioReady) return;
    const instrument = data.instrument ? normalizeInstrument(data.instrument) : String(data.id).startsWith('host:') ? state.instrument : 'pad';
    const payload = {
      ...data,
      instrument,
      mode: data.mode ?? state.mode,
      direction: data.direction === 'up' ? 'up' : 'down',
    };
    let gesture = null;
    if (payload.type === 'down') gesture = audio.synth.attack(payload);
    else if (payload.type === 'move') gesture = audio.synth.move(payload);
    else audio.synth.release(payload.id);
    paintTouch(payload.id, payload.type === 'up' ? null : { x: payload.x, y: payload.y });
    paintZone(payload.type !== 'up' && payload.mode === 'chords' ? payload.y : null);
    if (payload.type === 'up') padFingers.delete(payload.id);
    else padFingers.set(payload.id, { instrument, x: payload.x, y: payload.y });
    if (sameInstrument(instrument)) {
      if (gesture?.label) setLabel(gesture.label);
      else if (payload.type === 'up' && !selectedFingerHeld()) setLabel('—');
    }
    const playerId = playerIdFromTouch(payload.id);
    const wrote = recorderFor(playerId)?.capture(payload, gesture);
    if (wrote === 'chord' || wrote === 'note') {
      markLoopDirty(playerId);
      refreshLoops(true);
    }
  }
```

`host.js:2605-2645` — `shareLoop` packs every player's `notes()` (coords rounded to 3 decimals) into the `loopNotes` map, versions it, and flags partial pushes with `prevV` — the exact fields the guest's merge logic reads:

```js
  /** Wire notes carry 3-decimal positions — plenty for the guest roll. */
  function wireNote(note) {
    return { ...note, x: Math.round(note.x * 1000) / 1000, y: Math.round(note.y * 1000) / 1000 };
  }

  /** Every player's loop, broadcast as one map so all editors see all notes. */
  function shareLoop() {
    if (!audio) return;
    const full = loopPushAll;
    loopPushAll = false;
    const players = {};
    const ids = full ? new Set([...audio.loops.keys(), ...ownPast.keys()]) : new Set(dirtyPlayers);
    dirtyPlayers.clear();
    for (const playerId of ids) {
      const recorder = audio.loops.get(playerId);
      players[playerId] = {
        notes: (recorder?.notes() ?? []).map(wireNote),
        noteSteps: recorder?.loopSteps ?? state.noteSteps,
        canUndo: Boolean(ownPast.get(playerId)?.length),
        canRedo: Boolean(ownFuture.get(playerId)?.length),
        recording: Boolean(recorder?.isRecording),
      };
    }
    const addedFor = pendingAdded.size ? Object.fromEntries(pendingAdded) : undefined;
    pendingAdded.clear();
    const pack = {
      v: ++loopVersion,
      noteSteps: state.noteSteps,
      players,
      canUndoAll: globalPast.length > 0,
      addedFor,
    };
    // A partial push is based on the previous version — a guest whose
    // hostLoopVersion differs knows it missed a frame and asks to resync.
    if (!full) {
      pack.partial = true;
      pack.prevV = loopVersion - 1;
    }
    socket.broadcastState({ loopNotes: pack });
    syncPadMarks();
  }
```

(`host.js:2647-2659` — a recording burst can land a note per grid step, so the broadcast is collapsed to ~80 ms: guests get the latest map once instead of every note.)

## Entry & the lazy Tone boundary

`main.js:15-26, 109-120` — Tone.js (~1.5 MB UMD) is fetched **only** on host entry; `enterController` never touches it. The guest's entire JS cost is the view module + socket.io:

```js
/** Tone.js is ~1.5 MB of UMD and only the host evaluates it — fetch on demand, not for guest phones. */
const TONE_SRC = 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js';
```

```js
async function enterHost(lite = false) {
  // Tone installs itself as a global, so it must finish before host.js runs.
  // Warming it at role entry hides the CDN delay behind the "Start sound" tap.
  const token = ++entryToken;
  setHostLoading(true);
  try {
    await Promise.all([loadScript(TONE_SRC, 30000), ensureSocketIo()]);
    const { createHostView } = await import('./views/host.js');
    /* …reset screen, createHostView({ lite })… */
```

`main.js:272-276` — the lite heuristic a host uses to pick the small rig (`?lite=1|0` overrides):

```js
/** Weak-device heuristic for the lite default; ?lite=1|0 overrides it. */
function detectLiteHost() {
  const cores = Number(navigator.hardwareConcurrency) || 8;
  const memory = Number(navigator.deviceMemory) || 8;
  return cores <= 4 || memory <= 4;
}
```

## Evaluating a guest-side cue synth

If a guest ever needs local audio (e.g. a low-latency touch cue), the honest cost model lives in `synth.js` + `effects.js`:

- **Tone.js itself is the dominant cost** — ~1.5 MB UMD fetch + AudioContext + the transport clock. A cue synth doesn't need Tone at all: a raw `OscillatorNode`→`GainNode`→destination is ~20 lines and matches the app's "no deps" style. `resolveGesture` already computes `frequencies` for free on the guest.
- If Tone *were* adopted, the voice-pool knobs already exist — `synth.js:767-774` shows the lite profile halves pools and shortens tails:

```js
    /** Lite halves the voice pools; the smallest one still fits a 9th chord. */
    const poly = lite?.lowPolyphony
      ? { pad: 8, organ: 8, kalimba: 5, synth: 6 }
      : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
    /** Lite runs one oscillator per note instead of a detuned fat stack. */
    const fat = lite?.singleFat ? 1 : 0;
    /** Lite cuts the pad tail: a released voice still burns an oscillator. */
    const padRelease = lite?.shortTails ? 1.4 : 2.2;
```

- `effects.js:43-54` — the full lite flag set quantifies the rest of a thin rig (24 kHz context, no convolvers, 1.5× DPI cap, ~21 Hz coarse touch, 30 fps paint cap) — a guest cue needs none of the FX half of this list.

The architectural takeaway: the wire already carries everything a cue needs — `{x, y, direction, mode, instrument}` → `resolveGesture` → `frequencies` — and `state.audioReady`/`marks`/`bpm` arrive via `host:state`. The blocker is only the transport-clock problem (a local cue can't know the loop step without `host:pulse` extrapolation, which `controller.js:1000-1003` already maintains via `guestTickBpm`).

## Takeaways

- Guest = pure-JS shadow state + canvas UI + socket. Zero Tone.js, zero AudioContext — even the chord caption is computed by the host's own `resolveGesture`.
- Loss policy is per-message-type: touch `move`, control sliders and live pulse ticks are volatile (newest wins); touch down/up, discrete controls, and `reliable` boundary pulses are ordered.
- `loopNotes` is versioned (`v`/`prevV`/`partial`) — guests merge partials, request a full snapshot on a gap, and skip rebuilds on identical echoes.
- Host treats guest touches identically to its own (`soundTouch`), namespaced by `peerId:pointerId` into per-player recorders; `shareLoop` rebroadcasts every player's `notes()` collapsed to ~80 ms.
