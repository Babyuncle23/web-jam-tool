/**
 * CONTROLLER view (guest phone): no audio and no page zoom.
 * The page can scroll vertically. Harmony comes from the host.
 * The caption uses the same resolveGesture function the host plays.
 */

import { TouchPad, TouchPadRenderer } from '../ui/touch-pad.js';
import { INSTRUMENT_COLORS, INSTRUMENT_IDS, INSTRUMENTS, LOOP_STEPS, NOTE_NAMES, SCALE_LABELS, SCALES, SAMPLER_INSTRUMENT, barCountLabel, defaultOctaves, extensionFromY, instrumentHomeMidi, isMonoInstrument, midiInScale, midiToFrequency, normalizeInstrument, padNoteMarks, padScaleColumns, pitchChoice, resolveGesture, storedInstrument, BASS_PRESET_IDS, BASS_PRESET_LABELS, KALIMBA_PRESET_IDS, KALIMBA_PRESET_LABELS } from '../audio/synth.js';
import { bassPresetIndex, kalimbaPresetIndex } from '../audio/native-synth.js';
import { SAMPLE_BANK, clampSampleVolume, defaultSampleParams, sampleMode } from '../audio/sampler.js';
import { createCueSynth } from '../audio/cue-synth.js';
import { FX_COLORS, FX_FULL_LABELS, FX_PAD_DIVISIONS, FX_DUB_DIVISIONS, FX_MODES, clampFx, defaultFxState, defaultLevels, instrumentFxSpecs, masterCutoffHz, masterHipassHz, REPEAT_ORDER } from '../audio/effects.js';
import { DEFAULT_MASTER_GAIN } from '../audio/engine.js';
import { TRACKS, DRUM_PRESETS, STEPS as DRUM_STEPS, tileCells, repeatTargets, repeatSpanSteps, drumTrackLabel } from '../audio/drums.js';
import { JamSocket, EVENTS } from '../network/socket.js';
import { chipIcon, paintIconButton, setIconLabel } from '../ui/icons.js';
import { createDrumGrid } from '../ui/drum-grid.js';
import { renderNoteRoll, rollSelection, scrollRollToMidi, selectRollNotes, setRollPlayhead, setRollSelectMode, ROLL_KEY_PX, ROLL_RPAD_PX } from '../ui/note-roll.js';
import { createRhythmStrip } from '../ui/rhythm-strip.js';
import { createSampleGrid } from '../ui/sample-grid.js';
import { pressable, setControlEnabled, bindHoldTap, bindHoldRepeat } from '../ui/quiet-touch.js';
import { createTempoHint } from '../ui/tempo-hint.js';
import { createTapTempo } from '../ui/tap-tempo.js';
import { openClearPopover } from '../ui/clear-popover.js';
import { markPageEdges, markScrollEdges } from '../ui/scroll-edges.js';

export async function createControllerView({ code, name } = {}) {
  const el = {
    pad: document.getElementById('pad'),
    canvas: document.getElementById('pad-canvas'),
    status: document.getElementById('controller-status'),
    key: document.getElementById('controller-key'),
    label: document.getElementById('controller-harmony-label'),
    snapApply: document.getElementById('controller-snap-apply'),
    zones: document.getElementById('controller-y-zones'),
    screen: document.getElementById('controller-screen'),
    splash: document.getElementById('controller-splash'),
    splashDetail: document.getElementById('controller-splash-detail'),
    splashError: document.getElementById('controller-splash-error'),
    loop: document.getElementById('controller-loop'),
    loopClear: document.getElementById('controller-loop-clear'),
    loopUndo: document.getElementById('controller-loop-undo'),
    loopRedo: document.getElementById('controller-loop-redo'),
    transport: document.getElementById('controller-transport'),
    instruments: document.getElementById('controller-instruments'),
    instCards: document.getElementById('controller-cards'),
    ctrlBar: document.getElementById('controller-ctrl-bar'),
    bars: document.getElementById('controller-bars'),
    foot: document.querySelector('#controller-screen .controller-foot'),
    secInstruments: document.getElementById('sec-guest-instruments'),
    secInstValue: document.getElementById('sec-guest-inst-value'),
    secDrumValue: document.getElementById('sec-guest-drums-value'),
    notes: document.getElementById('controller-notes'),
    notesSheet: document.getElementById('controller-notes-sheet'),
    noteTape: document.getElementById('controller-note-tape'),
    notesClose: document.getElementById('controller-notes-close'),
    noteUndo: document.getElementById('controller-undo'),
    noteUndoAll: document.getElementById('controller-undo-all'),
    noteRedo: document.getElementById('controller-redo'),
    noteClear: document.getElementById('controller-note-clear'),
    noteDuplicate: document.getElementById('controller-note-duplicate'),
    noteOctaveDown: document.getElementById('controller-note-octave-down'),
    noteOctaveUp: document.getElementById('controller-note-octave-up'),
    toast: document.getElementById('controller-toast'),
    rollZoomOut: document.getElementById('controller-roll-zoom-out'),
    rollZoomIn: document.getElementById('controller-roll-zoom-in'),
    rollZoomXOut: document.getElementById('controller-roll-zoom-x-out'),
    rollZoomXIn: document.getElementById('controller-roll-zoom-x-in'),
    instPrev: document.getElementById('controller-inst-prev'),
    instName: document.getElementById('controller-inst-name'),
    instNext: document.getElementById('controller-inst-next'),
    fxSheet: document.getElementById('controller-fx-sheet'),
    fxSliders: document.getElementById('controller-fx-sliders'),
    fxTitle: document.getElementById('controller-fx-title'),
    fxSheetClose: document.getElementById('controller-fx-close'),
    master: document.getElementById('controller-master'),
    masterSheet: document.getElementById('controller-master-sheet'),
    masterSliders: document.getElementById('controller-master-sliders'),
    masterClose: document.getElementById('controller-master-close'),
    drumsOpen: document.getElementById('controller-drums'),
    drumsSheet: document.getElementById('controller-drums-sheet'),
    drumSequencer: document.getElementById('controller-sequencer'),
    drumPresets: document.getElementById('controller-drum-presets'),
    drumPresetsMain: document.getElementById('controller-drum-presets-main'),
    drumsClose: document.getElementById('controller-drums-close'),
    drumTransport: document.getElementById('controller-drums-transport'),
    drumWriteRow: document.getElementById('controller-drum-write'),
    drumRepeatRow: document.getElementById('controller-drum-repeat'),
    drumAdvCheck: document.getElementById('controller-drum-adv-check'),
    drumAdvPanel: document.getElementById('controller-drum-adv'),
    drumLengthRow: document.getElementById('controller-drum-length'),
    drumPitch: document.getElementById('controller-drum-pitch'),
    drumPitchLabel: document.getElementById('controller-drum-pitch-label'),
    drumKitRow: document.getElementById('controller-drum-kit'),
    drumKitHead: document.getElementById('controller-drum-kit-head'),
    drumClear: document.getElementById('guest-drum-clear'),
    drumSheetUndo: document.getElementById('controller-drum-sheet-undo'),
    drumSheetRedo: document.getElementById('controller-drum-sheet-redo'),
    drumSheetClear: document.getElementById('controller-drum-sheet-clear'),
    padMode: document.getElementById('controller-pad-mode'),
    playBar: document.getElementById('controller-play-bar'),
    sampler: document.getElementById('controller-sampler'),
    sampleEdit: document.getElementById('controller-sample-edit'),
    tempoSheet: document.getElementById('controller-tempo-sheet'),
    tempoValue: document.getElementById('controller-tempo-value'),
    tempoRange: document.getElementById('controller-tempo-range'),
    tempoHalve: document.getElementById('controller-tempo-halve'),
    tempoDouble: document.getElementById('controller-tempo-double'),
    tempoTap: document.getElementById('controller-tempo-tap'),
    tempoPresets: document.getElementById('controller-tempo-sheet')?.querySelector('.tempo-sheet__presets'),
    tempoClose: document.getElementById('controller-tempo-close'),
    cueSeg: document.getElementById('cue-segment'),
    cueBar: document.getElementById('controller-cue-bar'),
    cueExit: document.getElementById('controller-cue-exit'),
    cueConfirm: document.getElementById('controller-cue-confirm'),
    cueStart: document.getElementById('controller-cue-start'),
    cueCancel: document.getElementById('controller-cue-cancel'),
    cueToast: document.getElementById('controller-cue-toast'),
    lengthSheet: document.getElementById('controller-length-sheet'),
    lengthClose: document.getElementById('controller-length-close'),
    lengthSizes: document.getElementById('controller-length-sizes'),
    lengthGrow: document.getElementById('controller-length-grow'),
    lengthHint: document.getElementById('controller-length-hint'),
    tempoHint: document.getElementById('controller-tempo-hint'),
  };

  const state = {
    mode: 'chords',
    root: 'C',
    scale: 'major',
    instrument: 'pad',
    // Instrument whose sliders the More sheet shows — follows the card it
    // was opened from, not always the playing instrument.
    fxFor: 'pad',
    effects: defaultFxState(),
    levels: defaultLevels(),
    octaves: defaultOctaves(),
    audioReady: false,
    recording: false,
    transportRunning: false,
    marks: [],
    /** Every player's still-open takes (host pushes them per capture) —
     *  the live overlay paints them while notes stay committed-only. */
    openMarks: [],
    noteSteps: LOOP_STEPS,
    bpm: 120,
    masterFx: { mode: 'roll', division: '16n', cutoff: 0, hipass: 0, grit: 0, wah: 0, wahSweep: 0, hold: false, dub: 0, dubDiv: '8n', volume: DEFAULT_MASTER_GAIN },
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
    canRedoAll: false,
    drumUndo: false,
    drumRedo: false,
    /** Personal record snap: 1 = 1/16, 2 = 1/8, 4 = 1/4 — private, sent to
     *  the host as {snapSteps} and applied only to this player's recorder. */
    snapSteps: 1,
    peerId: null,
    drumWrite: 'single',
    drums: { steps: DRUM_STEPS, preset: 'break', repeat: 1, grid: null, pitch: 0, kit: 'kit1', stash: false },
    /** True while the host runs the Lite rig — its FX chips are the trimmed set. */
    lite: false,
    /** Private practice: pad + loop voice locally, nothing loud on the wire. */
    cue: { on: false },
  };
  state.drums.grid = Object.fromEntries(
    TRACKS.map(({ id }) => [id, Array.from({ length: state.drums.steps }, () => ({ on: false, division: 1 }))]),
  );
  let guestSelectMode = false;
  const socket = new JamSocket();
  const renderer = new TouchPadRenderer(el.canvas, { columns: 12, maxRatio: 2 });

  function setStatus(text, stateName) {
    el.status.textContent = text;
    el.status.dataset.state = stateName;
  }

  function updateKey() {
    const scale = SCALE_LABELS[state.scale] ?? state.scale;
    const text = `${state.root} · ${scale}`;
    if (el.key.textContent !== text) el.key.textContent = text;
  }

  let lastLabel = null;
  function setLabel(text) {
    const next = text || '—';
    if (next === lastLabel) return;
    lastLabel = next;
    el.label.textContent = next;
  }

  /** Zone labels sit top→bottom: 9, 7, sus, triad. Both sus bands share one. */
  const ZONE_SPAN = { ninth: 0, seventh: 1, sus2: 2, sus4: 2, triad: 3 };

  function paintZone(y) {
    const spans = el.zones?.children;
    if (!spans?.length) return;
    const hit = y == null || state.mode !== 'chords' || state.instrument === 'bass'
      ? -1
      : ZONE_SPAN[extensionFromY(y)] ?? -1;
    [...spans].forEach((span, index) => span.classList.toggle('is-active', index === hit));
  }

  function syncChrome() {
    const bassPicked = state.instrument === 'bass';
    const fxMode = state.padMode === 'fx';
    const samplerMode = state.padMode === 'sampler';
    const shownMode = bassPicked ? 'single' : state.mode;
    // FX and the sampler own the pad: the note-mode row and its loop buttons
    // step aside. Bass never plays chords, so its mode chips hide too.
    el.playBar.hidden = fxMode;
    if (el.sampler) el.sampler.hidden = !samplerMode;
    samplerUi.setEditMode(state.samplerEdit);
    if (el.sampleEdit) {
      el.sampleEdit.hidden = !samplerMode;
      el.sampleEdit.classList.toggle('is-on', Boolean(state.samplerEdit));
      el.sampleEdit.setAttribute('aria-pressed', state.samplerEdit ? 'true' : 'false');
      paintSampleEditButton(el.sampleEdit);
    }
    // Pads never record while tuning or erasing — dim Rec so it reads as off.
    el.loop?.classList.toggle('is-off', Boolean(state.samplerEdit));
    el.pad.classList.toggle('is-sampler', samplerMode);
    el.pad.classList.toggle('is-fx', fxMode);
    const modeRow = el.playBar?.querySelector('.play-bar__modes');
    if (modeRow) modeRow.hidden = bassPicked || samplerMode;
    el.screen.querySelectorAll('[data-mode]').forEach((chip) => {
      chip.classList.toggle('is-on', chip.dataset.mode === shownMode);
    });
    el.padMode?.querySelectorAll('[data-padmode]').forEach((chip) => {
      chip.classList.toggle('is-on', chip.dataset.padmode === state.padMode);
    });
    // The FX rail takes the strip slot; on a lite host the 4px playhead
    // stands in instead (state.lite is the host-advertised flag).
    if (strip) strip.el.hidden = fxMode;
    fxModes.hidden = !fxMode || state.lite;
    fxPlayhead.hidden = !fxMode || !state.lite;
    renderer.setFxMode(state.masterFx.mode);
    syncFxModeChips();
    el.instruments.querySelectorAll('[data-instrument]').forEach((chip) => {
      const id = chip.dataset.instrument;
      chip.classList.add('has-swatch');
      chip.classList.toggle('is-on', id === state.instrument);
      chip.style.setProperty('--chip', INSTRUMENT_COLORS[id] || '#e2b43a');
      const spec = INSTRUMENTS.find((item) => item.id === id);
      paintIconButton(chip, id, spec?.label || id);
    });
    // Exactly one card shows at a time — the picked instrument's.
    el.instCards?.querySelectorAll('.inst-card').forEach((card) => {
      const on = card.dataset.card === state.instrument;
      card.classList.toggle('is-on', on);
      card.querySelector('[data-instrument]')?.classList.toggle('is-on', on);
    });
    paintSecValues();
    const bass = state.instrument === 'bass';
    const chords = !fxMode && !samplerMode && state.mode === 'chords' && !bass;
    el.zones.hidden = !chords;
    renderer.setMode(fxMode ? 'fx' : chords ? 'chords' : 'single');
    if (!chords) paintZone(null);
    syncPadMarks();
    syncScaleGrid();
    syncPadPaused();
    syncStrip();
    syncCueChrome();
  }

  /** Bottom rail of note names: follows key, scale, octave and mode. */
  function syncScaleGrid() {
    const instrument = normalizeInstrument(state.instrument);
    const chords = state.padMode === 'notes' && state.mode === 'chords' && instrument !== 'bass';
    renderer.setScaleGrid({
      columns: padScaleColumns(state.root, state.scale, state.octaves[instrument] ?? defaultOctaves()[instrument]),
      dimmed: chords,
      visible: state.padMode === 'notes',
    });
  }

  /** Recorded loop notes of the selected instrument show as dots on the pad. */
  function syncPadMarks() {
    if (state.padMode !== 'notes') {
      renderer.setMarks([]);
      return;
    }
    renderer.setMarks(padNoteMarks(state.marks, state.instrument));
  }

  /** The pad's canvas is pointless under a fullscreen sheet or the SMP grid. */
  function padCovered() {
    return !el.notesSheet.hidden || !el.drumsSheet.hidden || !el.lengthSheet.hidden || state.padMode === 'sampler';
  }

  function syncPadPaused() {
    renderer.setPaused(padCovered());
    // Sheet flips change whether interpolated 16ths have anything to paint.
    ensureGuestDrive();
  }

  /** Section headers always read out the current value when collapsed. */
  function paintSecValues() {
    const spec = INSTRUMENTS.find((item) => item.id === state.instrument);
    if (el.secInstValue) el.secInstValue.textContent = spec?.label ?? state.instrument;
    if (el.secDrumValue) el.secDrumValue.textContent = DRUM_PRESETS[state.drums.preset]?.label ?? 'Custom';
  }

  /** The ctrl-bar's first segment is the read-only loop length echo. */
  function paintGuestBars() {
    if (el.bars) el.bars.textContent = barCountLabel(state.noteSteps);
  }

  function unlock() {
    state.audioReady = true;
    // A host:state pack can land before the pad is constructed — the
    // pending unlock replays right after it exists.
    if (!pad) return;
    pad.setLocked(false);
    el.pad.classList.remove('is-locked');
    setControlEnabled(el.loop, true);
    syncClearEnabled();
    setControlEnabled(el.notes, true);
    setControlEnabled(el.transport, true);
    syncGuestHistory();
    el.splash.hidden = true;
    el.splash.dataset.phase = 'ready';
    syncStrip();
    syncCueChrome();
  }

  function showHostError(message) {
    el.splash.hidden = false;
    el.splash.dataset.phase = 'error';
    el.splashError.hidden = false;
    el.splashError.textContent = message;
    el.splashDetail.textContent = 'The host could not start audio. Touches stay off until the host tries again.';
    pad?.setLocked(true);
    setControlEnabled(el.loop, false);
    setControlEnabled(el.loopClear, false);
    setControlEnabled(el.notes, false);
    setControlEnabled(el.transport, false);
    syncGuestHistory();
  }

  function rollFocusMidi() {
    const instrument = normalizeInstrument(state.instrument);
    const octave = state.octaves[instrument] ?? defaultOctaves()[instrument];
    return instrumentHomeMidi(state.root, octave);
  }

  /** Rows painted for the viewed instrument among your own marks — the
   * reveal keeps them out of the sticky ruler's dead band. */
  function ownKeepMidis() {
    const view = rollInstrument();
    const out = [];
    for (const mark of state.marks) {
      if (mark.owner !== state.peerId) continue;
      if (view === SAMPLER_INSTRUMENT) {
        if (mark.instrument !== SAMPLER_INSTRUMENT) continue;
        const index = SAMPLE_BANK.findIndex((lane) => lane.id === mark.sample);
        if (index >= 0) out.push(index);
      } else if (mark.instrument === view) {
        for (const midi of pitchesFor(mark) || []) out.push(midi);
      }
    }
    return out;
  }

  function revealRoll() {
    const focus = rollFocusMidi();
    const run = (attempt) => {
      const landed = scrollRollToMidi(el.noteTape, focus, ownKeepMidis());
      markScrollEdges(el.noteTape, 'both');
      if (!landed && attempt < 3) requestAnimationFrame(() => run(attempt + 1));
    };
    requestAnimationFrame(() => run(0));
  }

  /** Strip moves (drags, arrow nudges, ±8va) all travel as one moveGroup —
   * each change re-derives the degree-relative pitch via choiceFor so an
   * in-scale landing keeps `midi` null and stays transposable. */
  function sendRollMove(changes) {
    socket.sendControl({
      moveGroup: changes.map((change) => {
        const note = state.marks.find((item) => item.voiceId === change.voiceId);
        // Sample strips move along the beat — a vertical drag re-lanes the
        // hit onto another pad.
        if (note?.instrument === SAMPLER_INSTRUMENT) {
          return { voiceId: change.voiceId, step: change.step, lane: change.lane };
        }
        const sounding = note ? pitchesFor(note)[0] : change.midi;
        const prefer = change.midi > sounding ? 'up' : change.midi < sounding ? 'down' : undefined;
        const choice = note ? choiceFor(change.midi, note, prefer) : { x: 0.5, degree: 0 };
        return {
          voiceId: change.voiceId,
          step: change.step,
          x: choice.x,
          degree: choice.degree,
          midi: change.midi,
        };
      }),
    });
  }

  /** Octave nudge buttons are contextual — a selection in pitch view only —
   * and disabled when any member would clamp at the 0/127 edge (a partial
   * shift would flatten the chord). */
  function syncGuestOctaveButtons() {
    const selection = el.noteTape.__selected || new Set();
    const show = guestSelectMode && selection.size > 0 && !el.noteTape.__lanes;
    for (const btn of [el.noteOctaveDown, el.noteOctaveUp]) if (btn) btn.hidden = !show;
    if (!show) return;
    let downOk = true;
    let upOk = true;
    for (const voiceId of selection) {
      const note = state.marks.find((item) => item.voiceId === voiceId);
      if (!note || note.instrument === SAMPLER_INSTRUMENT) continue;
      const sounding = pitchesFor(note)[0];
      if (!Number.isFinite(sounding)) continue;
      if (sounding - 12 < 0) downOk = false;
      if (sounding + 12 > 127) upOk = false;
    }
    setControlEnabled(el.noteOctaveDown, downOk);
    setControlEnabled(el.noteOctaveUp, upOk);
  }

  /** ±12 through the same move path — scales are octave-periodic, so the
   * landing is always in-scale and keeps following octave changes. */
  function shiftGuestOctave(direction) {
    const changes = [];
    for (const voiceId of el.noteTape.__selected || []) {
      const note = state.marks.find((item) => item.voiceId === voiceId);
      if (!note || note.instrument === SAMPLER_INSTRUMENT) continue;
      const sounding = pitchesFor(note)[0];
      const midi = sounding + direction * 12;
      if (!Number.isFinite(sounding) || midi < 0 || midi > 127) return;
      changes.push({ voiceId, step: note.step, midi });
    }
    if (changes.length) sendRollMove(changes);
  }

  function pitchesFor(note) {
    // Sample hits have no pitch — the lane view positions them by `sample`.
    if (note.instrument === SAMPLER_INSTRUMENT) return [];
    const instrument = normalizeInstrument(note.instrument);
    return resolveGesture({
      x: note.x,
      y: note.y,
      mode: note.instrument === 'bass' ? 'single' : note.mode,
      instrument,
      root: state.root,
      scale: state.scale,
      octave: state.octaves[instrument] ?? defaultOctaves()[instrument],
      degree: note.degree,
      midi: note.midi,
    }).soundingMidis;
  }

  function choiceFor(midi, note, prefer) {
    const instrument = normalizeInstrument(note.instrument);
    return pitchChoice(midi, {
      root: state.root,
      scale: state.scale,
      octave: state.octaves[instrument],
      instrument,
      mode: note.mode,
      y: note.y,
      prefer,
    });
  }

  function syncGuestHistory() {
    setControlEnabled(el.noteUndo, state.canUndo);
    setControlEnabled(el.noteUndoAll, state.canUndoAll);
    setControlEnabled(el.noteRedo, state.canRedo);
    setControlEnabled(el.loopUndo, state.audioReady && state.canUndoAll);
    setControlEnabled(el.loopRedo, state.audioReady && state.canRedoAll);
    // Drum history is room-wide — the flags ride on the loop pack.
    setControlEnabled(el.drumSheetUndo, state.audioReady && state.drumUndo);
    setControlEnabled(el.drumSheetRedo, state.audioReady && state.drumRedo);
    for (const b of [el.drumClear, el.drumSheetClear]) setControlEnabled(b, state.audioReady);
    syncClearEnabled();
  }

  let noteZoom = 0;
  let noteRowPx = 28;
  /** Open lane-key auditions — pointerId → lane. The host owns the voice
   * (`smp:{peer}:{lane}:aud:{pointer}`); a blur/hidden flush sends each 'up'
   * so the audition never outlives the finger that started it. */
  const laneAuditions = new Map();

  function guestNoteStepPx() {
    const steps = Math.max(16, state.noteSteps || 32);
    const view = el.noteTape?.clientWidth || 0;
    const width = view > 40 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(6, (width - (ROLL_KEY_PX + ROLL_RPAD_PX + 4)) / steps);
    return fit + (Math.max(fit, 44) - fit) * noteZoom;
  }

  /** Pinch/wheel zoom: translate a wanted step width back into noteZoom. */
  function applyGuestNoteStepPx(px) {
    const steps = Math.max(16, state.noteSteps || 32);
    const view = el.noteTape?.clientWidth || 0;
    const width = view > 40 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(6, (width - (ROLL_KEY_PX + ROLL_RPAD_PX + 4)) / steps);
    const span = Math.max(fit, 44) - fit;
    noteZoom = span > 0 ? Math.max(0, Math.min(1, (px - fit) / span)) : 0;
    paintGuestNotes();
    return guestNoteStepPx();
  }

  /** Row height is plain px — pinch and the scrollbar grips drive it.
   * Coarse pointers get a higher floor: a 10px row is a hairline. */
  function applyGuestNoteRowPx(px) {
    const coarse = Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    noteRowPx = Math.max(coarse ? 18 : 10, Math.min(64, Number(px) || 28));
    paintGuestNotes();
    return noteRowPx;
  }

  /* While any player is recording the host pushes a fresh loopNotes map every
     ~80 ms; repainting the open sheet on a ~180 ms timer batches those bursts
     and the latest map still lands within a quarter beat of the capture.
     paintGuestNotes clears a pending timer, so manual repaints win at once. */
  let guestNotesTimer = 0;
  function queueGuestNotes() {
    if (el.notesSheet.hidden || guestNotesTimer) return;
    guestNotesTimer = setTimeout(() => {
      guestNotesTimer = 0;
      if (!el.notesSheet.hidden) paintGuestNotes();
    }, 180);
  }

  function paintGuestNotes() {
    if (guestNotesTimer) {
      clearTimeout(guestNotesTimer);
      guestNotesTimer = 0;
    }
    const view = rollInstrument();
    const lanes =
      view === SAMPLER_INSTRUMENT ? SAMPLE_BANK.map(({ id, label }) => ({ id, label })) : undefined;
    renderNoteRoll(el.noteTape, {
      notes: state.marks,
      steps: state.noteSteps,
      stepPx: guestNoteStepPx(),
      rowPx: noteRowPx,
      onZoom: applyGuestNoteStepPx,
      onZoomY: applyGuestNoteRowPx,
      pitchesFor,
      lanes,
      colorFor: (note) => INSTRUMENT_COLORS[storedInstrument(note.instrument)] || '#e0a12e',
      onDelete: (voiceId) => {
        hideDeleteToast();
        socket.sendControl({ eraseNote: voiceId });
        showDeleteToast(1);
      },
      instrument: view,
      owner: state.peerId,
      selectMode: guestSelectMode,
      onMoveGroup: (changes) => {
        hideDeleteToast();
        sendRollMove(changes);
      },
      onResize: (voiceId, change) => {
        hideDeleteToast();
        const note = state.marks.find((item) => item.voiceId === voiceId);
        if (!note) return;
        socket.sendControl({
          moveNote: {
            voiceId,
            step: note.step,
            x: note.x,
            degree: note.degree,
            duration: change.duration,
          },
        });
      },
      onResizeGroup: (changes) => {
        hideDeleteToast();
        socket.sendControl({
          resizeGroup: changes.map((change) => ({ voiceId: change.voiceId, duration: change.duration })),
        });
      },
      onSelection: (selected) => {
        setControlEnabled(el.noteDuplicate, guestSelectMode && Boolean(selected?.size));
        syncGuestOctaveButtons();
      },
      focusMidi: rollFocusMidi(),
      inScale: (midi) => midiInScale(midi, state.root, state.scale),
      onAudition: ({ down, midi, pointerId, lane }) => {
        if (lane) {
          // No sample buffers locally — a soft tick marks the hit's timing.
          if (state.cue.on) {
            if (down) cueSynth?.click();
            return;
          }
          // Voice-addressed audition: the 'up' releases exactly the voice this
          // key started — never a live hold ringing on the same pad.
          const key = pointerId ?? 0;
          if (down) {
            laneAuditions.set(key, lane);
            socket.sendControl({ sampleAudition: { id: lane, down: true, pointerId: key } });
          } else if (laneAuditions.delete(key)) {
            socket.sendControl({ sampleAudition: { id: lane, down: false, pointerId: key } });
          }
          return;
        }
        if (state.cue.on) {
          const id = `cuePrev:${pointerId ?? 0}`;
          if (down) {
            cueSynth?.ensureRunning();
            cueSynth?.attack({ id, frequencies: [midiToFrequency(midi)], instrument: normalizeInstrument(rollInstrument()), source: 'live' });
          } else {
            cueSynth?.release(id);
          }
          return;
        }
        socket.sendControl({ preview: { down, midi, pointerId, instrument: state.instrument } });
      },
      onPlace: ({ step, midi, lane }) => {
        hideDeleteToast();
        if (lane) {
          socket.sendControl({
            addNote: { step, x: 0.5, y: 0.55, instrument: SAMPLER_INSTRUMENT, mode: 'single', sample: lane },
          });
          return;
        }
        const draft = { x: 0.5, y: 0.55, mode: 'single', instrument: state.instrument };
        const choice = choiceFor(midi, draft);
        socket.sendControl({
          addNote: {
            step,
            x: choice.x,
            y: 0.55,
            instrument: state.instrument,
            mode: 'single',
            degree: choice.degree,
            // In-scale stays degree-relative — octave changes reach the note;
            // exact midi is only for a pitch no scale degree expresses.
            midi: choice.distance === 0 ? null : midi,
          },
        });
      },
    });
    syncGuestHistory();
  }

  /* ---------- Drums (mirrors the host sheet; edits go over the socket) ---------- */

  let drumZoom = 0;
  let pendingDrumWrites = [];

  function guestDrumCellPx() {
    const steps = Math.max(1, state.drums.steps || 16);
    const view = el.drumSequencer?.clientWidth || 0;
    const width = view > 80 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(8, (width - 128 - 3 * Math.max(0, steps - 1) - 8) / steps);
    return fit + (Math.max(fit, 46) - fit) * drumZoom;
  }

  /** Pinch/wheel zoom: translate a wanted cell size back into drumZoom. */
  function applyGuestDrumCellPx(px) {
    const steps = Math.max(1, state.drums.steps || 16);
    const view = el.drumSequencer?.clientWidth || 0;
    const width = view > 80 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(8, (width - 128 - 3 * Math.max(0, steps - 1) - 8) / steps);
    const span = Math.max(fit, 46) - fit;
    drumZoom = span > 0 ? Math.max(0, Math.min(1, (px - fit) / span)) : 0;
    renderGuestDrumGrid();
    return guestDrumCellPx();
  }

  function ensureGuestDrumRows() {
    for (const { id } of TRACKS) {
      const row = state.drums.grid[id] || (state.drums.grid[id] = []);
      while (row.length < state.drums.steps) row.push({ on: false, division: 1 });
      if (row.length > state.drums.steps) row.length = state.drums.steps;
    }
  }

  function setGuestDrumCell(track, step, value) {
    const row = state.drums.grid[track];
    if (!row || step < 0 || step >= state.drums.steps) return false;
    const next = { on: Boolean(value?.on), division: value?.on && Number(value?.division) === 3 ? 3 : 1 };
    const prev = row[step];
    if (prev && prev.on === next.on && (prev.division || 1) === next.division) return false;
    row[step] = next;
    drumGrid.paintCell(track, step);
    return true;
  }

  /** Optimistic write: paint locally now, let the host broadcast confirm. */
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
    onZoom: applyGuestDrumCellPx,
  });

  /** The cowbell row reads 'Ride' on kit2 — a render rebuilds the labels. */
  function applyGuestKitLabels() {
    for (const track of TRACKS) {
      drumGrid.setTrackLabel(track.id, drumTrackLabel(state.drums.kit, track));
    }
  }

  function renderGuestDrumGrid() {
    drumGrid.render();
    applyGuestKitLabels();
  }

  function paintGuestDrumKit() {
    for (const row of [el.drumKitRow, el.drumKitHead]) {
      row?.querySelectorAll('[data-kit]').forEach((chip) => {
        const picked = chip.dataset.kit === state.drums.kit;
        chip.classList.toggle('is-picked', picked);
        chip.setAttribute('aria-pressed', picked ? 'true' : 'false');
      });
    }
    applyGuestKitLabels();
  }

  /** The kit is a shared room setting — a tap sends it, Cue refuses. */
  function pickGuestDrumKit(kit) {
    if (state.cue.on) {
      cueToast('The drum kit stays in Live');
      return;
    }
    const next = kit === 'kit2' ? 'kit2' : 'kit1';
    if (next === state.drums.kit) return;
    state.drums.kit = next;
    paintGuestDrumKit();
    socket.sendControl({ drumKit: next });
  }

  for (const row of [el.drumKitRow, el.drumKitHead]) {
    row?.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-kit]');
      if (chip) pickGuestDrumKit(chip.dataset.kit);
    });
  }

  function paintGuestDrumPreset() {
    for (const row of [el.drumPresets, el.drumPresetsMain]) {
      row?.querySelectorAll('.chip').forEach((chip) => {
        chip.classList.toggle('is-picked', chip.dataset.preset === state.drums.preset);
      });
    }
    const preset = DRUM_PRESETS[state.drums.preset];
    if (el.drumsOpen) setIconLabel(el.drumsOpen, 'Edit drums', preset?.label);
    if (el.secDrumValue) el.secDrumValue.textContent = preset?.label ?? 'Custom';
  }

  function renderGuestDrumPresets() {
    for (const row of [el.drumPresets, el.drumPresetsMain]) {
      if (!row) continue;
      row.replaceChildren();
      for (const preset of Object.values(DRUM_PRESETS)) {
        if (preset.hidden) continue;
        const button = pressable(`chip${preset.id === state.drums.preset ? ' is-picked' : ''}`);
        button.dataset.preset = preset.id;
        button.textContent = preset.label;
        button.title = preset.title || preset.label;
        button.addEventListener('click', () => pickGuestDrumPreset(preset.id));
        row.append(button);
      }
    }
    paintGuestDrumPreset();
  }

  function applyGuestPattern(pattern, span) {
    ensureGuestDrumRows();
    for (const { id } of TRACKS) {
      const cells = tileCells(pattern[id] ?? [], state.drums.steps, span);
      for (let i = 0; i < state.drums.steps; i += 1) {
        state.drums.grid[id][i] = { on: cells.has(i), division: cells.get(i) ?? 1 };
      }
    }
  }

  function pickGuestDrumPreset(id) {
    const preset = DRUM_PRESETS[id];
    if (!preset) return;
    state.drums.preset = id;
    state.drums.repeat = preset.repeat ?? 1;
    applyGuestPattern(preset.pattern, preset.span);
    paintGuestDrumPreset();
    paintGuestDrumEditRows();
    renderGuestDrumGrid();
    socket.sendControl({ drumPreset: id });
    // Local tap only — this path is never remote. Cue rehearses privately,
    // so the room's tempo stays unoffered there.
    if (!state.cue?.on && Number.isFinite(preset.bpm) && Math.abs(preset.bpm - guestDisplayBpm()) > 3) {
      tempoHint.show(preset.label, preset.bpm);
    } else {
      tempoHint.hide();
    }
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
    renderGuestDrumGrid();
    socket.sendControl({ drumRepeat: next });
  }

  /** A local tempo gesture owns the controls — echoes wait for the commit. */
  let guestPreviewBpm = null;
  let guestBpmDrag = false;

  const clampBpm = (value) => Math.min(200, Math.max(40, Number(value) || 0));

  /** The tempo on screen — our preview while gesturing, else the wire's. */
  function guestDisplayBpm() {
    return guestPreviewBpm ?? (guestTickBpm || state.bpm);
  }

  function paintGuestBpm() {
    const bpm = guestDisplayBpm();
    const text = `${bpm} BPM`;
    el.screen.querySelectorAll('[data-group="bpm"] .tempo-pill__value').forEach((node) => {
      if (node.textContent !== text) node.textContent = text;
    });
    // Range and readout follow the wire tempo even while the sheet is
    // closed — the early return used to leave them stale after a hint Set.
    if (el.tempoValue) el.tempoValue.textContent = text;
    if (el.tempoRange && !guestBpmDrag && document.activeElement !== el.tempoRange) {
      el.tempoRange.value = String(bpm);
    }
    if (!el.tempoSheet || el.tempoSheet.hidden) return;
    // Musical half/double-time only — no clamped lopsided jumps.
    setControlEnabled(el.tempoHalve, Math.round(bpm / 2) >= 40);
    setControlEnabled(el.tempoDouble, Math.round(bpm * 2) <= 200);
    el.tempoPresets?.querySelectorAll('[data-tempo]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.tempo) === bpm);
    });
  }

  const tempoHint = createTempoHint(el.tempoHint, {
    onSet: (bpm) => commitGuestBpm(bpm),
  });

  /** Preview leg of the guest's two-phase tempo — volatile and coalesced. */
  function previewGuestBpm(bpm) {
    const next = clampBpm(bpm);
    if (!next) return;
    tempoHint.hide(); // any BPM change retires the offer
    guestPreviewBpm = next;
    paintGuestBpm();
    socket.sendControlThrottled({ bpmPreview: next });
  }

  /** Commit: the reliable send flushes any queued bpmPreview behind it. */
  function commitGuestBpm(bpm) {
    const next = Math.round(clampBpm(bpm));
    if (!next) return;
    tempoHint.hide();
    guestPreviewBpm = next;
    guestBpmDrag = false;
    paintGuestBpm();
    socket.sendControl({ bpm: next });
  }

  function paintGuestDrumLength() {
    el.drumLengthRow?.querySelectorAll('[data-steps]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.steps) === state.drums.steps);
    });
    paintGuestLengthSheet();
  }

  /* The loop-length sheet — opened from the [ 2 bars ] segment. The guest
     mirrors the host's card: same size chips, same grow block. `stash`
     rides the host's drums pack, so Restore only shows while a regrow can
     actually bring parked bars back. */
  let lengthGrowPick = null; // 'restore' | 'repeat' | 'empty' — null = auto

  function effectiveGrowPick() {
    const pick = lengthGrowPick ?? (state.drums.stash ? 'restore' : 'repeat');
    return pick === 'restore' && !state.drums.stash ? 'repeat' : pick;
  }

  function paintGuestLengthSheet() {
    if (!el.lengthSheet) return;
    el.lengthSizes?.querySelectorAll('[data-length]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.length) === state.drums.steps);
    });
    const stash = state.drums.stash;
    const pick = effectiveGrowPick();
    const maxed = state.drums.steps >= 64;
    el.lengthGrow?.classList.toggle('is-disabled', maxed);
    el.lengthGrow?.querySelectorAll('[data-grow]').forEach((chip) => {
      chip.hidden = chip.dataset.grow === 'restore' && !stash;
      chip.classList.toggle('is-picked', chip.dataset.grow === pick);
      setControlEnabled(chip, !maxed);
    });
    if (el.lengthHint) {
      const bars = Math.max(1, Math.round(state.drums.steps / 16));
      el.lengthHint.textContent =
        pick === 'restore'
          ? 'Hidden bars saved — Restore brings them back'
          : pick === 'empty'
            ? 'Empty adds blank bars'
            : `Repeat copies ${bars === 1 ? 'the bar' : `bars 1–${bars}`} in play into the new ones`;
    }
  }

  function openLengthSheet() {
    if (!el.lengthSheet) return;
    paintGuestLengthSheet();
    el.lengthSheet.hidden = false;
    syncPadPaused();
  }

  function closeLengthSheet() {
    if (!el.lengthSheet || el.lengthSheet.hidden) return;
    el.lengthSheet.hidden = true;
    syncPadPaused();
  }

  function sendLength(steps) {
    // Restore rides a bare request — the host's own default recalls the
    // stash; repeat/empty send their explicit wire flags.
    const pick = effectiveGrowPick();
    socket.sendControl({
      drumLength: Number(steps),
      duplicate: pick === 'repeat',
      clearTail: pick === 'empty',
    });
  }

  el.lengthClose?.addEventListener('click', closeLengthSheet);
  el.lengthSheet?.addEventListener('click', (event) => {
    if (event.target === el.lengthSheet) closeLengthSheet();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeLengthSheet();
  });
  el.lengthSizes?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-length]');
    if (!chip) return;
    if (state.cue?.on) {
      cueToast('Loop length stays in Live');
      return;
    }
    sendLength(Number(chip.dataset.length));
  });
  el.lengthGrow?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-grow]');
    if (!chip || chip.hidden || chip.getAttribute('aria-disabled') === 'true') return;
    lengthGrowPick = chip.dataset.grow;
    paintGuestLengthSheet();
  });
  el.bars?.addEventListener('click', () => {
    if (state.cue?.on) {
      cueToast('Loop length stays in Live');
      return;
    }
    openLengthSheet();
  });

  let guestPitchDrag = false;

  function guestPitchLabel() {
    const st = state.drums.pitch;
    return `Drum pitch · ${st > 0 ? '+' : ''}${st} st`;
  }

  function syncGuestDrumPitch() {
    if (!guestPitchDrag && el.drumPitch && String(el.drumPitch.value) !== String(state.drums.pitch)) {
      el.drumPitch.value = String(state.drums.pitch);
    }
    if (el.drumPitchLabel) el.drumPitchLabel.textContent = guestPitchLabel();
  }

  /** Host broadcast is the authority: adopt the whole drum state. */
  function applyHostDrums(d) {
    // The stash flag moves outside the grid-diff — always adopt it so the
    // length sheet can offer (or hide) Restore honestly.
    if (state.drums.stash !== Boolean(d.stash)) {
      state.drums.stash = Boolean(d.stash);
      paintGuestLengthSheet();
    }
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
    // Kit swaps paint their own chrome — no grid repaint needed for the change.
    if ((d.kit === 'kit1' || d.kit === 'kit2') && d.kit !== state.drums.kit) {
      state.drums.kit = d.kit;
      paintGuestDrumKit();
    }
    if (d.grid && typeof d.grid === 'object') {
      for (const { id } of TRACKS) {
        const raw = d.grid[id];
        // gridFmt 'str' rows are '0'/'1'/'3' chars; older hosts send objects.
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
    // An identical echo (a join snapshot, the tail of a debounced push)
    // leaves the DOM alone — the grid only repaints on real edits.
    if (!changed) return;
    ensureGuestDrumRows();
    paintGuestDrumPreset();
    paintGuestDrumEditRows();
    paintGuestDrumLength();
    if (el.drumsSheet.hidden) return;
    if (state.drums.steps !== prevSteps || state.drums.repeat !== prevRepeat) renderGuestDrumGrid();
    else drumGrid.paintAll();
  }

  el.drumsOpen?.addEventListener('click', () => {
    el.drumsSheet.hidden = false;
    renderGuestDrumGrid();
    syncPadPaused();
  });
  el.drumsClose?.addEventListener('click', () => {
    el.drumsSheet.hidden = true;
    syncPadPaused();
  });
  el.drumTransport?.addEventListener('click', () => {
    if (!state.audioReady) return;
    state.transportRunning = !state.transportRunning;
    paintGuestTransport();
    socket.sendControl({ transport: 'toggle' });
  });
  el.drumWriteRow?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-write]');
    if (!chip || chip.getAttribute('aria-disabled') === 'true') return;
    state.drumWrite = chip.dataset.write === 'triplet' ? 'triplet' : 'single';
    paintGuestDrumEditRows();
  });
  el.drumRepeatRow?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-repeat-bars]');
    if (!chip || chip.getAttribute('aria-disabled') === 'true') return;
    setGuestDrumRepeat(chip.dataset.repeatBars);
  });
  el.screen.querySelectorAll('[data-group="bpm"]').forEach((row) => {
    row.querySelectorAll('[data-bpm-step]').forEach((button) => {
      const dir = Number(button.dataset.bpmStep) >= 0 ? 1 : -1;
      bindHoldRepeat(button, {
        onTap: () => commitGuestBpm(guestDisplayBpm() + dir),
        onStep: (size) => {
          guestBpmDrag = true;
          const now = guestDisplayBpm();
          const next =
            size > 1 ? (dir > 0 ? Math.floor(now / 5) * 5 + 5 : Math.ceil(now / 5) * 5 - 5) : now + dir;
          previewGuestBpm(next);
        },
        onEnd: () => commitGuestBpm(guestDisplayBpm()),
      });
    });
  });
  el.screen.querySelectorAll('[data-tempo-open]').forEach((button) => {
    button.addEventListener('click', () => openTempoSheet());
  });

  const tapTempo = createTapTempo({
    onPreview: (bpm) => {
      guestPreviewBpm = bpm;
      paintGuestBpm();
    },
    onApply: (bpm) => previewGuestBpm(bpm),
    onCommit: (bpm) => commitGuestBpm(bpm),
    onCancel: () => {
      // Nothing was committed — pull the display back, and send one last
      // preview packet so a ramped host transport returns to the real tempo.
      const hadPreview = guestPreviewBpm != null;
      guestPreviewBpm = null;
      guestBpmDrag = false;
      paintGuestBpm();
      if (hadPreview) socket.sendControlThrottled({ bpmPreview: state.bpm });
    },
  });

  function openTempoSheet() {
    if (!el.tempoSheet) return;
    el.tempoSheet.hidden = false;
    paintGuestBpm();
  }

  function closeTempoSheet() {
    if (!el.tempoSheet || el.tempoSheet.hidden) return;
    el.tempoSheet.hidden = true;
    const tapOwned = tapTempo.applied;
    tapTempo.flush();
    // A slider scrub that never got its release still commits on close —
    // unless the tap series just committed it via flush.
    if (!tapOwned && guestPreviewBpm != null) commitGuestBpm(guestPreviewBpm);
  }

  function onTempoEscape(event) {
    if (event.key === 'Escape' && el.tempoSheet && !el.tempoSheet.hidden) closeTempoSheet();
  }
  document.addEventListener('keydown', onTempoEscape);

  if (el.tempoSheet) {
    el.tempoSheet.addEventListener('click', (event) => {
      if (event.target === el.tempoSheet) closeTempoSheet();
    });
    el.tempoClose?.addEventListener('click', closeTempoSheet);
    el.tempoRange?.addEventListener('pointerdown', () => {
      guestBpmDrag = true;
    });
    el.tempoRange?.addEventListener('touchstart', () => {
      guestBpmDrag = true;
    }, { passive: true });
    el.tempoRange?.addEventListener('input', () => previewGuestBpm(Number(el.tempoRange.value)));
    const commitRange = () => {
      guestBpmDrag = false;
      commitGuestBpm(Number(el.tempoRange.value));
    };
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'change']) {
      el.tempoRange?.addEventListener(type, commitRange);
    }
    el.tempoHalve?.addEventListener('click', () => commitGuestBpm(Math.round(guestDisplayBpm() / 2)));
    el.tempoDouble?.addEventListener('click', () => commitGuestBpm(Math.round(guestDisplayBpm() * 2)));
    el.tempoPresets?.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-tempo]');
      if (chip) commitGuestBpm(Number(chip.dataset.tempo));
    });
    // TAP TEMPO samples on pointerdown; clicks stay for the keyboard.
    let lastTapDown = 0;
    const tapPulse = () => {
      el.tempoTap?.classList.add('is-tap');
      setTimeout(() => el.tempoTap?.classList.remove('is-tap'), 120);
    };
    el.tempoTap?.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      lastTapDown = performance.now();
      tapTempo.tap(lastTapDown);
      tapPulse();
    });
    el.tempoTap?.addEventListener('click', () => {
      if (performance.now() - lastTapDown < 400) return;
      tapTempo.tap();
      tapPulse();
    });
  }
  el.drumAdvCheck?.addEventListener('change', () => {
    const on = Boolean(el.drumAdvCheck.checked);
    if (el.drumAdvPanel) el.drumAdvPanel.hidden = !on;
    if (!on && state.drumWrite !== 'single') {
      state.drumWrite = 'single';
      paintGuestDrumEditRows();
    }
  });
  /* Tap picks the loop length; a held grow asks the host to stamp the bars
     in play over the added span (its 'duplicate' flag) — the amber fill only
     previews when the hold would actually copy. Cue keeps both blocked. */
  el.drumLengthRow?.querySelectorAll('[data-steps]').forEach((chip) => {
    bindHoldTap(chip, {
      arm: () => (Number(chip.dataset.steps) > state.drums.steps && !state.cue?.on ? 'is-arming--dup' : ''),
      onTap: () => {
        if (state.cue?.on) {
          cueToast('Loop length stays in Live');
          return;
        }
        socket.sendControl({ drumLength: Number(chip.dataset.steps) });
      },
      onHold: () => {
        if (state.cue?.on) {
          cueToast('Loop length stays in Live');
          return;
        }
        socket.sendControl({ drumLength: Number(chip.dataset.steps), duplicate: true });
      },
    });
  });
  el.drumPitch?.addEventListener('pointerdown', () => {
    guestPitchDrag = true;
  });
  el.drumPitch?.addEventListener('pointerup', () => {
    guestPitchDrag = false;
  });
  el.drumPitch?.addEventListener('pointercancel', () => {
    guestPitchDrag = false;
  });
  el.drumPitch?.addEventListener('input', () => {
    state.drums.pitch = Math.min(12, Math.max(-12, Math.round(Number(el.drumPitch.value) || 0)));
    syncGuestDrumPitch();
    socket.sendControlThrottled({ drumPitch: state.drums.pitch });
  });

  /** Slider rows for one instrument — shared by the More sheet (full) and
   *  the card's inline .inst-ctl (compact: short labels, CSS squeezes). */
  /** Cue-local preset selection — null while Live, so chips follow the room. */
  const cuePresetIdx = { bass: null, kalimba: null };
  const PRESET_CHIP_DEFS = {
    bass: { ids: BASS_PRESET_IDS, labels: BASS_PRESET_LABELS, index: bassPresetIndex, value: (idx) => idx / 5, fallback: 0 },
    kalimba: { ids: KALIMBA_PRESET_IDS, labels: KALIMBA_PRESET_LABELS, index: kalimbaPresetIndex, value: (idx) => idx, fallback: 0 },
  };
  const presetIdx = (inst) =>
    cuePresetIdx[inst] ?? PRESET_CHIP_DEFS[inst].index(state.effects[inst]?.preset ?? PRESET_CHIP_DEFS[inst].fallback);

  /** The timbre chips on the guest cards + More sheet. In Cue the tap
   * only re-voices the local cue synth — nothing reaches the room. */
  function buildPresetChips(target) {
    const def = PRESET_CHIP_DEFS[target];
    const wrap = document.createElement('div');
    wrap.className = 'preset-chips';
    const active = presetIdx(target);
    def.ids.forEach((id, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip preset-chips__chip';
      chip.dataset[`preset${target}`] = String(idx);
      chip.textContent = def.labels[id];
      chip.classList.toggle('is-on', idx === active);
      chip.addEventListener('click', () => applyPreset(target, idx));
      wrap.append(chip);
    });
    return wrap;
  }

  function applyPreset(target, idx) {
    const value = PRESET_CHIP_DEFS[target].value(idx);
    if (state.cue.on) {
      cuePresetIdx[target] = idx;
      cueSynth?.setPreset(target, value);
    } else {
      // Preset jumps are discrete — immediate send, never the throttle lane.
      socket.sendControl({ effect: { instrument: target, id: 'preset', level: value } });
    }
    syncPresetChips(target);
  }

  /** Repaint chip is-on + the card pick's preset detail without a rebuild. */
  function syncPresetChips(target) {
    const def = PRESET_CHIP_DEFS[target];
    const active = presetIdx(target);
    el.screen?.querySelectorAll(`[data-preset${target}]`).forEach((chip) => {
      chip.classList.toggle('is-on', Number(chip.dataset[`preset${target}`]) === active);
    });
    const pick = el.instCards?.querySelector(`.inst-card[data-card="${target}"] .inst-card__pick`);
    if (!pick) return;
    const label = INSTRUMENTS.find((item) => item.id === target)?.label ?? target;
    if (!pick.querySelector('.chip-label')) paintIconButton(pick, target, label);
    setIconLabel(pick, target, def.labels[def.ids[active]] ?? label);
  }

  function buildGuestRows(target, { compact = false } = {}) {
    const rows = [];
    if (target === 'bass' || target === 'kalimba') rows.push(buildPresetChips(target));
    const level = clampFx(state.levels[target] ?? 1);
    const volumeRow = document.createElement('label');
    volumeRow.className = 'fx-slider';
    volumeRow.style.setProperty('--chip', INSTRUMENT_COLORS[target] || '#e2b43a');
    const volumeName = document.createElement('span');
    volumeName.textContent = `${compact ? 'Vol' : 'Volume'} · ${Math.round(level * 100)}%`;
    const volume = document.createElement('input');
    volume.type = 'range';
    volume.min = '0';
    volume.max = '100';
    volume.step = '1';
    volume.value = String(Math.round(level * 100));
    volume.addEventListener('input', () => {
      const value = Number(volume.value) / 100;
      volumeName.textContent = `${compact ? 'Vol' : 'Volume'} · ${volume.value}%`;
      state.levels[target] = value;
      socket.sendControlThrottled({ level: { instrument: target, value } });
    });
    volumeRow.append(volumeName, volume);
    rows.push(volumeRow);
    const octaveValue = state.octaves[target] ?? defaultOctaves()[target];
    const octaveRow = document.createElement('label');
    octaveRow.className = 'fx-slider fx-slider--octave';
    octaveRow.style.setProperty('--chip', INSTRUMENT_COLORS[target] || '#e2b43a');
    const octaveName = document.createElement('span');
    octaveName.textContent = `${compact ? 'Oct' : 'Octave'} · ${octaveValue}`;
    const octave = document.createElement('input');
    octave.type = 'range';
    octave.min = '1';
    octave.max = '6';
    octave.step = '1';
    octave.value = String(octaveValue);
    octave.setAttribute('aria-label', 'Octave');
    octave.addEventListener('input', () => {
      const value = Number(octave.value);
      octaveName.textContent = `${compact ? 'Oct' : 'Octave'} · ${value}`;
      state.octaves[target] = value;
      socket.sendControlThrottled({ octave: { instrument: target, value } });
      syncScaleGrid();
    });
    octaveRow.append(octaveName, octave);
    rows.push(octaveRow);
    for (const spec of instrumentFxSpecs(target, state.lite)) {
      if (spec.hidden) continue;
      const amount = clampFx(state.effects[target]?.[spec.id] ?? 0);
      const row = document.createElement('label');
      row.className = 'fx-slider';
      row.style.setProperty('--chip', FX_COLORS[spec.id] || '#e2b43a');
      const name = document.createElement('span');
      const specName = (compact ? spec.label : FX_FULL_LABELS[spec.id]) ?? spec.label;
      name.textContent = `${specName} · ${Math.round(amount * 100)}%`;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.dataset.fx = spec.id;
      input.value = String(Math.round(amount * 100));
      input.addEventListener('input', () => {
        const value = Number(input.value) / 100;
        name.textContent = `${specName} · ${input.value}%`;
        // Cue-local cut: while practicing, the bass slider must not reach
        // the room — and it must not dirty the room state copy either.
        if (state.cue.on && target === 'bass' && spec.id === 'cutoff') {
          cueSynth?.setCutoff('bass', value);
        } else {
          if (!state.effects[target]) state.effects[target] = {};
          state.effects[target][spec.id] = value;
          socket.sendControlThrottled({ effect: { instrument: target, id: spec.id, level: value } });
        }
      });
      row.append(name, input);
      rows.push(row);
    }
    return rows;
  }

  function renderGuestSliders() {
    const target = state.fxFor;
    const spec0 = INSTRUMENTS.find((item) => item.id === target);
    if (el.fxTitle) el.fxTitle.textContent = spec0 ? `${spec0.label} · sound` : 'Effect detail';
    el.fxSliders.replaceChildren(...buildGuestRows(target));
  }

  /** The active card's inline controls. Hidden under the landscape rail
   *  (More + sheet take over there) — a mid-drag range keeps its armed
   *  quiet-touch pointer instead of being replaced underneath the finger. */
  function renderInstCtl() {
    const box = el.instCards?.querySelector(`.inst-ctl[data-ctl="${state.instrument}"]`);
    if (!box) return;
    for (const input of box.querySelectorAll('input[type="range"]')) {
      if (input.__rangePointer != null || input.__rangeTouch != null) return;
    }
    box.replaceChildren(...buildGuestRows(state.instrument, { compact: true }));
  }

  socket.on('disconnect', () => {
    setStatus('connection lost', 'error');
    /* The epoch is over — every piece of wire measurement (RTT window,
       run-pulse freshness, clock readiness) belongs to the dead socket;
       drop it so a reconnect re-warms from scratch. */
    for (const timer of pingBurstTimers.splice(0)) clearTimeout(timer);
    pongsSeen = 0;
    lastPongAt = 0;
    rttSamples.length = 0;
    oneWayMs = 0;
    runPulseAt = 0;
    clockReady = false;
    trim = 0;
    pendingCorrection = 0;
  });
  // A (re)connect's wire path is unmeasured — re-probe immediately; the
  // post-join burst covers the very first connect too.
  socket.on('connect', () => pingBurst());
  socket.on(EVENTS.sessionClosed, () => setStatus('host closed the session', 'error'));
  let guestStep = null;
  /* Sequence guard for volatile pulses: a packet is stale only when its
     emit-time step trails the last ACCEPTED wire step — reorder protection.
     It must NOT compare against the extrapolated guestStep: that clock
     already runs ~one wire-hop ahead, so every late packet would read
     "stale" and the carrier's phase would freeze at join time forever. */
  let lastWireStep = -1;
  /** Tempo for the local 16th extrapolation — pulse.bpm, else the snapshot's. */
  let guestTickBpm = 96;
  /** The docked strip — assigned far below (after the pad exists); early
     wire pulses reach applyPulseStep first, so this must not be TDZ-bound. */
  let strip = null;
  /** The TouchPad itself — a host:state pack landing mid-init reaches
     unlock()/applyPadTuning() before the constructor below runs. */
  let pad = null;
  /** Same hazard: syncCueChrome()/syncFxModeChips() read these on packs
     that can beat the DOM wiring at the bottom of this function. */
  let padFxChip = null;
  let padSamplerChip = null;
  let fxModes = null;
  /** Same for the Lite FX playhead elements — built below, ticked by the
     pulse path that can run first. */
  let fxPlayhead = null;
  let fxCarrier = null;
  let fxCarrierState = { running: false, seconds: 1, steps: 16, anchorStep: 0, anchorAt: 0 };
  /** True one-way wire latency in ms — the median of the last 5 ping RTTs
     halved, clamped to a sane ceiling. The old implied−pulseStep EWMA
     compared the carrier to its own compensated anchor, so jitter ratcheted
     it forward without bound; a real round-trip measurement cannot. */
  const rttSamples = [];
  let oneWayMs = 0;
  /** One-way latency in 16ths at the wire tempo — the playhead's anchor
     offset (median RTT/2: at these jitters packets can't overtake, so the
     accepted set's mean transit IS the median hop). */
  function guestOneWaySteps() {
    return Math.min(3, Math.max(0, oneWayMs / guestStepMs()));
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
    /* A transport stop resets the host's absolute step count to 0 — clear
       the wire-sequence guard or every pulse of the next run would read
       stale (step ≤ old lastWireStep) and the guest clock would freeze.
       The stamp clock disarms with it: only a fresh running pulse re-arms
       clientStep. */
    if (!next) {
      lastWireStep = -1;
      runPulseAt = 0;
      trim = 0;
      clockReady = false;
      pendingCorrection = 0;
      if (guestStepTimer) { clearTimeout(guestStepTimer); guestStepTimer = 0; }
    } else if (lastPongAt > 0 && performance.now() - lastPongAt > 2000) {
      /* A start after a quiet stretch — the last RTT may predate a network
         change; re-probe before stamps trust the one-way estimate. (No
         pong ever → the join burst is still in flight, don't double it.) */
      pingBurst();
    }
    paintGuestTransport();
  }

  /** The wire pulse now ticks only every 4th step — between pulses the guest
     extrapolates 16ths locally, but only while a sheet, the sampler grid, or
     recorded marks give them something visible to animate. */
  function pulseVisualsNeeded() {
    return !el.notesSheet.hidden || !el.drumsSheet.hidden || state.padMode === 'sampler' || state.marks.length > 0 || (state.openMarks?.length ?? 0) > 0;
  }

  /** The paint work of one tick — wire pulses and local interpolation both
     run through here so the two paths look identical. `frac` shifts the
     carrier's anchor forward — pulse packets pass their estimated wire
     latency so a late packet anchors where the transport was THEN, not at
     arrival. Returns the carrier's phase gap in steps (for the latency
     estimator); null when the strip isn't running. */
  let lastShownStep = -1;
  function applyPulseStep(step, running, frac = 0, slackMs, drive = false) {
    if (step >= 0) guestStep = step;
    if (typeof running === 'boolean') syncGuestTransport(running);
    const on = Boolean(running);
    syncGuestPulse(on, step);
    /* Driven mode rewrites the carrier's seek every frame — the estimate
       clock IS the truth, so no slack band. The sparse path (state echoes)
       still anchors with slack. The carrier paces by the wire tempo
       (guestTickBpm), not guestDisplayBpm(): a local tempo drag would
       otherwise sweep the playhead at a rate the transport isn't running. */
    const n = Math.max(1, state.noteSteps || 16);
    const tickBeat = (guestStepMs() * 4) / 1000;
    const tickArgs = {
      step: Math.max(0, Math.floor(step)),
      running: on,
      beatSeconds: tickBeat,
      steps: n,
      frac,
      slackMs: slackMs ?? 45,
    };
    if (drive) tickArgs.drivePos = ((step % n) + n) % n;
    const lag = strip?.tick(tickArgs) ?? null;
    tickFxPlayhead({ ...tickArgs });
    // Flash/marker paints ride the shown position — and fire only on a step
    // TRANSITION: the rAF drive calls this 60×/s, where a repeat flash
    // would restart the cue instead of letting it hold.
    const shownStep = Math.round(step + frac);
    if (shownStep !== lastShownStep || !on) {
      lastShownStep = shownStep;
      renderer.setLitStep(running ? shownStep % Math.max(1, state.noteSteps) : -1);
      // Recorded hits flash the pads they fire on — the same cue the host
      // gets. Gate hits stay lit for their real (fractional) hold length.
      if (running && state.noteSteps > 0) {
        const local = ((shownStep % state.noteSteps) + state.noteSteps) % state.noteSteps;
        const stepMs = 60000 / Math.max(40, Number(state.bpm) || 120) / 4;
        for (const note of state.marks) {
          if (note.instrument !== SAMPLER_INSTRUMENT || !note.sample) continue;
          if (note.step !== local) continue;
          if (sampleMode(note.sample) === 'gate') {
            let span = (note.endStep ?? note.step + 1) - note.step;
            if (span <= 0) span += state.noteSteps;
            samplerUi.flashFor(note.sample, span * stepMs);
          } else {
            samplerUi.flash(note.sample);
          }
        }
      }
      if (!el.drumsSheet.hidden) drumGrid.setLit(shownStep % Math.max(1, state.drums.steps));
      if (!el.notesSheet.hidden && state.noteSteps > 0) {
        setRollPlayhead(el.noteTape, ((shownStep % state.noteSteps) + state.noteSteps) % state.noteSteps);
      }
    }
    return lag;
  }

  /* The guest's transport estimate: a base step anchored at a wall instant,
     extrapolated at the WIRE rate — nominalStepMs comes off the transport's
     own bpm (pulse.rate, display bpm as fallback), and a narrow PLL trim
     absorbs whatever drift is left. Pulses slew the clock toward their
     measured truth (step + RTT/2): a pulse's VALUE is an exact posNow
     sample, only its arrival time jitters. The step-boundary drive renders
     the estimate — the carrier never free-runs. */
  let guestClock = null; // { base: steps, at: perfMs }
  let guestStepTimer = 0;
  /* Nominal 16th-step duration off the wire rate; trim is a slow integral
     of the phase error — bounded ±1.5% so packet jitter can't steer the
     rate, only a persistent phase error can. Reset on reliable pulses,
     rate changes and transport stops. */
  let nominalStepMs = 156.25; // 60000 / (96 * 4) — guestTickBpm's default
  let trim = 0;
  /** perf.now() of the last accepted pulse with running === true — the
     clientStep gate needs one AFTER the latest start / unhide. */
  let runPulseAt = 0;
  /** Latched stamp readiness: running transport + a measured RTT + a fresh
     running pulse + a real clock — lifecycle events disarm it. */
  let clockReady = false;
  /** Per-tick clock corrections stay under the carrier's 0.5-step yank
     gate — bigger errors are eaten over the next pulses. Rebases AND
     slews share one queue so two sources can't stack inside one write
     window and jump the carrier past the gate. */
  /* The yank gate watches RENDERED frames: a drain's shift plus the
     carrier's own advance (~0.13/frame) lands in the same ~16ms diff — so
     the per-window correction must leave headroom under 0.5, AND a
     pulse-handler drain + boundary-tick drain can share one frame-gap.
     Sliding window: ≤0.28 steps of correction per 130ms (≈one step) —
     any single frame can carry at most that much shift (plus ~0.2 of
     natural advance on a late frame — still under the 0.5-step gate),
     and back-to-back drains split it instead of stacking into one frame. */
  const MAX_TICK_CORRECTION = 0.28;
  const DRAIN_WINDOW_MS = 130;
  const drainLog = []; // [perfMs, |steps|] — spends inside the window
  /** PLL: phase error integrates into the rate this slowly (per pulse),
     and never past ±1.5% in total. */
  const PLL_GAIN = 0.002;
  const PLL_TRIM_MAX = 0.015;
  let pendingCorrection = 0;
  function shiftClock(delta) {
    pendingCorrection += delta;
  }
  function drainCorrection() {
    if (!pendingCorrection || guestClock == null) return;
    const now = performance.now();
    while (drainLog.length && now - drainLog[0][0] >= DRAIN_WINDOW_MS) drainLog.shift();
    const avail = Math.max(0, MAX_TICK_CORRECTION - drainLog.reduce((a, [, d]) => a + d, 0));
    if (avail <= 0) return;
    const d = Math.min(avail, Math.max(-avail, pendingCorrection));
    pendingCorrection -= d;
    drainLog.push([now, Math.abs(d)]);
    /* Re-anchor at the CURRENT extrapolated position — dropping the
       (now − at)/stepMs term would rewind the clock by the elapsed
       stretch every drain. */
    guestClock = { base: guestClockPos() + d, at: now };
  }
  function guestStepMs() {
    return nominalStepMs * (1 + trim);
  }
  function guestClockPos() {
    return guestClock.base + (performance.now() - guestClock.at) / guestStepMs();
  }
  function updateClockReady() {
    clockReady = Boolean(
      state.transportRunning && pongsSeen > 0 && runPulseAt > 0 && guestClock != null,
    );
  }
  /** The stamp offered to the host: this clock's own reading — sent only
     while every leg of the measurement is live, else omitted entirely. */
  function clientClockPos() {
    if (!clockReady || !state.transportRunning || guestClock == null) return null;
    /* The last accepted running pulse must be recent — ~2 wire intervals
       at the current tempo — a starved clock can't keep stamping on a
       frozen base. */
    const freshMs = Math.min(9000, Math.max(2000, 8 * guestStepMs()));
    if (performance.now() - runPulseAt > freshMs) {
      clockReady = false;
      return null;
    }
    const pos = guestClockPos();
    return Number.isFinite(pos) && pos >= 0 ? pos : null;
  }
  /* The carrier free-runs on the compositor — a single step-boundary
     timer re-anchors its phase via applyPulseStep's currentTime write,
     at ~4-8Hz instead of a 60-120Hz rAF loop. */
  function ensureGuestDrive() {
    if (guestStepTimer || !state.transportRunning || guestClock == null || !pulseVisualsNeeded()) return;
    const stepMs = guestStepMs();
    const local = guestClockPos();
    const wait = Math.max(20, (1 - (local % 1)) * stepMs);
    guestStepTimer = setTimeout(() => {
      guestStepTimer = 0;
      if (!state.transportRunning || guestClock == null || !pulseVisualsNeeded()) return;
      drainCorrection();
      applyPulseStep(guestClockPos(), true, 0, 0, true);
      ensureGuestDrive();
    }, wait);
  }

  socket.on(EVENTS.pulse, ({ step, running, bpm, reliable, rate }) => {
    if (!(step >= 0)) return;
    // pulse.bpm times the local extrapolation — snapshots still own state.bpm.
    // It also carries live preview tempos: the digits follow without a commit.
    guestTickBpm = Math.min(200, Math.max(40, Number.isFinite(Number(bpm)) ? Number(bpm) : Number(state.bpm) || 96));
    if (Number.isFinite(Number(bpm)) && !guestBpmDrag) paintGuestBpm();
    /* The clock paces by the transport's real rate (pulse.rate); display
       bpm can lie during a tap-tempo guess. A rate change drops the trim —
       it was integrated against the old rate — but sub-0.5% rate noise
       (transport.bpm.value flickers in the last decimals) must NOT reset
       the PLL or retune the carrier. */
    const clockBpm = Math.min(200, Math.max(40, Number.isFinite(Number(rate)) ? Number(rate) : guestTickBpm));
    const nextNominal = 60000 / (clockBpm * 4);
    if (Math.abs(nextNominal - nominalStepMs) > nominalStepMs * 0.005) {
      nominalStepMs = nextNominal;
      trim = 0;
    }
    // Pulses carry the ABSOLUTE transport step, which never wraps — stale
    // means "emitted before the last accepted wire tick", full stop. The
    // guard applies to RELIABLE pulses too: an independently-jittered
    // reliable packet can land behind later volatiles, and its re-anchor
    // is instant — an unguarded one rewinds the clock past the yank gate.
    // A transport restart is safe: running:false resets lastWireStep
    // first, so the fresh epoch's step 0 is never stale.
    const lagSteps = guestOneWaySteps();
    const stale = step <= lastWireStep;
    if (stale) {
      if (typeof running === 'boolean') syncGuestTransport(running);
      return;
    }
    lastWireStep = step;
    /* Every pulse arrives ~one wire hop late — its truth is step + the
       measured RTT/2 (in steps). Boundary pulses snap the clock; volatile
       ones slew it — capped under the playhead's 0.5-step yank gate, so a
       bigger error spreads over the next ticks instead of jumping the
       carrier in one frame. */
    const now = performance.now();
    drainCorrection(); // a queued rebase/slew lands first — still ≤0.40
    const target = step + lagSteps;
    const pos = guestClock ? guestClockPos() : null; // old-rate read: continuous
    if (globalThis.__pulseTrace) {
      (globalThis.__pulseTrace = globalThis.__pulseTrace === true ? [] : globalThis.__pulseTrace).push({
        wire: +step.toFixed(2), rel: !!reliable, lag: +lagSteps.toFixed(2),
        clockBefore: pos == null ? null : +pos.toFixed(2), target: +target.toFixed(2),
      });
      if (globalThis.__pulseTrace.length > 60) globalThis.__pulseTrace.shift();
    }
    if (running === true) runPulseAt = now;
    if (reliable || pos == null) {
      // A boundary re-anchor is also a rate epoch — and swallows the queue.
      trim = 0;
      pendingCorrection = 0;
      guestClock = { base: target, at: now };
    } else {
      const err = target - pos;
      /* A persistent phase error IS a rate error — the PLL integrates it
         slowly so a jittered packet moves nothing but real drift gets
         absorbed. err>0 (clock behind) needs a FASTER clock — a smaller
         stepMs — so the integral runs opposite the error sign. The slew
         itself queues — the drain below lands ≤0.40 of it now, the rest
         on the next ticks. */
      trim = Math.min(PLL_TRIM_MAX, Math.max(-PLL_TRIM_MAX, trim - Math.min(1, Math.max(-1, err)) * PLL_GAIN));
      /* Queued — the next boundary tick (or the next pulse's drain) lands
         ≤0.40 of it. Draining right here would stack on top of whatever
         the top-drain just applied and jump the carrier past the gate. */
      shiftClock(err * 0.25);
    }
    updateClockReady();
    applyPulseStep(guestClockPos(), running, 0, 0, true);
    ensureGuestDrive();
  });

  /* Latency probes: a 3-ping burst at join, socket reconnect, and stale
     transport starts — each ping rides the true
     guest→server→host→server→guest path — then a steady ~3.2s cadence.
     Burst timers are tracked so disconnect/destroy clears them. */
  const PING_BURST_OFFSETS = [0, 180, 380];
  const pingBurstTimers = [];
  /** Valid pongs since connect — a clientClockReady input. */
  /** Valid pongs since connect — a clientClockReady input. */
  let pongsSeen = 0;
  let lastPongAt = 0;
  function pingBurst() {
    for (const timer of pingBurstTimers.splice(0)) clearTimeout(timer);
    for (const ms of PING_BURST_OFFSETS) {
      pingBurstTimers.push(setTimeout(() => socket.ping(Date.now()), ms));
    }
  }
  const pingTimer = setInterval(() => socket.ping(Date.now()), 3200);

  socket.lagProvider = () => oneWayMs;
  socket.stepProvider = () => clientClockPos();
  socket.on(EVENTS.pong, ({ t0 } = {}) => {
    const rtt = Date.now() - Number(t0);
    if (!(rtt > 0) || rtt > 2000) return;
    rttSamples.push(rtt);
    if (rttSamples.length > 5) rttSamples.shift();
    const sorted = [...rttSamples].sort((a, b) => a - b);
    /* One RTT is trusted outright; two take the MIN (a lone TCP spike
       can't inflate the one-way estimate); three or more take the median —
       unbiased on symmetric jitter, spikes cut. Clamped to a sane ceiling. */
    const half =
      sorted.length === 1
        ? sorted[0] / 2
        : sorted.length === 2
          ? sorted[0] / 2
          : sorted[Math.floor(sorted.length / 2)] / 2;
    const prevOneWay = oneWayMs;
    const rawOneWay = Math.min(300, Math.max(0, half));
    /* Sub-12ms median moves are jitter, not a transit change — publishing
       them would swing lagSteps AND rebase the clock by pure noise (~0.1
       step per publish). Material moves only; the first pong always
       publishes. */
    if (pongsSeen === 0 || Math.abs(rawOneWay - oneWayMs) >= 12) {
      oneWayMs = rawOneWay;
    }
    pongsSeen += 1;
    lastPongAt = performance.now();
    /* Every PUBLISHED estimate rebases the clock by the delta — during
       warmup (the anchor went up with oneWayMs = 0) that's the whole
       anchor correction; afterward it's the median washing out, so an
       unlucky early median can't hold the clock biased while the window
       refills. Deltas drain ≤0.40 steps at the next tick/pulse, so the
       carrier never sees a >0.5-step jump — and lagSteps moves by the
       same amount, keeping the slew's target consistent. */
    if (guestClock != null) {
      const delta = (oneWayMs - prevOneWay) / guestStepMs();
      if (delta) shiftClock(delta);
    }
    updateClockReady();
  });
  const GUEST_DIVISIONS = new Set(REPEAT_ORDER);
  /** The master slider under a finger (element), so host echoes don't fight it. */
  let guestMasterDrag = null;

  function guestMasterLabel(key) {
    if (key === 'cutoff') {
      const amount = state.masterFx.cutoff;
      if (amount < 0.02) return 'Cutoff · Off';
      return `Cutoff · ${Math.round(masterCutoffHz(amount))} Hz`;
    }
    if (key === 'grit') {
      return `8-bit grit · ${state.masterFx.grit < 0.02 ? 'Off' : `${Math.round(state.masterFx.grit * 100)}%`}`;
    }
    if (key === 'volume') {
      return `Master volume · ${Math.round(state.masterFx.volume * 100)}%`;
    }
    return `Wah frequency · ${state.masterFx.wah < 0.02 ? 'Off' : `${Math.round(160 * Math.pow(2400 / 160, state.masterFx.wah))} Hz`}`;
  }

  function syncGuestMasterSliders() {
    if (el.masterSheet.hidden) return;
    el.masterSliders?.querySelectorAll('[data-master]').forEach((input) => {
      const key = input.dataset.master;
      if (input === guestMasterDrag) return;
      const next = String(Math.round(state.masterFx[key] * 100));
      if (input.value !== next) input.value = next;
      const name = input.previousElementSibling;
      if (name) name.textContent = guestMasterLabel(key);
    });
  }

  function renderGuestMaster() {
    const rows = [];
    const add = (key) => {
      const row = document.createElement('label');
      row.className = 'fx-slider fx-slider--master';
      const name = document.createElement('span');
      name.textContent = guestMasterLabel(key);
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.dataset.master = key;
      input.value = String(Math.round(state.masterFx[key] * 100));
      const claim = () => {
        guestMasterDrag = input;
      };
      const release = () => {
        if (guestMasterDrag === input) guestMasterDrag = null;
      };
      input.addEventListener('pointerdown', claim);
      input.addEventListener('pointerup', release);
      input.addEventListener('pointercancel', release);
      input.addEventListener('input', () => {
        if (state.cue.on) return;
        const value = Number(input.value) / 100;
        state.masterFx[key] = value;
        name.textContent = guestMasterLabel(key);
        socket.sendControlThrottled({ masterFx: { [key]: value } });
      });
      row.append(name, input);
      rows.push(row);
    };
    // A lite host has no 8-bit/wah inserts — only the volume slider stays.
    for (const key of state.lite ? ['volume'] : ['grit', 'wah', 'volume']) add(key);
    el.masterSliders.replaceChildren(...rows);
  }

  /* ---------- Pad mode: Notes, or the master FX surface ---------- */

  /** FX pad fingers, insertion-ordered — the newest finger drives the master. */
  const fxFingers = new Map();

  const DUB_ZONE_LABELS = ['—', '1/4', '1/8', '3/16', '1/16'];
  function fxZone(point) {
    const divisions = state.masterFx.mode === 'dub' ? FX_DUB_DIVISIONS : FX_PAD_DIVISIONS;
    const index = Math.min(divisions.length - 1, Math.max(0, Math.floor(point.x * divisions.length)));
    const division = divisions[index];
    const label = state.masterFx.mode === 'dub'
      ? DUB_ZONE_LABELS[index]
      : division ? `1/${division.replace('n', '')}` : '—';
    return { division, label };
  }

  /** Filter amount above/below the Y middle. |y − 0.5| inside the dead band is Off. */
  const FX_DEAD = 0.04;
  function fxFilter(point) {
    const t = point.y * 2 - 1;
    const edge = FX_DEAD * 2;
    const amount = Math.abs(t) <= edge ? 0 : clampFx((Math.abs(t) - edge) / (1 - edge));
    return {
      cutoff: t < 0 ? amount : 0,
      hipass: t > 0 ? amount : 0,
      label:
        amount < 0.02
          ? 'open'
          : t > 0
            ? `${masterHipassHz(amount) >= 1000 ? `${(masterHipassHz(amount) / 1000).toFixed(1)} kHz` : `${Math.round(masterHipassHz(amount))} Hz`} HP`
            : `${masterCutoffHz(amount) >= 1000 ? `${(masterCutoffHz(amount) / 1000).toFixed(1)} kHz` : `${Math.round(masterCutoffHz(amount))} Hz`} LP`,
    };
  }

  /** Grit mode's Y: a signed wah sweep — up opens bright, down sweeps dark. */
  function fxWah(point) {
    const t = point.y * 2 - 1;
    const edge = FX_DEAD * 2;
    const amount = Math.abs(t) <= edge ? 0 : clampFx((Math.abs(t) - edge) / (1 - edge));
    const signed = amount === 0 ? 0 : Math.sign(t) * amount;
    return {
      wah: signed,
      label: amount < 0.02 ? 'open' : `wah ${t > 0 ? '+' : '−'}${Math.round(amount * 100)}`,
    };
  }

  function fxCaption(point) {
    if (state.masterFx.mode === 'grit') {
      const grit = clampFx(point.x);
      return `${grit < 0.02 ? 'clean' : `${Math.round(grit * 100)}%`} · ${fxWah(point).label}`;
    }
    return `${fxZone(point).label} · ${fxFilter(point).label}`;
  }

  /**
   * FX touches ride the existing control channel: masterHold carries the
   * stutter on/off + division, masterFx carries the bipolar filter (lowpass
   * below the Y middle, highpass above it). No new protocol.
   */
  function driveFxPad() {
    const point = [...fxFingers.values()].pop();
    if (!point) {
      state.masterFx.hold = false;
      state.masterFx.cutoff = 0;
      state.masterFx.hipass = 0;
      state.masterFx.grit = 0;
      state.masterFx.wahSweep = 0;
      state.masterFx.dub = 0;
      setLabel('—');
      // Both releases are final values and ride the reliable channel: a
      // dropped volatile here left the host filter clamped after the finger
      // was already gone. sendControl also drops any queued move value.
      socket.sendControl({ masterHold: { hold: false } });
      socket.sendControl({ masterFx: { cutoff: 0, hipass: 0, grit: 0, wahSweep: 0, dub: 0 } });
      return;
    }
    if (state.masterFx.mode === 'grit') {
      const grit = clampFx(point.x) < 0.02 ? 0 : clampFx(point.x);
      const { wah } = fxWah(point);
      state.masterFx.grit = grit;
      state.masterFx.wahSweep = wah;
      socket.sendControlThrottled({ masterFx: { grit, wahSweep: wah } }, { ms: 12 });
      setLabel(fxCaption(point));
      return;
    }
    if (state.masterFx.mode === 'dub') {
      const { division } = fxZone(point);
      const { cutoff, hipass } = fxFilter(point);
      const dub = division ? 1 : 0;
      const edge = dub !== state.masterFx.dub || (dub && state.masterFx.dubDiv !== division);
      if (division) state.masterFx.dubDiv = division;
      state.masterFx.dub = dub;
      state.masterFx.cutoff = cutoff;
      state.masterFx.hipass = hipass;
      // The delay-send edge is discrete and stays reliable; only the bipolar
      // filter rides the throttled volatile path.
      if (edge) socket.sendControl({ masterFx: { dub, dubDiv: state.masterFx.dubDiv } });
      socket.sendControlThrottled({ masterFx: { cutoff, hipass } }, { ms: 12 });
      setLabel(fxCaption(point));
      return;
    }
    const { division } = fxZone(point);
    const { cutoff, hipass } = fxFilter(point);
    // The left lane is filter-only: there the finger drops the stutter but
    // keeps steering the filter.
    const wantsHold = Boolean(division);
    const wasHeld = state.masterFx.hold;
    const divisionChanged = wantsHold && state.masterFx.division !== division;
    if (wantsHold) state.masterFx.division = division;
    state.masterFx.hold = wantsHold;
    state.masterFx.cutoff = cutoff;
    state.masterFx.hipass = hipass;
    // The stutter edge is discrete and stays reliable; only the bipolar
    // filter rides the throttled volatile path.
    if (wantsHold !== wasHeld || divisionChanged) {
      socket.sendControl({ masterHold: { hold: wantsHold, division: division ?? '16n' } });
    }
    socket.sendControlThrottled({ masterFx: { cutoff, hipass } }, { ms: 12 });
    setLabel(fxCaption(point));
  }

  function fxPadDown(point) {
    fxFingers.set(point.id, { x: point.x, y: point.y });
    el.pad.classList.add('is-active');
    renderer.update(point.id, point);
    driveFxPad();
  }

  function fxPadMove(point) {
    if (!fxFingers.has(point.id)) return;
    fxFingers.set(point.id, { x: point.x, y: point.y });
    renderer.update(point.id, point);
    driveFxPad();
  }

  function fxPadUp(point) {
    fxFingers.delete(point.id);
    renderer.update(point.id, null);
    if (!pad.activePointers.size) el.pad.classList.remove('is-active');
    driveFxPad();
  }

  /**
   * Held fingers leave through the OLD mode first: a notes finger sends its
   * note-off, an FX finger releases the stutter — nothing hangs on the flip.
   */
  /**
   * Guest pad tuning mirrors the host's: FX rides near pointer rate with a
   * division-zone bypass, keys sit calmer, the sampler lane (which ignores
   * moves) only gets a CPU budget. state.lite is the host-advertised flag.
   */
  function applyPadTuning(mode) {
    if (!pad) return; // mid-init wire pack — re-runs post-construction below
    const tier = state.lite ? 'soft' : 'full';
    const throttle = mode === 'fx'
      ? { full: 12, soft: 16 }[tier]
      : mode === 'sampler'
        ? { full: 33, soft: 40 }[tier]
        : { full: 16, soft: 24 }[tier];
    pad.setThrottleMs(throttle);
    pad.setZoneBypassCount(
      mode === 'fx'
        ? state.masterFx.mode === 'grit'
          ? 0
          : state.masterFx.mode === 'dub'
            ? FX_DUB_DIVISIONS.length
            : FX_PAD_DIVISIONS.length
        : 0,
    );
  }

  function setPadMode(next) {
    const mode = ['fx', 'sampler'].includes(next) ? next : 'notes';
    if (mode === state.padMode) return;
    pad?.releaseHeld();
    fxFingers.clear();
    // releaseAll() ends a held SOLO — the up edge still reaches the host.
    samplerUi.releaseAll();
    // The sampler owns the pad — a take still open on the notes pad ends here.
    if (mode === 'sampler' && state.recording) setRecording(false);
    if (state.padMode === 'sampler') state.samplerEdit = '';
    state.padMode = mode;
    applyPadTuning(mode);
    clearPop?.close();
    syncChrome();
    // Sampler lanes are one of the cases interpolated ticks still paint.
    ensureGuestDrive();
  }

  /** The pencil alone is enough — the merged tune/erase layer can read as
     plain "edit" (✎ also covers wiping a pad's hits). */
  function paintSampleEditButton(button) {
    button.classList.add('has-icon', 'sample-edit-btn');
    const text = document.createElement('span');
    text.className = 'chip-label';
    text.textContent = 'Edit';
    button.replaceChildren(chipIcon('edit'), text);
  }

  el.sampleEdit?.addEventListener('click', () => {
    // The edit button toggles the merged tune/erase layer on the pads.
    state.samplerEdit = state.samplerEdit ? '' : 'edit';
    samplerUi.releaseAll();
    samplerUi.setEditMode(state.samplerEdit);
    syncChrome();
  });

  /**
   * The guest grid only emits controls — the host turns them into sound and
   * echoes the tuning back through host:state.
   */
  const samplerUi = createSampleGrid(el.sampler, {
    editMode: () => state.samplerEdit,
    params: (id) => state.sampleParams[id],
    onHit: (id, meta) => {
      if (state.audioReady && !state.cue.on) socket.sendControl({ sampleHit: id, lagMs: meta?.lagMs });
    },
    onRelease: (id, meta) => {
      if (state.audioReady && !state.cue.on) socket.sendControl({ sampleRelease: id, lagMs: meta?.lagMs });
    },
    onSolo: (held) => {
      if (state.audioReady && !state.cue.on) socket.sendControl({ sampleSolo: held });
    },
    onTune: (id, next, phase) => {
      const params = state.sampleParams[id];
      if (params && next) {
        params.pitch = next.pitch;
        params.stretch = next.stretch;
        params.volume = next.volume;
      }
      if (phase === 'start' || !state.audioReady || state.cue.on) return;
      const tune = { sample: id, pitch: next.pitch, stretch: next.stretch, volume: next.volume };
      // 'set' commits skip the host-side audition.
      if (phase === 'end' || phase === 'set') socket.sendControl({ sampleTuneDone: { ...tune, quiet: phase === 'set' } });
      else socket.sendControlThrottled({ sampleTune: tune });
    },
    onErase: (id) => {
      if (state.audioReady && !state.cue.on) socket.sendControl({ sampleClear: id });
    },
    // Picking a sample in the panel plays it on the host — never recorded.
    onSelect: (id) => {
      if (state.audioReady && !state.cue.on) socket.sendControl({ samplePreview: id });
    },
    // Done keeps the committed params and leaves the edit layer.
    onDone: () => {
      state.samplerEdit = '';
      samplerUi.releaseAll();
      syncChrome();
    },
    hasHits: (id) => state.marks.some((note) => note.instrument === SAMPLER_INSTRUMENT && note.sample === id),
    panelHost: el.screen,
  });

  el.master?.addEventListener('click', () => {
    if (state.cue.on) {
      cueToast('Master effects stay in Live');
      return;
    }
    renderGuestMaster();
    el.masterSheet.hidden = false;
  });
  el.masterClose?.addEventListener('click', () => {
    el.masterSheet.hidden = true;
  });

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
      applyPadTuning(state.padMode);
      el.screen.classList.toggle('is-lite', payload.lite);
      if (!el.fxSheet.hidden) renderGuestSliders();
      renderInstCtl();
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
      for (const key of ['cutoff', 'hipass', 'grit', 'wah', 'dub', 'volume']) {
        if (!Number.isFinite(Number(next[key])) || dragKey === key) continue;
        if ((key === 'cutoff' || key === 'hipass') && fxFingers.size) continue;
        state.masterFx[key] = clampFx(next[key]);
      }
      if (Number.isFinite(Number(next.wahSweep)) && !fxFingers.size) {
        state.masterFx.wahSweep = Math.max(-1, Math.min(1, Number(next.wahSweep)));
      }
      if (typeof next.dubDiv === 'string' && FX_DUB_DIVISIONS.includes(next.dubDiv) && !fxFingers.size) {
        state.masterFx.dubDiv = next.dubDiv;
      }
      if (typeof next.mode === 'string' && FX_MODES.includes(next.mode) && !fxFingers.size) {
        setFxMode(next.mode, { local: true });
      }
      syncGuestMasterSliders();
    }
    if ((state.root !== previousRoot || state.scale !== previousScale) && !el.notesSheet.hidden) paintGuestNotes();
    if (payload?.effects && typeof payload.effects === 'object') {
      // Harmony patches echo every ~90 ms while the host drags — the sheet
      // sliders only repaint on a real change so a local drag is not cut.
      // Merge strictly the keys the patch carried: a partial patch must not
      // read as wiping the instruments it omitted.
      let changed = false;
      let ownChanged = false;
      for (const inst in payload.effects) {
        const patch = payload.effects[inst];
        if (!patch || typeof patch !== 'object') continue;
        let target = state.effects[inst];
        if (!target) target = state.effects[inst] = {};
        for (const id in patch) {
          if (target[id] !== patch[id]) {
            target[id] = patch[id];
            changed = true;
            if (inst === state.instrument) ownChanged = true;
          }
        }
      }
      if (changed && !el.fxSheet.hidden) renderGuestSliders();
      if (ownChanged) renderInstCtl();
      if (changed) syncEightChips();
    }
    if (payload?.levels && typeof payload.levels === 'object') {
      state.levels = { ...state.levels, ...payload.levels };
      renderInstCtl();
    }
    if (payload?.octaves && typeof payload.octaves === 'object') {
      state.octaves = { ...state.octaves, ...payload.octaves };
      renderInstCtl();
    }
    if (Number.isFinite(Number(payload?.bpm))) {
      const next = Math.min(200, Math.max(40, Number(payload.bpm)));
      if (next !== state.bpm) {
        state.bpm = next;
        if (!guestBpmDrag) {
          syncGuestPulse(el.pad.classList.contains('is-pulsing'), guestStep ?? 0, { retune: true });
        }
      }
      // A snapshot bpm answers our pending commit — the drag flag keeps a
      // gesture's own preview alive until the finger lifts.
      if (!guestBpmDrag) guestPreviewBpm = null;
      paintGuestBpm();
    }
    if (payload?.drums && typeof payload.drums === 'object') applyHostDrums(payload.drums);
    if (payload?.sampler && typeof payload.sampler === 'object') {
      // Pad tuning is host-owned: fold the echo in and repaint the badges.
      if (payload.sampler.params && typeof payload.sampler.params === 'object') {
        for (const spec of SAMPLE_BANK) {
          const next = payload.sampler.params[spec.id];
          if (!next) continue;
          const params = {
            pitch: Math.round(Number(next.pitch) || 0),
            stretch: Number(next.stretch) || 1,
            volume: clampSampleVolume(next.volume ?? 1),
          };
          const current = state.sampleParams[spec.id];
          state.sampleParams[spec.id] = params;
          if (!current || current.pitch !== params.pitch || current.stretch !== params.stretch || current.volume !== params.volume) {
            samplerUi.updateParam(spec.id);
          }
        }
      }
      if (typeof payload.sampler.solo === 'boolean') samplerUi.setSoloRemote(payload.sampler.solo);
    }
    if (typeof payload?.transport === 'boolean') syncGuestTransport(payload.transport);
    if (Number.isFinite(Number(payload?.loopBars))) {
      state.noteSteps = Number(payload.loopBars);
      paintGuestBars();
      if (guestStep != null) {
        /* drivePos must be the LIVE clock — guestStep is only the last
           rendered write, up to a full pulse interval stale (~2-4 steps);
           stamping it back onto the carrier rewinds the playhead. */
        const n = Math.max(1, state.noteSteps);
        const drive = state.transportRunning && guestClock != null
          ? ((guestClockPos() % n) + n) % n
          : (state.transportRunning ? ((guestStep % n) + n) % n : null);
        const beatSec = guestStepMs() * 4 / 1000;
        strip?.tick({ step: Math.max(0, Math.floor(guestStep)), running: state.transportRunning, beatSeconds: beatSec, steps: n, drivePos: drive });
        tickFxPlayhead({ step: Math.max(0, Math.floor(guestStep)), running: state.transportRunning, beatSeconds: beatSec, steps: n, drivePos: drive });
      }
    }
    if (payload?.loopNotes && typeof payload.loopNotes === 'object') {
      const pack = payload.loopNotes;
      if (Number.isFinite(Number(pack.noteSteps))) {
        state.noteSteps = Number(pack.noteSteps);
        paintGuestBars();
        if (guestStep != null) {
          const n = Math.max(1, state.noteSteps);
          const drive = state.transportRunning && guestClock != null
            ? ((guestClockPos() % n) + n) % n
            : (state.transportRunning ? ((guestStep % n) + n) % n : null);
          const beatSec = guestStepMs() * 4 / 1000;
          strip?.tick({ step: Math.max(0, Math.floor(guestStep)), running: state.transportRunning, beatSeconds: beatSec, steps: n, drivePos: drive });
          tickFxPlayhead({ step: Math.max(0, Math.floor(guestStep)), running: state.transportRunning, beatSeconds: beatSec, steps: n, drivePos: drive });
        }
      }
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
      state.canRedoAll = Boolean(pack.canRedoAll);
      state.drumUndo = Boolean(pack.drumUndo);
      state.drumRedo = Boolean(pack.drumRedo);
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
        const openMarks = [];
        for (const [owner, entry] of loopPlayers) {
          for (const note of entry?.notes || []) marks.push({ ...note, owner });
          for (const take of entry?.open || []) openMarks.push({ ...take, owner });
        }
        state.marks = marks;
        state.openMarks = openMarks;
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
      }
      // Marks and hasLastTake both feed the strip and the snap row.
      syncStrip();
    }
    updateKey();
    // Root / scale / octaves may all have shifted above — the label rail
    // rebuilds only when its inputs actually changed.
    syncScaleGrid();
    if (payload?.audioError) {
      showHostError(payload.audioError);
      return;
    }
    if (payload?.audioReady && !state.audioReady) unlock();
  });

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
  /* The pre-join ping fired before the role check could pass — the real
     measurement is the post-join burst: three pings inside ~400ms so the
     clock rebase lands long before a guest's first recorded tap could. */
  pingBurst();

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

  pad = new TouchPad(el.pad, {
    locked: true,
    onStart: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadDown(point);
        return;
      }
      if (!state.audioReady) return;
      fingerInstruments.set(point.id, state.instrument);
      if (state.cue.on) cueStart(point);
      else socket.sendTouch(touchPayload(point));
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
      if (state.cue.on) cueMove(point);
      else socket.sendTouch(touchPayload(point));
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
      if (state.cue.on) {
        cueEnd(point);
      } else if (state.audioReady) {
        socket.sendTouch(touchPayload(point));
      }
      fingerInstruments.delete(point.id);
    },
  });
  applyPadTuning(state.padMode);
  // A host:state pack that beat the constructor leaves audioReady armed —
  // replay the unlock so the pad unlatches and the splash clears.
  if (state.audioReady) unlock();

  /* ---------- Cue: private practice — local sound, nothing loud on the wire ---------- */

  let cueSynth = null;
  /** First Cue entry asks for headphones; the rest are one-tap toggles. */
  let cueConfirmed = false;
  let cueToastTimer = 0;
  /** pointerId → { instrument, key } — pitch pinned at touch-down like live. */
  const cueFingers = new Map();

  function cueToast(text) {
    if (!el.cueToast) return;
    el.cueToast.textContent = text;
    el.cueToast.hidden = false;
    clearTimeout(cueToastTimer);
    cueToastTimer = setTimeout(() => {
      el.cueToast.hidden = true;
    }, 1800);
  }

  let deleteToastTimer = 0;
  /** A delete toast goes stale the moment the guest edits again — hide it at
   * every edit entry so a leftover Undo can't undo the wrong change. */
  function hideDeleteToast() {
    if (el.toast?.dataset.kind !== 'delete') return;
    el.toast.hidden = true;
    el.toast.style.bottom = '';
    delete el.toast.dataset.kind;
    clearTimeout(deleteToastTimer);
  }

  /** The delete undo affordance — lifted above the notes sheet's stage-bar.
   * Undo travels as a control; the host replays it through the same history
   * the in-sheet undo button uses. */
  function showDeleteToast(count) {
    if (!el.toast) return;
    el.toast.textContent = count > 1 ? `Deleted ${count} notes` : 'Note deleted';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast__action';
    btn.textContent = 'Undo';
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      hideDeleteToast();
      socket.sendControl({ history: 'undo' });
    });
    el.toast.append(' ', btn);
    el.toast.dataset.kind = 'delete';
    const bar = el.notesSheet && !el.notesSheet.hidden ? el.notesSheet.querySelector('.stage-bar') : null;
    el.toast.style.bottom = bar
      ? `${Math.max(24, Math.round(window.innerHeight - bar.getBoundingClientRect().top + 8))}px`
      : '';
    el.toast.hidden = false;
    clearTimeout(deleteToastTimer);
    deleteToastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 4500);
  }

  function cueResolve(point) {
    const instrument = normalizeInstrument(fingerInstruments.get(point.id) ?? state.instrument);
    return {
      instrument,
      g: resolveGesture({
        x: point.x,
        y: point.y,
        mode: isMonoInstrument(instrument) ? 'single' : state.mode,
        root: state.root,
        scale: state.scale,
        instrument,
        octave: state.octaves[instrument] ?? defaultOctaves()[instrument],
        direction: point.direction,
      }),
    };
  }

  function cueStart(point) {
    if (!cueSynth) return;
    cueSynth.ensureRunning();
    const { instrument, g } = cueResolve(point);
    cueFingers.set(point.id, { instrument, key: g.soundingMidis.join(',') });
    cueSynth.attack({ id: `cue:${point.id}`, frequencies: g.frequencies, instrument, source: 'live', y: point.y });
  }

  function cueMove(point) {
    const held = cueFingers.get(point.id);
    if (!held) return;
    const { g } = cueResolve(point);
    const key = g.soundingMidis.join(',');
    if (key === held.key) return;
    held.key = key;
    // Mono instruments glide the live voice — drill keeps its envelope up
    // instead of re-attacking; poly lanes keep the release+attack swap.
    if (isMonoInstrument(held.instrument)) {
      cueSynth?.move({ id: `cue:${point.id}`, frequencies: g.frequencies, instrument: held.instrument, y: point.y });
      return;
    }
    cueSynth?.release(`cue:${point.id}`);
    cueSynth?.attack({ id: `cue:${point.id}`, frequencies: g.frequencies, instrument: held.instrument, source: 'live', y: point.y });
  }

  function cueEnd(point) {
    cueSynth?.release(`cue:${point.id}`);
    cueFingers.delete(point.id);
  }

  function enterCue() {
    if (state.cue.on) return;
    // Order matters: everything below still releases over the LIVE channel —
    // the room hears each note-off (and the recorder closes the take) before
    // cue.on flips the wire off.
    if (state.recording) setRecording(false);
    setPadMode('notes');
    pad.releaseHeld();
    fxFingers.clear();
    samplerUi.releaseAll();
    state.cue.on = true;
    cueSynth = cueSynth ?? createCueSynth();
    cueSynth.ensureRunning();
    // Enter with the room's bass/kalimba settings — cue changes are local-only.
    cuePresetIdx.bass = null;
    cuePresetIdx.kalimba = null;
    cueSynth.setPreset('bass', state.effects.bass?.preset ?? 0);
    cueSynth.setCutoff('bass', state.effects.bass?.cutoff ?? 0.5);
    cueSynth.setPreset('kalimba', state.effects.kalimba?.preset ?? 0);
    syncCueChrome();
    syncPresetChips('bass');
    syncPresetChips('kalimba');
  }

  function exitCue() {
    if (!state.cue.on) return;
    // cue.on is still true here → these finger-ups land in cueSynth, not on
    // the wire — then everything local silences and the flag flips.
    pad.releaseHeld();
    cueSynth?.silence();
    state.cue.on = false;
    // Back to the room's state — cue-local preset/cut die with the session.
    cuePresetIdx.bass = null;
    cuePresetIdx.kalimba = null;
    cueSynth?.setPreset('bass', state.effects.bass?.preset ?? 0);
    cueSynth?.setCutoff('bass', state.effects.bass?.cutoff ?? 0.5);
    cueSynth?.setPreset('kalimba', state.effects.kalimba?.preset ?? 0);
    syncCueChrome();
    syncPresetChips('bass');
    syncPresetChips('kalimba');
  }

  function requestCueEnter() {
    if (state.cue.on) return;
    if (!cueConfirmed) {
      el.cueConfirm.hidden = false;
      return;
    }
    enterCue();
  }

  function syncCueChrome() {
    const on = state.cue.on;
    el.pad.classList.toggle('is-cue', on);
    renderer.setCueMode(on);
    if (el.cueBar) el.cueBar.hidden = !on;
    const liveBtn = el.cueSeg?.querySelector('[data-cue="live"]');
    const cueBtn = el.cueSeg?.querySelector('[data-cue="cue"]');
    liveBtn?.classList.toggle('is-on', !on);
    cueBtn?.classList.toggle('is-on', on);
    liveBtn?.setAttribute('aria-pressed', on ? 'false' : 'true');
    cueBtn?.setAttribute('aria-pressed', on ? 'true' : 'false');
    // Rec / SMP / FX / masterFX keep taking hits — the tap answers with a
    // toast instead of silently doing nothing.
    el.loop?.classList.toggle('is-blocked', on);
    el.master?.classList.toggle('is-blocked', on);
    padSamplerChip?.classList.toggle('is-blocked', on);
    padFxChip?.classList.toggle('is-blocked', on);
  }

  function onChipClick(event) {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    if (chip.dataset.padmode) {
      if (state.cue.on && chip.dataset.padmode !== 'notes') {
        cueToast('Sampler and FX stay in Live');
        return;
      }
      setPadMode(chip.dataset.padmode);
      return;
    }
    if (chip.dataset.mode && !(isMonoInstrument(state.instrument) && chip.dataset.mode === 'chords')) state.mode = chip.dataset.mode;
    if (chip.dataset.instrument) pickGuestInstrument(chip.dataset.instrument);
    syncChrome();
  }

  /* The whole card is a pick target — taps in the padding between the chip
     and More used to land on nothing. The inline controls and their sliders
     keep their own gestures though. */
  el.instruments.addEventListener('click', (event) => {
    const card = event.target.closest('.inst-card');
    if (!card || event.target.closest('.chip, [data-mix], [data-fx-open], [data-more], .btn, .inst-ctl, .fx-slider, input')) return;
    pickGuestInstrument(card.dataset.card);
  });

  /** Same instrument switch as the main chips, plus the open roll follows. */
  function pickGuestInstrument(instrument) {
    // A switch never interrupts an open take: recording keeps rolling, held
    // fingers stay on the instrument they started on (fingerInstruments pins
    // it), and the mode/pad selection stays where the user left it.
    state.instrument = normalizeInstrument(instrument);
    // The roll follows the picked instrument — a pinned sampler view and a
    // group selection both belong to the old view.
    state.rollView = null;
    setGuestSelectMode(false);
    clearPop?.close();
    // The More sheet follows the playing instrument until a card reopens it.
    state.fxFor = state.instrument;
    socket.sendControl({ instrument: state.instrument });
    if (!el.fxSheet.hidden) renderGuestSliders();
    renderInstCtl();
    syncChrome();
    paintRollInstrument();
  }

  /** The roll shows every instrument plus one sampler lane view. */
  const ROLL_VIEWS = [...INSTRUMENT_IDS, SAMPLER_INSTRUMENT];

  function rollInstrument() {
    return state.rollView === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : state.instrument;
  }

  function paintRollInstrument() {
    const view = rollInstrument();
    // A view change always drops the select-and-move mode — a selection is
    // only meaningful on the rows it was made on.
    setGuestSelectMode(false);
    if (view === SAMPLER_INSTRUMENT) {
      el.instName.style.setProperty('--chip', INSTRUMENT_COLORS.sampler || '#e2b43a');
      paintIconButton(el.instName, 'sampler', 'Samples');
    } else {
      const spec = INSTRUMENTS.find((item) => item.id === state.instrument);
      el.instName.style.setProperty('--chip', INSTRUMENT_COLORS[state.instrument] || '#e2b43a');
      paintIconButton(el.instName, state.instrument, spec?.label || state.instrument);
    }
    if (!el.notesSheet.hidden) {
      paintGuestNotes();
      revealRoll();
    }
  }

  function cycleGuestInstrument(direction) {
    const index = ROLL_VIEWS.indexOf(rollInstrument());
    const next = ROLL_VIEWS[(index + direction + ROLL_VIEWS.length) % ROLL_VIEWS.length];
    if (next === SAMPLER_INSTRUMENT) {
      // View-only: the pad instrument stays put, the roll shows lanes.
      state.rollView = SAMPLER_INSTRUMENT;
      paintRollInstrument();
      return;
    }
    state.rollView = null;
    pickGuestInstrument(next);
  }

  el.screen.addEventListener('click', onChipClick);

  /** Card MORE opens the shared FX sheet pointed at that card's instrument. */
  function openFxSheet(instrument) {
    if (instrument) state.fxFor = normalizeInstrument(instrument);
    renderGuestSliders();
    el.fxSheet.hidden = false;
  }

  /* Section headers toggle; carousel arrows and card MORE live outside the
     heads so they never fight the collapse toggle. */
  el.screen.addEventListener('click', (event) => {
    const head = event.target.closest('.tool-sec__head');
    // Controls inside a head (Edit notes) act for themselves, never toggle.
    if (head && el.screen.contains(head) && !event.target.closest('button, [role="button"], input, select, a')) {
      const section = head.closest('.tool-sec');
      const open = section.classList.toggle('is-open');
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    const cycle = event.target.closest('[data-inst-cycle]');
    if (cycle) {
      const index = INSTRUMENT_IDS.indexOf(state.instrument);
      const step = Number(cycle.dataset.instCycle) || 1;
      const next = INSTRUMENT_IDS[(index + step + INSTRUMENT_IDS.length) % INSTRUMENT_IDS.length];
      pickGuestInstrument(next);
      return;
    }
    const more = event.target.closest('[data-more]');
    if (more) openFxSheet(more.dataset.more);
  });
  el.screen.addEventListener('keydown', (event) => {
    const head = event.target.closest('.tool-sec__head');
    if (!head || event.target !== head || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    head.click();
  });

  function setRecording(next) {
    state.recording = next;
    el.loop.classList.toggle('is-on', next);
    el.loop.setAttribute('aria-pressed', next ? 'true' : 'false');
    // Red-pink heart glow on the pad while a take is open.
    el.pad?.classList.toggle('is-recording', next);
    socket.sendControl({ loop: next ? 'record' : 'stop' });
  }

  function setGuestSelectMode(on) {
    guestSelectMode = Boolean(on);
    const button = document.getElementById('controller-select-move');
    button?.classList.toggle('is-on', guestSelectMode);
    button?.setAttribute('aria-pressed', guestSelectMode ? 'true' : 'false');
    setRollSelectMode(el.noteTape, guestSelectMode);
    setControlEnabled(el.noteDuplicate, false);
    syncGuestOctaveButtons();
  }
  document.getElementById('controller-select-move')?.addEventListener('click', () => {
    setGuestSelectMode(!guestSelectMode);
  });

  el.transport.addEventListener('click', () => {
    if (!state.audioReady) return;
    state.transportRunning = !state.transportRunning;
    paintGuestTransport();
    socket.sendControl({ transport: 'toggle' });
  });

  el.loop.addEventListener('click', () => {
    if (!state.audioReady) {
      cueToast('Waiting for host audio…');
      return;
    }
    if (state.cue.on) {
      cueToast('Switch to Live to record');
      return;
    }
    setRecording(!state.recording);
  });

  // The segment lives in the header bar in portrait and rides the pad-mode
  // row in landscape — same handler either way; the 🎧 half toggles.
  el.cueSeg?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-cue]');
    if (!btn) return;
    if (btn.dataset.cue === 'live' || state.cue.on) {
      exitCue();
      return;
    }
    requestCueEnter();
  });
  el.cueStart?.addEventListener('click', () => {
    cueConfirmed = true;
    el.cueConfirm.hidden = true;
    enterCue();
  });
  el.cueCancel?.addEventListener('click', () => {
    el.cueConfirm.hidden = true;
  });
  el.cueExit?.addEventListener('click', exitCue);

  function paintGuestClear() {
    el.loopClear.replaceChildren(chipIcon('erase'));
    el.loopClear.setAttribute('aria-label', 'Clear notes…');
    el.loopClear.title = 'Clear notes…';
    el.loopClear.setAttribute('aria-haspopup', 'menu');
    el.loopClear.setAttribute('aria-expanded', 'false');
  }

  /** Trash is dead while nothing is recorded anywhere — there is no scope
   * the popover could offer that would change anything. */
  function syncClearEnabled() {
    setControlEnabled(el.loopClear, state.audioReady && state.marks.length > 0);
  }

  /** Popover row 2 — every instrument in your loop, one undo entry on host. */
  function fireGuestClear(scope) {
    if (!state.audioReady) return;
    state.marks = scope === 'mine' ? state.marks.filter((mark) => mark.owner !== state.peerId) : [];
    syncPadMarks();
    syncClearEnabled();
    if (!el.notesSheet.hidden) paintGuestNotes();
    socket.sendControl(scope === 'mine' ? { loop: 'clear', scope: 'mine' } : { loop: 'clear' });
  }

  /** Popover row 1 — one instrument of your loop, filtered optimistically so
   * a reopened menu never counts notes the host has not confirmed yet. */
  function fireGuestInstClear(instrument) {
    if (!state.audioReady) return;
    const inst = storedInstrument(instrument);
    state.marks = state.marks.filter(
      (mark) => !(mark.owner === state.peerId && storedInstrument(mark.instrument) === inst),
    );
    syncPadMarks();
    syncClearEnabled();
    if (!el.notesSheet.hidden) paintGuestNotes();
    socket.sendControl({ loop: 'clear', scope: 'inst', instrument: inst });
  }

  function clearTargetLabel(instrument) {
    if (instrument === SAMPLER_INSTRUMENT) return 'Sampler';
    return INSTRUMENTS.find((item) => item.id === instrument)?.label ?? instrument;
  }

  /** Tap opens the scoped-clear menu anchored under the button; the rows
   * decide scope — a stray tap can't wipe the whole jam. */
  let clearPop = null;
  function openGuestClearPopover() {
    const target = state.padMode === 'sampler' ? SAMPLER_INSTRUMENT : normalizeInstrument(state.instrument);
    const counts = new Map();
    for (const mark of state.marks) {
      if (mark.owner !== state.peerId) continue;
      const inst = storedInstrument(mark.instrument);
      counts.set(inst, (counts.get(inst) ?? 0) + 1);
    }
    const rows = [];
    const ownTarget = counts.get(target) ?? 0;
    rows.push(
      ownTarget
        ? {
            id: 'inst',
            swatch: INSTRUMENT_COLORS[target] || '#e2b43a',
            label: `Clear my ${clearTargetLabel(target)}`,
            badge: ownTarget,
            action: () => fireGuestInstClear(target),
          }
        : { id: 'inst', disabled: true, label: `No ${clearTargetLabel(target)} notes` },
    );
    const distinct = [...counts.keys()];
    if (distinct.length > 1 || (distinct.length === 1 && distinct[0] !== target)) {
      rows.push({
        id: 'loop',
        label: 'Clear my loop',
        summary: distinct.map(clearTargetLabel).join(' · '),
        action: () => fireGuestClear('mine'),
      });
    }
    const othersPresent =
      state.marks.some((mark) => mark.owner !== state.peerId) ||
      [...loopPlayers.keys()].some((id) => id !== state.peerId && (loopPlayers.get(id)?.notes?.length ?? 0) > 0);
    if (othersPresent) {
      rows.push({ id: 'all', danger: true, label: 'Hold: Clear all', hold: () => fireGuestClear('all') });
    }
    clearPop = openClearPopover(el.loopClear, { mount: el.screen, rows });
  }
  el.loopClear.addEventListener('click', () => {
    if (!state.audioReady || el.loopClear.getAttribute('aria-disabled') === 'true') return;
    if (clearPop?.isOpen) clearPop.close();
    else openGuestClearPopover();
  });

  /* The docked 1D rhythm strip replaces the old ‹ Last ▾ › capsule: own
     recorded marks render as draggable clusters above the pad; the buttons
     that used to float over the pad now live in the Edit notes sheet. The
     host stays authoritative — gestures send controls and optimistic-mark
     the strip; the loopNotes echo repaints. Declared up top (let, not
     const): a wire pulse can fire applyPulseStep before this line runs,
     and a TDZ read would kill the socket handler. */
  strip = createRhythmStrip(el.pad.parentElement, {
    hardLite: () => Boolean(state.lite),
    onShift: (ids, delta, tag) => guestClusterShift(ids, delta, tag),
    onResize: (ids, duration, tag) => guestClusterResize(ids, duration, tag),
    onRemove: (ids) => guestClusterRemove(ids),
  });

  /** Roll/Grit/Dub rail — mirrors the host's FX mode, and a tap re-requests
   * it back over the control channel (host rebroadcasts for everyone). */
  fxModes = document.createElement('div');
  fxModes.className = 'fx-modes';
  fxModes.hidden = true;
  for (const mode of FX_MODES) {
    const chip = pressable('fx-mode');
    chip.type = 'button';
    chip.dataset.fxmode = mode;
    chip.textContent = { roll: 'Roll', grit: 'Grit', dub: 'Dub' }[mode];
    fxModes.appendChild(chip);
  }
  fxModes.addEventListener('click', (event) => {
    const chip = event.target.closest('.fx-mode');
    if (chip) setFxMode(chip.dataset.fxmode);
  });
  el.pad.before(fxModes);
  fxPlayhead = document.createElement('div');
  fxPlayhead.className = 'fx-playhead';
  fxPlayhead.hidden = true;
  fxCarrier = document.createElement('i');
  fxCarrier.className = 'fx-playhead__carrier';
  fxPlayhead.appendChild(fxCarrier);
  el.pad.before(fxPlayhead);

  function syncFxModeChips() {
    if (!fxModes) return; // pack-driven setFxMode before the rail exists — the end-of-init syncChrome repaints it
    fxModes.querySelectorAll('.fx-mode').forEach((chip) => {
      chip.classList.toggle('is-picked', chip.dataset.fxmode === state.masterFx.mode);
    });
  }

  function setFxMode(mode, { local = false } = {}) {
    const next = FX_MODES.includes(mode) ? mode : 'roll';
    if (next === state.masterFx.mode) return;
    fxFingers.clear();
    state.masterFx.mode = next;
    state.masterFx.cutoff = 0;
    state.masterFx.hipass = 0;
    state.masterFx.grit = 0;
    state.masterFx.wahSweep = 0;
    state.masterFx.dub = 0;
    state.masterFx.hold = false;
    renderer.setFxMode(next);
    applyPadTuning(state.padMode);
    syncFxModeChips();
    setLabel('—');
    if (!local) socket.sendControl({ masterFx: { mode: next } });
  }

  /** Same carrier math as the host's Lite playhead — retuned on
   * start/stop, tempo, steps, or >45ms drift only. */
  function tickFxPlayhead({ step, running, beatSeconds, steps, frac = 0, slackMs = 45, drivePos = null }) {
    if (!fxPlayhead || fxPlayhead.hidden) return null;
    const n = Math.max(1, steps || state.noteSteps);
    const loopS = Math.max(0.25, (n * beatSeconds) / 4);
    if (running) {
      const stepMs = (loopS / n) * 1000;
      const now = performance.now();
      /* Same as the strip: the CSS sweep runs on the compositor; the
         honest phase write is Animation.currentTime — never
         animation-delay (double-counts elapsed sweep time) or inline
         transforms (a running animation beats them). */
      const applyFxPhase = (posSteps, force = false) => {
        let anims = fxCarrier.getAnimations?.() ?? [];
        if (!anims.length) {
          void fxCarrier.offsetWidth;
          anims = fxCarrier.getAnimations?.() ?? [];
        }
        const loopMs = loopS * 1000;
        const pMs = ((((posSteps % n) + n) % n) / n) * loopMs;
        for (const anim of anims) {
          const have = ((anim.currentTime ?? 0) % loopMs + loopMs) % loopMs;
          let drift = Math.abs(have - pMs);
          if (drift > loopMs / 2) drift = loopMs - drift;
          if (force || drift > 10) anim.currentTime = pMs;
        }
      };
      if (drivePos != null) {
        const retune = !fxCarrierState.running || fxCarrierState.seconds !== loopS || fxCarrierState.steps !== n;
        fxCarrierState = { running: true, seconds: loopS, steps: n, anchorStep: drivePos, anchorAt: now };
        fxPlayhead.classList.add('is-running', 'is-driven');
        fxCarrier.style.transform = '';
        if (retune) fxPlayhead.style.setProperty('--loop-seconds', `${loopS}s`);
        applyFxPhase(drivePos, retune);
        return 0;
      }
      const at = step + frac;
      const implied = fxCarrierState.anchorStep + (now - fxCarrierState.anchorAt) / stepMs;
      const drift = Math.abs(implied - at) * stepMs;
      if (!fxCarrierState.running || fxCarrierState.seconds !== loopS || fxCarrierState.steps !== n || drift > slackMs) {
        fxCarrierState = { running: true, seconds: loopS, steps: n, anchorStep: at, anchorAt: now };
        fxPlayhead.classList.remove('is-driven');
        fxCarrier.style.transform = '';
        fxPlayhead.style.setProperty('--loop-seconds', `${loopS}s`);
        fxPlayhead.classList.add('is-running');
        applyFxPhase(at, true);
      }
      return implied - step;
    }
    if (fxCarrierState.running) {
      fxCarrierState = { ...fxCarrierState, running: false };
      fxPlayhead.classList.remove('is-running', 'is-driven');
      fxCarrier.style.transform = `translateX(${((step % n) / n - 1) * 100}%)`;
    }
    return null;
  }

  /** Echo flicker guard: a shareLoop pack built before our final send can
     land after pointerup with pre-drag positions — for ~250ms re-pin those
     voices to where the next echo will put them. `from` collects every
     stale position seen across the drag. */
  const echoGuard = new Map(); // voiceId -> {from:Set, to, until}
  function guardMark(note) {
    const g = echoGuard.get(note.voiceId);
    if (!g) return note;
    const now = performance.now();
    if (now > g.until || note.step === g.to) {
      echoGuard.delete(note.voiceId);
      return note;
    }
    if (g.from.has(note.step)) {
      const span = (note.endStep - note.step + state.noteSteps * 2) % state.noteSteps;
      return { ...note, step: g.to, endStep: (g.to + span) % state.noteSteps };
    }
    return note;
  }

  function guestClusterShift(ids, delta, tag) {
    const steps = Math.round(Number(delta) || 0);
    if (!steps || !state.audioReady) return;
    for (const mark of state.marks) {
      if (!ids.includes(mark.voiceId) || mark.owner !== state.peerId) continue;
      const g = echoGuard.get(mark.voiceId) ?? { from: new Set(), to: mark.step, until: 0 };
      g.from.add(mark.step);
      const span = (mark.endStep - mark.step + state.noteSteps * 2) % state.noteSteps;
      mark.step = (mark.step + steps + state.noteSteps) % state.noteSteps;
      mark.endStep = (mark.step + span) % state.noteSteps;
      g.to = mark.step;
      g.until = performance.now() + 250;
      echoGuard.set(mark.voiceId, g);
    }
    socket.sendControl({ clusterShift: { voices: ids, delta: steps, drag: tag } });
  }

  function guestClusterResize(ids, duration, tag) {
    if (!state.audioReady) return;
    for (const mark of state.marks) {
      if (!ids.includes(mark.voiceId) || mark.owner !== state.peerId) continue;
      mark.endStep = (mark.step + duration) % state.noteSteps;
    }
    socket.sendControl({ clusterResize: { voices: ids, duration, drag: tag } });
  }

  function guestClusterRemove(ids) {
    if (!state.audioReady) return;
    state.marks = state.marks.filter(
      (mark) => !(mark.owner === state.peerId && ids.includes(mark.voiceId)),
    );
    socket.sendControl({ clusterRemove: ids });
  }

  /** The strip paints this guest's own marks for the current view. */
  function syncStrip() {
    if (!strip) return; // packs can arrive before the view builds the strip
    const mode = state.padMode;
    const instrument = mode === 'sampler' ? SAMPLER_INSTRUMENT : normalizeInstrument(state.instrument);
    const notes =
      mode === 'fx'
        ? []
        : state.marks
            .filter((mark) => mark.owner === state.peerId && storedInstrument(mark.instrument) === instrument)
            .map(guardMark);
    // Own open takes grow in the overlay — the clock may not exist yet
    // (pre-first-pulse): posNow null → the strip paints safe static nubs.
    const live =
      mode === 'fx'
        ? []
        : (state.openMarks ?? []).filter(
            (take) => take.owner === state.peerId && storedInstrument(take.instrument) === instrument,
          );
    strip.setData({
      notes,
      steps: Math.max(1, state.noteSteps || 16),
      mode,
      instrument,
      live,
      liveClock: {
        posNow: state.transportRunning && guestClock != null ? guestClockPos() : null,
        stepMs: guestStepMs(),
        running: Boolean(state.transportRunning),
      },
    });
    syncSnapRow();
  }

  /** The Snap row's state: the button idles at 1/16 (every step is already
   *  on that grid) and arms once a coarser grid has layer notes to move. */
  function guestSnapLayer(instrument) {
    return state.marks.some(
      (mark) => mark.owner === state.peerId && storedInstrument(mark.instrument) === instrument,
    );
  }

  function syncSnapRow() {
    const instrument = normalizeInstrument(state.instrument);
    const armed = state.audioReady && state.snapSteps > 1 && guestSnapLayer(instrument);
    setControlEnabled(el.snapApply, armed);
    el.snapApply.textContent = `Snap 1/${16 / state.snapSteps}`;
    el.snapApply.setAttribute(
      'aria-label',
      `Snap the ${clearTargetLabel(instrument)} layer to 1/${16 / state.snapSteps}`,
    );
    syncSnapChips();
  }

  /** The stage-bar chips and the tempo sheet's "My Snap" chips are one
   *  pick — every [data-snap] in the screen mirrors state.snapSteps. */
  function syncSnapChips() {
    el.screen.querySelectorAll('[data-snap]').forEach((chip) => {
      chip.classList.toggle('is-on', Number(chip.dataset.snap) === state.snapSteps);
    });
  }

  function setSnapSteps(steps) {
    const n = Math.round(Number(steps));
    state.snapSteps = n === 2 || n === 4 ? n : 1;
    // Private preference — the host sets it on this peer's recorder only.
    socket.sendControl({ snapSteps: state.snapSteps });
    syncSnapRow();
  }

  el.snapApply.addEventListener('click', () => {
    const instrument = normalizeInstrument(state.instrument);
    if (!state.audioReady || state.snapSteps < 2 || !guestSnapLayer(instrument)) return;
    socket.sendControl({ snap: { scope: 'layer', instrument, steps: state.snapSteps } });
  });

  // Snap chips live in two places — the Edit-notes stage bar and the tempo
  // sheet — one delegated handler keeps both in sync.
  el.screen.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-snap]');
    if (chip && el.screen.contains(chip)) setSnapSteps(chip.dataset.snap);
  });

  el.loopUndo.addEventListener('click', () => socket.sendControl({ history: 'undo-all' }));
  el.loopRedo.addEventListener('click', () => socket.sendControl({ history: 'redo-all' }));

  el.notes.addEventListener('click', () => {
    if (!state.audioReady) return;
    socket.sendControl({ erase: 'show' });
    el.notesSheet.hidden = false;
    // The sheet opens on the pad under your fingers — sampler lands on lanes.
    state.rollView = state.padMode === 'sampler' ? SAMPLER_INSTRUMENT : null;
    setGuestSelectMode(false);
    paintRollInstrument();
    paintGuestNotes();
    revealRoll();
    syncPadPaused();
  });
  el.noteDuplicate?.addEventListener('click', () => {
    hideDeleteToast();
    socket.sendControl({ duplicateNotes: [...rollSelection(el.noteTape)] });
  });
  el.noteOctaveDown?.addEventListener('click', () => {
    hideDeleteToast();
    shiftGuestOctave(-1);
  });
  el.noteOctaveUp?.addEventListener('click', () => {
    hideDeleteToast();
    shiftGuestOctave(1);
  });
  el.notesClose.addEventListener('click', () => {
    hideDeleteToast();
    el.notesSheet.hidden = true;
    syncPadPaused();
  });
  el.noteUndo.addEventListener('click', () => {
    hideDeleteToast();
    socket.sendControl({ history: 'undo' });
  });
  el.noteUndoAll.addEventListener('click', () => {
    hideDeleteToast();
    socket.sendControl({ history: 'undo-all' });
  });
  el.noteRedo.addEventListener('click', () => {
    hideDeleteToast();
    socket.sendControl({ history: 'redo' });
  });
  // Shared drum history lives on the drums sheet stage — Cue keeps the
  // guest's hands off Live's timeline.
  el.drumSheetUndo?.addEventListener('click', () => {
    if (state.cue?.on) {
      cueToast('Drum history stays in Live');
      return;
    }
    socket.sendControl({ history: 'drum-undo' });
  });
  el.drumSheetRedo?.addEventListener('click', () => {
    if (state.cue?.on) {
      cueToast('Drum history stays in Live');
      return;
    }
    socket.sendControl({ history: 'drum-redo' });
  });
  for (const b of [el.drumClear, el.drumSheetClear]) {
    b?.addEventListener('click', () => {
      if (state.cue?.on) {
        cueToast('Drums stay in Live');
        return;
      }
      socket.sendControl({ drumClear: true });
    });
  }
  // Ctrl+Z / Ctrl+Shift+Z (or Ctrl+Y) — mirrored from the host on e.code so
  // every layout lands. Drums sheet open → drum history (Cue refuses, like
  // the sheet's own buttons); everywhere else the top-bar shared undo.
  const GUEST_TEXT_INPUTS = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.repeat) return;
    const code = event.code;
    if (code !== 'KeyZ' && code !== 'KeyY') return;
    const target = event.target;
    const tag = target?.tagName;
    if (
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target?.isContentEditable ||
      (tag === 'INPUT' && GUEST_TEXT_INPUTS.has(target.type ?? 'text'))
    ) {
      return;
    }
    const isUndo = code === 'KeyZ' && !event.shiftKey;
    const isRedo = (code === 'KeyZ' && event.shiftKey) || (code === 'KeyY' && !event.shiftKey);
    if (!isUndo && !isRedo) return;
    event.preventDefault();
    if (!el.drumsSheet.hidden) {
      if (state.cue?.on) {
        cueToast('Drum history stays in Live');
        return;
      }
      socket.sendControl({ history: isUndo ? 'drum-undo' : 'drum-redo' });
      return;
    }
    socket.sendControl({ history: isUndo ? 'undo-all' : 'redo-all' });
  });

  /* Note-roll keyboard editing — scoped to the open notes sheet. Delete and
     the arrows act on the current selection; Escape peels the selection off
     first, then closes the sheet. Modifier chords stay with undo/redo above. */
  document.addEventListener('keydown', (event) => {
    if (el.notesSheet.hidden) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    const target = event.target;
    const tag = target?.tagName;
    if (
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target?.isContentEditable ||
      (tag === 'INPUT' && GUEST_TEXT_INPUTS.has(target.type ?? 'text'))
    ) {
      return;
    }
    const code = event.code;
    const selected = [...(el.noteTape.__selected || [])];
    if (code === 'Escape') {
      event.preventDefault();
      if (selected.length) selectRollNotes(el.noteTape, []);
      else {
        hideDeleteToast();
        el.notesSheet.hidden = true;
        syncPadPaused();
      }
      return;
    }
    if (!selected.length) return;
    const stripFor = (voiceId) =>
      el.noteTape.querySelector(`.roll__note[data-voice="${CSS.escape(voiceId)}"]`);
    if (code === 'Delete' || code === 'Backspace') {
      event.preventDefault();
      hideDeleteToast();
      // One batched control → one undo entry on the host's history.
      socket.sendControl({ eraseNotes: selected });
      selectRollNotes(el.noteTape, []);
      showDeleteToast(selected.length);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code)) return;
    event.preventDefault();
    hideDeleteToast();
    const lanes = el.noteTape.__lanes;
    const midis = el.noteTape.__midis || [];
    const steps = el.noteTape.__steps || state.noteSteps || 32;
    const inScale = el.noteTape.__inScale;
    const changes = [];
    if (code === 'ArrowUp' || code === 'ArrowDown') {
      if (event.shiftKey) {
        shiftGuestOctave(code === 'ArrowUp' ? 1 : -1);
        return;
      }
      // Rows run high→low, so Up steps the index down. Pitch view walks to
      // the next in-scale row; the lanes view just steps a lane.
      const dir = code === 'ArrowUp' ? -1 : 1;
      for (const voiceId of selected) {
        const strip = stripFor(voiceId);
        const index = strip ? midis.indexOf(Number(strip.dataset.midi)) : -1;
        if (index < 0) return;
        if (lanes) {
          const next = midis[index + dir];
          if (next == null) return;
          changes.push({ voiceId, step: Number(strip.dataset.step), midi: next, lane: lanes[next]?.id });
        } else {
          let next = index + dir;
          while (next >= 0 && next < midis.length && inScale && !inScale(midis[next])) next += dir;
          if (next < 0 || next >= midis.length) return;
          changes.push({ voiceId, step: Number(strip.dataset.step), midi: midis[next] });
        }
      }
    } else {
      const delta = (code === 'ArrowRight' ? 1 : -1) * (state.snapSteps || 1);
      for (const voiceId of selected) {
        const strip = stripFor(voiceId);
        if (!strip) return;
        const step = Number(strip.dataset.step) + delta;
        const duration = Number(strip.dataset.duration) || 1;
        if (step + duration <= 0 || step >= steps) return;
        const midi = Number(strip.dataset.midi);
        changes.push({ voiceId, step, midi, lane: lanes?.[midi]?.id });
      }
    }
    if (changes.length) sendRollMove(changes);
  });
  // S/M steer the room's drum mix — all audio renders on the host, so the
  // flag travels as a control; the local paint is optimistic.
  for (const flag of document.querySelectorAll('#sec-guest-drums [data-mix]')) {
    flag.addEventListener('click', () => {
      if (state.cue?.on) {
        cueToast('The drum mix stays in Live');
        return;
      }
      const on = flag.getAttribute('aria-pressed') !== 'true';
      flag.setAttribute('aria-pressed', on ? 'true' : 'false');
      flag.classList.toggle('is-on', on);
      if (on) {
        const other = flag.parentElement.querySelector(`[data-mix='${flag.dataset.mix === 'mute' ? 'solo' : 'mute'}']`);
        other?.setAttribute('aria-pressed', 'false');
        other?.classList.remove('is-on');
      }
      socket.sendControl({ drumMixFlag: { mix: flag.dataset.mix, on } });
    });
  }
  el.instPrev.addEventListener('click', () => {
    hideDeleteToast();
    cycleGuestInstrument(-1);
  });
  el.instNext.addEventListener('click', () => {
    hideDeleteToast();
    cycleGuestInstrument(1);
  });
  el.instPrev.replaceChildren(chipIcon('prev'));
  el.instNext.replaceChildren(chipIcon('next'));
  const padNotesChip = el.padMode?.querySelector('[data-padmode="notes"]');
  padFxChip = el.padMode?.querySelector('[data-padmode="fx"]');
  padSamplerChip = el.padMode?.querySelector('[data-padmode="sampler"]');
  if (padNotesChip) paintIconButton(padNotesChip, 'notes', 'Keys');
  if (padFxChip) paintIconButton(padFxChip, 'scissors', 'FX');
  if (padSamplerChip) paintIconButton(padSamplerChip, 'sampler', 'SMP');
  if (el.sampleEdit) paintIconButton(el.sampleEdit, 'edit', 'Tune');
  paintRollInstrument();
  el.noteClear.addEventListener('click', () => {
    if (!state.audioReady) return;
    hideDeleteToast();
    socket.sendControl({ loop: 'clear', fromEditor: true, instrument: rollInstrument() });
  });
  // Row-height zoom — the wheel/pinch path to the same rowPx state.
  el.rollZoomOut?.addEventListener('click', () => applyGuestNoteRowPx(noteRowPx / 1.25));
  el.rollZoomIn?.addEventListener('click', () => applyGuestNoteRowPx(noteRowPx * 1.25));
  // Time zoom — the Ctrl+wheel path to the same noteZoom state.
  el.rollZoomXOut?.addEventListener('click', () => applyGuestNoteStepPx(guestNoteStepPx() / 1.25));
  el.rollZoomXIn?.addEventListener('click', () => applyGuestNoteStepPx(guestNoteStepPx() * 1.25));
  el.fxSheetClose.addEventListener('click', () => {
    el.fxSheet.hidden = true;
  });

  const preventGesture = (event) => event.preventDefault();
  document.addEventListener('gesturestart', preventGesture);

  updateKey();
  syncChrome();
  for (const card of [...el.instCards.querySelectorAll('.inst-card')]) {
    if (!INSTRUMENTS.some((item) => item.id === card.dataset.card)) card.remove();
  }
  for (const instrument of INSTRUMENTS) {
    if (el.instCards.querySelector(`[data-card="${instrument.id}"]`)) continue;
    const card = document.createElement('div');
    card.className = 'inst-card';
    card.dataset.card = instrument.id;
    const pick = pressable('chip has-swatch inst-card__pick');
    pick.dataset.instrument = instrument.id;
    paintIconButton(pick, instrument.id, instrument.label);
    const more = pressable('btn btn--ghost inst-card__more');
    more.dataset.more = instrument.id;
    paintIconButton(more, 'detail', 'More');
    card.append(pick, more);
    el.instCards.append(card);
  }
  el.playBar?.querySelectorAll('[data-mode]').forEach((chip) => {
    paintIconButton(chip, chip.dataset.mode === 'chords' ? 'chords' : 'notes', chip.dataset.mode === 'chords' ? 'Chords' : 'Notes');
  });
  paintIconButton(el.loop, 'loop', 'Rec');
  el.loopUndo.replaceChildren(chipIcon('undo'));
  el.loopRedo.replaceChildren(chipIcon('redo'));
  paintGuestTransport();
  paintGuestClear();
  paintGuestDrumLength();
  syncGuestDrumPitch();
  paintIconButton(el.notes, 'notes', 'Edit notes');
  paintIconButton(el.drumsOpen, 'edit', 'Edit drums');
  paintIconButton(el.noteUndo, 'undo', 'Undo');
  paintIconButton(el.noteUndoAll, 'undo', 'Undo all');
  paintIconButton(el.noteRedo, 'redo', 'Redo');
  paintIconButton(el.noteClear, 'erase', 'clear inst');
  paintIconButton(el.notesClose, 'done', 'Done');
  paintIconButton(el.fxSheetClose, 'done', 'Done');
  el.screen.querySelectorAll('[data-inst-cycle]').forEach((arrow) => {
    arrow.replaceChildren(chipIcon(Number(arrow.dataset.instCycle) < 0 ? 'prev' : 'next'));
  });
  el.screen.querySelectorAll('.inst-card__more').forEach((button) => {
    paintIconButton(button, 'detail', 'More');
  });
  el.screen.classList.toggle('is-lite', state.lite);
  paintSecValues();
  paintGuestBars();
  renderGuestDrumPresets();
  paintGuestDrumEditRows();
  paintGuestDrumKit();
  paintGuestBpm();
  markScrollEdges(document.querySelector('.controller-foot'), 'y');
  markPageEdges();

  /* Landscape phone: the controller bar (session pill, key pill) is hidden
     by CSS, so Play and Back move into the play-bar — Play lands between
     the mode chips and Rec. Rotating back restores the buttons. */
  const landscapeMq = matchMedia('(orientation: landscape) and (max-height: 560px) and (pointer: coarse)');
  const backButton = el.screen.querySelector('.controller-bar [data-action="back"]');
  backButton?.replaceChildren(chipIcon('xmark'));
  const helpButton = el.screen.querySelector('.controller-bar [data-action="help"]');
  const padModeChips = el.padMode?.querySelector('.pad-mode__chips');
  const chromeHomes = [el.transport, backButton, helpButton, el.cueSeg, el.ctrlBar]
    .filter(Boolean)
    .map((node) => ({ node, parent: node.parentNode, next: node.nextSibling }));

  function placeLandscapeChrome() {
    if (!el.playBar || !el.transport) return;
    if (landscapeMq.matches) {
      el.playBar.insertBefore(el.transport, el.loop ?? null);
      if (backButton) el.playBar.insertBefore(backButton, el.playBar.firstChild);
      // '?' rides along — the controller bar is gone, help must stay reachable.
      if (helpButton) el.playBar.insertBefore(helpButton, backButton?.nextSibling ?? el.playBar.firstChild);
      // The play-bar overflows on short screens — the cue toggle parks with
      // the pad-mode chips instead, shrinking to a bare 🎧 button there.
      if (el.cueSeg && padModeChips) padModeChips.appendChild(el.cueSeg);
      // The ctrl-bar rides into the rail so bars/BPM/key stay visible with
      // the hidden controller-bar.
      if (el.ctrlBar && el.foot) el.foot.insertBefore(el.ctrlBar, el.foot.firstChild);
    } else {
      for (const { node, parent, next } of chromeHomes) parent.insertBefore(node, next);
    }
    // The CSS flips .inst-ctl ↔ More on the same media query — re-render so
    // a half-finished slider drag can't leave stale rows behind the flip.
    renderInstCtl();
  }

  placeLandscapeChrome();
  landscapeMq.addEventListener('change', placeLandscapeChrome);

  /**
   * Lifecycle barrier: a hidden/blurred/frozen page may never deliver the
   * finger-up — releaseHeld emits every held pointer's onEnd NOW, while the
   * socket is still alive: reliable 'up' touches (the recorder closes the
   * take), sampler-pad releases, FX-hold off via driveFxPad, and local cue
   * voices silenced. Nothing here flips state — a page that comes back
   * finds the jam exactly where the player left it.
   */
  function releaseEverything() {
    pad.releaseHeld();
    fxFingers.clear();
    samplerUi.releaseAll();
    // Lane-key auditions close over the wire too — a page that hides mid-hold
    // never gets its key-up.
    for (const [pointerId, lane] of [...laneAuditions.entries()]) {
      laneAuditions.delete(pointerId);
      socket.sendControl({ sampleAudition: { id: lane, down: false, pointerId } });
    }
    cueSynth?.silence();
  }
  const onLifecycleGone = () => {
    releaseEverything();
    /* The closing 'up's above still carried the live clientStep — only
       now disarm the stamp clock: pulses stop being trusted until a fresh
       running pulse lands after the page comes back. Queued corrections
       belong to the dead epoch — drop them too. */
    runPulseAt = 0;
    clockReady = false;
    pendingCorrection = 0;
  };
  const onLifecycleHidden = () => {
    if (document.visibilityState === 'hidden') onLifecycleGone();
  };
  document.addEventListener('visibilitychange', onLifecycleHidden);
  window.addEventListener('pagehide', onLifecycleGone);
  window.addEventListener('blur', onLifecycleGone);

  const view = {
    get code() {
      return joined.code;
    },
    get socket() {
      return socket;
    },
    get masterFx() {
      return { ...state.masterFx };
    },
    get bpm() {
      return state.bpm;
    },
    /** Test hook: the local tempo preview while a gesture is in flight —
     * null once the committed echo lands. */
    get tempoPreview() {
      return guestPreviewBpm;
    },
    /** Test hook: note counts per player the guest currently mirrors —
     * a host-side hydrate should reshape this map. */
    get playerNotes() {
      return Object.fromEntries([...loopPlayers].map(([id, entry]) => [id, entry?.notes?.length ?? 0]));
    },
    get harmony() {
      return { root: state.root, scale: state.scale };
    },
    /** Test hook: the loop length the strip currently paints against. */
    get noteSteps() {
      return Math.max(1, state.noteSteps);
    },
    /** Test hook: the wire-clock plumbing — where the guest's playhead
     * estimate sits relative to the last pulse it accepted. */
    get dbg() {
      return {
        guestStep,
        lastWireStep,
        oneWayMs,
        guestTickBpm,
        stepMs: guestStepMs(),
        nominalStepMs,
        trim,
        clockReady,
        clientStep: clientClockPos(),
        running: state.transportRunning,
        clock: guestClock ? guestClockPos() : null,
      };
    },
    /** Test hook: Cue state + the local synth's diagnostics. */
    get cue() {
      return {
        on: state.cue.on,
        ctxState: cueSynth?.state ?? 'none',
        attacks: cueSynth?.attackCount ?? 0,
        voices: cueSynth?.activeVoices ?? 0,
      };
    },
    destroy() {
      landscapeMq.removeEventListener('change', placeLandscapeChrome);
      document.removeEventListener('visibilitychange', onLifecycleHidden);
      window.removeEventListener('pagehide', onLifecycleGone);
      window.removeEventListener('blur', onLifecycleGone);
      document.removeEventListener('keydown', onTempoEscape);
      clearPop?.close();
      pad.destroy();
      drumGrid.destroy();
      samplerUi.destroy();
      renderer.destroy();
      clearTimeout(guestNotesTimer);
      clearTimeout(guestStepTimer);
      clearInterval(pingTimer);
      for (const timer of pingBurstTimers.splice(0)) clearTimeout(timer);
      clearTimeout(cueToastTimer);
      cueSynth?.dispose();
      el.screen.removeEventListener('click', onChipClick);
      document.removeEventListener('gesturestart', preventGesture);
      socket.disconnect();
      if (globalThis.__jam === view) delete globalThis.__jam;
    },
  };

  globalThis.__jam = view;
  return view;
}
