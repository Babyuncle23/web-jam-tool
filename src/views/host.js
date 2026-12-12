/**
 * HOST view: owns the audio graph, plays the same XY pad as the guests, and
 * renders every touch — local and remote — through one synth path.
 * Audio only boots on the splash "Start sound" gesture.
 */

import { AudioEngine, DEFAULT_MASTER_GAIN } from '../audio/engine.js';
import { createVoiceWatchdog } from '../audio/voice-watchdog.js';
/** Host-only modules parsed on first use, then shared. */
const lazyModules = new Map();
function lazyImport(spec) {
  if (!lazyModules.has(spec)) lazyModules.set(spec, import(spec));
  return lazyModules.get(spec);
}
const loadExportLoop = () => lazyImport('../audio/export-loop.js');
const loadAutoBass = () => lazyImport('../audio/auto-bass.js');
import { DrumMachine, STEPS, TRACKS, DRUM_PRESETS, tileCells, repeatTargets, repeatSpanSteps, drumTrackLabel } from '../audio/drums.js';
import {
  INSTRUMENT_COLORS,
  INSTRUMENT_IDS,
  INSTRUMENTS,
  NOTE_NAMES,
  SCALE_LABELS,
  LOOP_STEPS,
  PerformanceRecorder,
  barCountLabel,
  nextLoopSteps,
  normalizeLoopSteps,
  TouchSynth,
  defaultOctaves,
  extensionFromY,
  instrumentHomeMidi,
  normalizeInstrument,
  midiInScale,
  padNoteMarks,
  padScaleColumns,
  pitchChoice,
  resolveGesture,
  storedInstrument,
  SAMPLER_INSTRUMENT,
  isMonoInstrument,
  BASS_PRESET_IDS,
  BASS_PRESET_LABELS,
  KALIMBA_PRESET_IDS,
  KALIMBA_PRESET_LABELS,
} from '../audio/synth.js';
import { bassPresetIndex, kalimbaPresetIndex } from '../audio/native-synth.js';
import {
  SAMPLE_BANK,
  PadSampler,
  clampSamplePitch,
  clampSampleStretch,
  clampSampleVolume,
  defaultSampleParams,
  sampleLabel,
} from '../audio/sampler.js';
import {
  FX_COLORS,
  INSTRUMENT_FX,
  LITE,
  clampFx,
  createDrumBus,
  createInstrumentBus,
  defaultFxState,
  defaultLevels,
  drumFxSpecs,
  fxAmountLabel,
  instrumentFxSpecs,
  FX_FULL_LABELS,
  FX_PAD_DIVISIONS,
  FX_DUB_DIVISIONS,
  FX_MODES,
  masterCutoffHz,
  masterHipassHz,
  REPEAT_ORDER,
} from '../audio/effects.js';
import { TouchPad, TouchPadRenderer } from '../ui/touch-pad.js';
import { paintIconButton, chipIcon, setIconLabel } from '../ui/icons.js';
import { renderNoteRoll, rollSelection, scrollRollToMidi, selectRollNotes, setRollPlayhead, setRollSelectMode, setRollUndoPreview, ROLL_KEY_PX, ROLL_RPAD_PX } from '../ui/note-roll.js';
import { createRhythmStrip } from '../ui/rhythm-strip.js';
import { createSampleGrid } from '../ui/sample-grid.js';
import { createDrumGrid } from '../ui/drum-grid.js';
import { pressable, setControlEnabled, bindHoldTap, bindHoldRepeat } from '../ui/quiet-touch.js';
import { createTapTempo } from '../ui/tap-tempo.js';
import { createTempoHint } from '../ui/tempo-hint.js';
import { openClearPopover } from '../ui/clear-popover.js';
import { markPageEdges, markScrollEdges } from '../ui/scroll-edges.js';
import { JamSocket, EVENTS, isLocalHostname } from '../network/socket.js';
import { loadScript } from '../network/load-script.js';
import { encodeSession, decodeSession, sanitizeSnapshot, encodeJamUrl, decodeJamUrl, jamTitle, CodecError } from '../state/session-codec.js';
import {
  readAutosave,
  writeAutosave,
  writeEmergency,
  persistStorage,
  listJams,
  readJam,
  saveJam,
  replaceOldest,
  renameJam,
  deleteJam,
  JAM_SLOTS,
} from '../state/jam-storage.js';

const QR_SRC = 'https://cdn.jsdelivr.net/gh/davidshimjs/qrcodejs@master/qrcode.min.js';
const LAME_SRC = 'https://cdn.jsdelivr.net/npm/@breezystack/lamejs@1.2.7/dist/lamejs.iife.js';
const EXPORT_FORMATS = ['wav', 'mp3'];
const LOG_LIMIT = 6;
const STEP_GAP = 3;

/** Guest link. Localhost and LAN keep the laptop address; a public page keeps its own URL. */
async function guestJoinUrl(code) {
  const url = new URL(location.href);
  url.hash = '';
  url.search = '';
  if (url.pathname.endsWith('/index.html')) url.pathname = url.pathname.slice(0, -'index.html'.length);
  url.searchParams.set('role', 'controller');
  url.searchParams.set('code', code);
  const loopback = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (loopback) {
    try {
      const response = await fetch('/api/lan', { signal: AbortSignal.timeout(2500) });
      const data = response.ok ? await response.json() : null;
      if (data?.host && isLocalHostname(data.host) && !['localhost', '127.0.0.1'].includes(data.host)) {
        url.hostname = data.host;
        if (data.port) url.port = String(data.port);
      }
    } catch {
      // The page address still opens the jam on this machine.
    }
  }
  return url.toString();
}
const DRUM_EDIT_PX = 46;
let drumZoom = 0;
let noteZoom = 0;
let noteRowPx = 28;

function playerIdFromTouch(id) {
  const value = String(id ?? '');
  if (value.startsWith('host:')) return 'host';
  if (value.startsWith('loop:')) return '';
  const split = value.indexOf(':');
  return split === -1 ? value : value.slice(0, split);
}

/** `lite` is the LITE flags object from effects.js, or null for the full rig.
 *  `hydrate` is a decoded session snapshot to load at boot (codec output);
 *  `autoStart` fires beginAudio() in the same gesture chain as the entry tap. */
export async function createHostView({ lite, hydrate = null, autoStart = false, soft = false } = {}) {
  const el = {
    code: document.getElementById('host-code'),
    joinUrl: document.getElementById('host-join-url'),
    qr: document.getElementById('host-qr'),
    qrCard: document.querySelector('#host-screen .qr-card'),
    qrTap: document.querySelector('#host-screen .qr-card__tap'),
    shareSheet: document.getElementById('host-share-sheet'),
    shareQr: document.getElementById('host-qr-big'),
    codeBig: document.getElementById('host-code-big'),
    joinUrlBig: document.getElementById('host-join-url-big'),
    shareClose: document.getElementById('host-share-close'),
    socketStatus: document.getElementById('host-socket-status'),
    audioStatus: document.getElementById('host-audio-status'),
    drumSource: document.getElementById('drum-source'),
    litePill: document.getElementById('host-lite-pill'),
    toast: document.getElementById('host-toast'),
    tempoHint: document.getElementById('host-tempo-hint'),
    transport: document.getElementById('btn-transport'),
    drumTransport: document.getElementById('host-drums-transport'),
    sequencer: document.getElementById('sequencer'),
    pad: document.getElementById('host-pad'),
    canvas: document.getElementById('host-pad-canvas'),
    label: document.getElementById('harmony-label'),
    snapApply: document.getElementById('host-snap-apply'),
    zones: document.getElementById('host-y-zones'),
    log: document.getElementById('host-log'),
    peers: document.getElementById('host-peers'),
    rootChips: document.getElementById('root-chips'),
    rootName: document.getElementById('root-name'),
    rootPrev: document.getElementById('root-prev'),
    rootNext: document.getElementById('root-next'),
    drumPresets: document.getElementById('drum-presets'),
    drumPresetsMain: document.getElementById('host-drum-presets'),
    drumFxBox: document.getElementById('host-drum-fx'),
    drumClear: document.getElementById('host-drum-clear'),
    drumSheetUndo: document.getElementById('host-drum-sheet-undo'),
    drumSheetRedo: document.getElementById('host-drum-sheet-redo'),
    drumSheetClear: document.getElementById('host-drum-sheet-clear'),
    drumKitHead: document.getElementById('host-drum-kit-head'),
    hostScreen: document.getElementById('host-screen'),
    topbar: document.querySelector('#host-screen .topbar'),
    secHarmonyValue: document.getElementById('sec-harmony-value'),
    secInstValue: document.getElementById('sec-inst-value'),
    secDrumValue: document.getElementById('sec-drums-value'),
    secInstruments: document.getElementById('sec-instruments'),
    splash: document.getElementById('audio-splash'),
    splashTitle: document.getElementById('splash-title'),
    splashDetail: document.getElementById('splash-detail'),
    splashError: document.getElementById('splash-error'),
    splashStart: document.getElementById('splash-start'),
    splashContinue: document.getElementById('splash-continue'),
    spinner: document.getElementById('splash-spinner'),
    loop: document.getElementById('btn-loop'),
    loopClear: document.getElementById('btn-loop-clear'),
    loopUndo: document.getElementById('btn-loop-undo'),
    loopRedo: document.getElementById('btn-loop-redo'),
    notes: document.getElementById('btn-notes'),
    notesSheet: document.getElementById('host-notes-sheet'),
    noteTape: document.getElementById('host-note-tape'),
    notesClose: document.getElementById('host-notes-close'),
    noteUndo: document.getElementById('host-undo'),
    noteUndoAll: document.getElementById('host-undo-all'),
    noteRedo: document.getElementById('host-redo'),
    noteClear: document.getElementById('host-note-clear'),
    noteDuplicate: document.getElementById('host-note-duplicate'),
    noteOctaveDown: document.getElementById('host-note-octave-down'),
    noteOctaveUp: document.getElementById('host-note-octave-up'),
    rollZoomOut: document.getElementById('host-roll-zoom-out'),
    rollZoomIn: document.getElementById('host-roll-zoom-in'),
    rollZoomXOut: document.getElementById('host-roll-zoom-x-out'),
    rollZoomXIn: document.getElementById('host-roll-zoom-x-in'),
    instPrev: document.getElementById('host-inst-prev'),
    instName: document.getElementById('host-inst-name'),
    instNext: document.getElementById('host-inst-next'),
    bars: document.getElementById('btn-bars'),
    fxSheet: document.getElementById('host-fx-sheet'),
    fxSliders: document.getElementById('host-fx-sliders'),
    fxTitle: document.getElementById('host-fx-title'),
    fxSheetClose: document.getElementById('host-fx-close'),
    master: document.getElementById('btn-master'),
    saveOpen: document.getElementById('btn-save'),
    exportOpen: document.getElementById('btn-export'),
    exportSheet: document.getElementById('host-export-sheet'),
    jamSave: document.getElementById('jam-save'),
    jamShare: document.getElementById('jam-share'),
    jamSaveFile: document.getElementById('jam-save-file'),
    jamLoadFile: document.getElementById('jam-load-file'),
    jamFileInput: document.getElementById('jam-file-input'),
    jamReplace: document.getElementById('jam-replace'),
    jamLibrary: document.getElementById('jam-library'),
    sharePanel: document.getElementById('share-panel'),
    shareUrl: document.getElementById('share-link-url'),
    shareCopy: document.getElementById('share-link-copy'),
    shareQrBtn: document.getElementById('share-link-qr'),
    shareQrBox: document.getElementById('share-link-qrbox'),
    jamPaste: document.getElementById('jam-paste'),
    jamPasteLoad: document.getElementById('jam-paste-load'),
    jamCopyJson: document.getElementById('jam-copy-json'),
    exportStatus: document.getElementById('export-status'),
    exportRepeats: document.getElementById('export-repeats'),
    exportMidi: document.getElementById('export-midi'),
    exportWav: document.getElementById('export-wav'),
    exportSamples: document.getElementById('export-samples'),
    exportClose: document.getElementById('export-close'),
    exportError: document.getElementById('export-error'),
    drumsOpen: document.getElementById('btn-drums'),
    drumsSheet: document.getElementById('host-drums-sheet'),
    drumsClose: document.getElementById('host-drums-close'),
    drumWriteRow: document.getElementById('host-drum-write'),
    drumRepeatRow: document.getElementById('host-drum-repeat'),
    drumAdvCheck: document.getElementById('host-drum-adv-check'),
    drumAdvPanel: document.getElementById('host-drum-adv'),
    drumLengthRow: document.getElementById('host-drum-length'),
    drumPitch: document.getElementById('host-drum-pitch'),
    drumPitchLabel: document.getElementById('host-drum-pitch-label'),
    drumKitRow: document.getElementById('host-drum-kit'),
    masterSheet: document.getElementById('host-master-sheet'),
    masterSliders: document.getElementById('host-master-sliders'),
    masterClose: document.getElementById('host-master-close'),
    instruments: document.getElementById('instrument-row'),
    instCards: document.getElementById('instrument-cards'),
    autoBass: document.getElementById('btn-auto-bass'),
    padMode: document.getElementById('host-pad-mode'),
    playBar: document.getElementById('play-bar'),
    modeRow: document.getElementById('mode-row'),
    sampler: document.getElementById('host-sampler'),
    sampleEdit: document.getElementById('host-sample-edit'),
    tempoSheet: document.getElementById('host-tempo-sheet'),
    tempoValue: document.getElementById('host-tempo-value'),
    tempoRange: document.getElementById('host-tempo-range'),
    tempoHalve: document.getElementById('host-tempo-halve'),
    tempoDouble: document.getElementById('host-tempo-double'),
    tempoTap: document.getElementById('host-tempo-tap'),
    tempoPresets: document.getElementById('host-tempo-sheet')?.querySelector('.tempo-sheet__presets'),
    tempoClose: document.getElementById('host-tempo-close'),
    keyOpen: document.getElementById('btn-key'),
    keySheet: document.getElementById('host-key-sheet'),
    keyClose: document.getElementById('host-key-close'),
    lengthSheet: document.getElementById('host-length-sheet'),
    lengthClose: document.getElementById('host-length-close'),
    lengthSizes: document.getElementById('host-length-sizes'),
    lengthGrow: document.getElementById('host-length-grow'),
    lengthHint: document.getElementById('host-length-hint'),
  };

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
    masterFx: { mode: 'roll', division: '16n', cutoff: 0, hipass: 0, grit: 0, wah: 0, wahSweep: 0, hold: false, dub: 0, dubDiv: '8n', volume: DEFAULT_MASTER_GAIN },
    padMode: 'notes',
    // Every voice id Auto ever wrote — undo can bring a rolled line back,
    // so the whole history is what a re-roll removes, not the newest take.
    autoIds: { bass: new Set() },
    // Re-roll deck position + the harmony/rhythm context the last roll heard.
    // A changed context (spans, drum grid, BPM, key, loop length, bass
    // preset, drum kit) rewinds the deck to variant 0; a same-context
    // tap walks it forward.
    autoRollIdx: { bass: 0 },
    autoContextKey: { bass: '' },
    // 'sampler' parks the roll on the lane view; anything else follows the
    // pad instrument.
    rollView: null,
    /** '' | 'edit' — the pad grid's tune/erase layer while in SMP mode. */
    samplerEdit: '',
    sampleParams: defaultSampleParams(),
    activeTouches: new Set(),
    audioReady: false,
    audioError: null,
    /** Personal record snap: 1 = 1/16, 2 = 1/8, 4 = 1/4. Session-only —
     *  never serialized, never broadcast; each player keeps their own. */
    snapSteps: 1,
    booting: false,
    lastRemote: null,
    drumSteps: STEPS,
    noteSteps: LOOP_STEPS,
    drumPreset: 'break',
    drumWrite: 'single',
    drumRepeat: DRUM_PRESETS.break.repeat ?? 1,
    drumPitch: 0,
    drumKit: 'kit1',
  };
  const initialPreset = DRUM_PRESETS[state.drumPreset];
  for (const track of TRACKS) {
    for (const [step, division] of tileCells(initialPreset.pattern[track.id] ?? [], state.drumSteps, initialPreset.span)) {
      state.grid[track.id][step] = { on: true, division };
    }
  }

  /** @type {{ engine: AudioEngine, drums: DrumMachine, synth: TouchSynth, bus: ReturnType<typeof createInstrumentBus>, drumsFx: ReturnType<typeof createDrumBus>, loops: Map<string, PerformanceRecorder> } | null} */
  let audio = null;

  /* ---------- Dynamic (soft) lite + auto-adaptation ---------- */

  /** Soft-lite flip on a full rig — hardware-lite stays the `lite` flags.
   * `?lite=soft` starts here: full graph, FX parked, auto-adapt armed at
   * stage 1 so only the hard escalation can fire. */
  let dynLite = Boolean(soft) && !lite;
  /** The session was rebuilt onto the pooled hard-lite context mid-flight
   *  (auto stage 2): the rig is lean, and "Back to full" is a rebuild back
   *  onto the native context — not a park toggle. */
  let rebuiltHard = false;
  /** What guests and the FX spec helpers should treat as "lite" right now. */
  const effLite = () => Boolean(lite) || dynLite || rebuiltHard;

  /** Auto-adapt is a real-browser feature: headless Chrome underruns at
   * idle, so probes/tests are exempt by webdriver — ?autolite=0 is the
   * explicit off switch for real devices. */
  const AUTO_LITE_OFF = Boolean(lite)
    || new URLSearchParams(location.search).get('autolite') === '0'
    || Boolean(navigator.webdriver);
  let autoLiteStage = dynLite ? 1 : 0; // 0 = full, 1 = soft lite on, 2 = rebuilt hard
  let autoLiteLocked = false; // a manual return to Full pins the session there
  let autoLiteEngaged = false; // the MACHINE degraded us — drives the auto pill/toast
  let autoLiteEscalated = false; // the stage-2 rebuild ran — it is one-time
  let autoLiteTimer = 0;
  let autoLiteStreak = 0; // consecutive distressed 2 s windows
  let autoLiteLastStats = null;
  let autoLiteLastTickAt = 0;
  /** perf.now() of the last baseline reset — the first ~1 s after
   * start/resume/rebuild is startup noise, not distress. */
  let autoLiteArmAt = 0;
  /** {ctxT, perfT} — the clock-ratio starvation probe's last sample. */
  let autoLiteClock = null;

  const renderer = new TouchPadRenderer(el.canvas, { columns: 12, maxRatio: lite?.lowDpi ? 1.5 : 0, lite: lite?.cheapViz });
  const socket = new JamSocket();

  function log(message, accent = '') {
    const item = document.createElement('li');
    if (accent) {
      const tag = document.createElement('b');
      tag.textContent = accent;
      item.append(tag, ` ${message}`);
    } else {
      item.textContent = message;
    }
    el.log.prepend(item);
    while (el.log.children.length > LOG_LIMIT) el.log.lastElementChild.remove();
  }

  function setPeers() {
    el.peers.textContent = `guests: ${state.peers.size}`;
  }

  let lastLabel = null;
  function setLabel(text) {
    const next = text || '—';
    if (next === lastLabel) return;
    lastLabel = next;
    el.label.textContent = next;
  }

  /** Section headers always read out the current value when collapsed. */
  function paintSecValues() {
    if (el.secHarmonyValue) el.secHarmonyValue.textContent = `${state.root} · ${SCALE_LABELS[state.scale] ?? state.scale}`;
    const spec = INSTRUMENTS.find((item) => item.id === state.instrument);
    if (el.secInstValue) el.secInstValue.textContent = spec?.label ?? state.instrument;
    if (el.secDrumValue) el.secDrumValue.textContent = DRUM_PRESETS[state.drumPreset]?.label ?? 'Custom';
  }

  const padFingers = new Map();
  /**
   * Roll auditions held right now — `preview:{peer}:{pointer}` → midi. The
   * watchdog's finger-record oracle: a live/preview synth lease outliving
   * its record by a beat is a stuck note, not a held one.
   */
  const previewHolds = new Map();
  /** Host lane-key auditions still held — pointerId → lane. Each rides a
   * `smp:host:{lane}:aud:{pointer}` lease so blur/hidden can end exactly the
   * voice the key started without cutting a live hold on the same pad. */
  const laneAuditions = new Map();
  /** peerId → last inbound packet ms — the watchdog's guest-liveness TTL. */
  const lastHeard = new Map();
  let watchdog = null;

  /** Any inbound packet proves the peer is alive. */
  function heardPeer(peerId) {
    if (peerId) lastHeard.set(peerId, Date.now());
  }

  function sameInstrument(instrument) {
    return normalizeInstrument(instrument) === normalizeInstrument(state.instrument);
  }

  function selectedFingerHeld() {
    for (const finger of padFingers.values()) {
      if (sameInstrument(finger.instrument)) return true;
    }
    return false;
  }

  function publishHarmony() {
    // Land any coalesced slider patch first — the full snapshot below is the
    // newer word, so the wire order must not let a stale pending patch win.
    flushPatch();
    socket.broadcastState({
      lite: effLite(),
      root: state.root,
      scale: state.scale,
      audioReady: state.audioReady,
      audioError: state.audioError,
      effects: state.effects,
      levels: state.levels,
      octaves: state.octaves,
      loopBars: state.noteSteps,
      bpm: state.bpm,
      transport: Boolean(audio?.engine.transportRunning),
      masterFx: {
        mode: state.masterFx.mode,
        division: state.masterFx.division,
        cutoff: state.masterFx.cutoff,
        hipass: state.masterFx.hipass,
        grit: state.masterFx.grit,
        wah: state.masterFx.wah,
        wahSweep: state.masterFx.wahSweep,
        hold: Boolean(state.masterFx.hold),
        dub: state.masterFx.dub,
        dubDiv: state.masterFx.dubDiv,
        liteFx: effLite(),
        volume: state.masterFx.volume,
      },
      sampler: {
        params: state.sampleParams,
        solo: soloHolders.size > 0,
      },
    });
  }

  function setRoot(note) {
    if (!NOTE_NAMES.includes(note)) return;
    state.root = note;
    audio?.synth.setRoot(note);
    el.rootName.textContent = note;
    el.rootChips.querySelectorAll('.chip').forEach((chip) => chip.classList.toggle('is-picked', chip.dataset.root === note));
    paintSecValues();
    syncScaleGrid();
    publishHarmony();
    if (!el.notesSheet.hidden) paintHostRoll();
    markDirty();
  }

  function stepRoot(direction) {
    const index = NOTE_NAMES.indexOf(state.root);
    const next = NOTE_NAMES[(index + direction + NOTE_NAMES.length) % NOTE_NAMES.length];
    setRoot(next);
  }

  /** Zone labels sit top→bottom: 9, 7, sus, triad. Both sus bands share one. */
  const ZONE_SPAN = { ninth: 0, seventh: 1, sus2: 2, sus4: 2, triad: 3 };

  function paintZone(y) {
    if (y != null && padCovered()) return;
    const spans = el.zones?.children;
    if (!spans?.length) return;
    const hit = y == null ? -1 : ZONE_SPAN[extensionFromY(y)] ?? -1;
    [...spans].forEach((span, index) => span.classList.toggle('is-active', index === hit));
  }

  /** The pad's canvas is pointless under a fullscreen sheet or the SMP grid. */
  function padCovered() {
    return state.padMode === 'sampler' || !el.notesSheet.hidden || !el.drumsSheet.hidden || !el.keySheet.hidden || !el.lengthSheet.hidden;
  }

  function syncPadPaused() {
    renderer.setPaused(padCovered());
  }

  /** Bottom rail of note names: follows key, scale, octave and mode. */
  function syncScaleGrid() {
    const instrument = normalizeInstrument(state.instrument);
    const chords = state.padMode === 'notes' && state.mode === 'chords' && !isMonoInstrument(instrument);
    renderer.setScaleGrid({
      columns: padScaleColumns(state.root, state.scale, state.octaves[instrument] ?? defaultOctaves()[instrument]),
      dimmed: chords,
      visible: state.padMode === 'notes',
    });
  }

  function syncModeChrome() {
    const bass = isMonoInstrument(state.instrument);
    const fxMode = state.padMode === 'fx';
    const samplerMode = state.padMode === 'sampler';
    const chords = !fxMode && !samplerMode && state.mode === 'chords' && !bass;
    el.zones.hidden = !chords;
    renderer.setMode(fxMode ? 'fx' : chords ? 'chords' : 'single');
    if (!chords) paintZone(null);
    syncPadMarks();
    // FX and the sampler own the pad: the note-mode row and the loop buttons
    // they ride with step aside. Bass never plays chords, so its mode chips
    // hide too.
    el.playBar.hidden = fxMode;
    if (el.sampler) el.sampler.hidden = !samplerMode;
    samplerUi.setEditMode(state.samplerEdit);
    if (el.sampleEdit) {
      el.sampleEdit.hidden = !samplerMode;
      el.sampleEdit.classList.toggle('is-on', Boolean(state.samplerEdit));
      el.sampleEdit.setAttribute('aria-pressed', state.samplerEdit ? 'true' : 'false');
      paintSampleEditButton(el.sampleEdit);
    }
    // In tune/erase mode the pads never reach the recorder — dim Rec so a
    // dead-looking tap doesn't read as a broken record button.
    el.loop?.classList.toggle('is-off', Boolean(state.samplerEdit));
    el.pad.classList.toggle('is-sampler', samplerMode);
    el.pad.classList.toggle('is-fx', fxMode);
    if (el.modeRow) el.modeRow.hidden = bass || samplerMode;
    selectInRow(el.modeRow, 'mode', bass ? 'single' : state.mode, 'is-on');
    el.padMode?.querySelectorAll('[data-padmode]').forEach((chip) => {
      chip.classList.toggle('is-on', chip.dataset.padmode === state.padMode);
    });
    // FX mode hands the strip slot to the Roll/Grit/Dub rail — on Lite the
    // rail hides and a 4px playhead keeps the slot instead.
    const fxLite = effLite();
    strip.el.hidden = fxMode;
    fxModes.hidden = !fxMode || fxLite;
    fxPlayhead.hidden = !fxMode || !fxLite;
    renderer.setFxMode(state.masterFx.mode);
    syncFxModeChips();
    syncScaleGrid();
    syncPadPaused();
    syncStrip();
  }

  /* ---------- Sequencer ---------- */

  /**
   * One history, two views: every edit sits in its editor's stack AND in the
   * shared stack. Whichever undo consumes an entry also drops it from the
   * other stack, so a change can never be undone twice and later undos keep
   * working. Redo pushes the entry back onto both stacks.
   */
  const ownPast = new Map();
  const globalPast = [];
  /** Redo is personal like undo: each editor gets back only their own undos. */
  const ownFuture = new Map();
  /**
   * Chronological redo: every undo lands here too, so the top-bar ↷ replays
   * notes and drums in the order they were undone. Entries are the same
   * objects the ownFuture/drum stacks hold — a per-editor redo splices them
   * out of both, like dropEntry does for pasts.
   */
  const globalFuture = [];
  let litStep = -1;
  let lastBeatSeconds = 0;
  /** Live tempo preview while scrubbing — the committed state.bpm moves only
   *  on commit, so publishHarmony can never leak a preview value. */
  let previewBpmValue = null;
  let previewRampAt = 0;
  let previewRampTimer = 0;
  let previewPulseAt = 0;
  /** The sheet's range owns its position while a finger is on it. */
  let tempoRangeDrag = null;

  function pushCapped(stack, entry, cap = 40) {
    stack.push(entry);
    while (stack.length > cap) stack.shift();
  }

  /** Pre-change state of every recorder that is about to be touched. */
  function snapshotOf(playerIds) {
    return [...playerIds].map((id) => ({ playerId: id, events: audio?.loops.get(id)?.exportEvents() ?? null }));
  }

  /** Every entry of a kind disappears from `stack` — kind-scoped clearing. */
  function dropKind(stack, kind) {
    for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i].kind === kind) stack.splice(i, 1);
  }

  /** A new edit kills same-kind redos everywhere: the shared future plus
      every editor's own lane (a per-peer redo would apply a dead entry). */
  function clearKindFutures(kind) {
    dropKind(globalFuture, kind);
    for (const future of ownFuture.values()) dropKind(future, kind);
  }

  function pushPast(editorId, entry) {
    let own = ownPast.get(editorId);
    if (!own) {
      own = [];
      ownPast.set(editorId, own);
    }
    pushCapped(own, entry);
    // The shared stack serves 'undo all' — keep it deeper so one player
    // spamming taps cannot evict everyone's history.
    pushCapped(globalPast, entry, 120);
  }

  function pushEdit(editorId, targets, { dirty = true } = {}) {
    if (dirty) markDirty();
    const entry = { kind: 'notes', targets, editorId };
    pushPast(editorId, entry);
    // A new notes edit only kills notes redos — drum redos stay alive.
    clearKindFutures('notes');
    return entry;
  }

  /**
   * A drums change worth undoing: preset, clear, gesture write or repeat
   * flip. before/after are drumsSnapshot()s — kit and pitch deliberately
   * excluded so undo never retunes the room.
   */
  function pushDrumEdit(editorId, before, after) {
    markDirty();
    const entry = { kind: 'drums', before, after, editorId };
    pushPast(editorId, entry);
    clearKindFutures('drums');
    // The drumUndo/drumRedo guest flags ride the loop pack — re-arm it.
    queueLoopPush();
    return entry;
  }

  /** Drop this exact entry wherever the other stack still lists it. */
  function dropEntry(stack, entry) {
    const index = stack?.lastIndexOf(entry) ?? -1;
    if (index >= 0) stack.splice(index, 1);
  }

  function rememberEdit(editorId, targetIds) {
    if (!audio || !targetIds?.length) return;
    pushEdit(editorId, snapshotOf(targetIds));
  }

  function paintRecButton() {
    const on = Boolean(audio?.loops.get('host')?.isRecording);
    el.loop.classList.toggle('is-on', on);
    el.loop.setAttribute('aria-pressed', on ? 'true' : 'false');
    // Red-pink heart glow on the pad while a take is open.
    el.pad?.classList.toggle('is-recording', on);
  }

  function restoreTargets(targets) {
    if (!audio) return;
    markDirty();
    for (const { playerId, events } of targets || []) {
      markLoopDirty(playerId);
      const recorder = recorderFor(playerId);
      if (!recorder) continue;
      // An undo landing inside an open take does not end it: the take keeps
      // recording, and its own history entry still covers what fingers write.
      if (events) recorder.restoreEvents(events);
      else recorder.clear();
    }
    paintRecButton();
  }

  /** The recorder that owns a strip. voiceIds are unique across players. */
  function ownerOfVoice(voiceId) {
    if (!audio) return null;
    for (const [playerId, recorder] of audio.loops) {
      if (recorder.notes().some((note) => note.voiceId === voiceId)) return playerId;
    }
    return null;
  }

  /** The future entry an undo leaves for its editor to redo. */
  function pushFuture(editorId, targets, entryEditor = editorId) {
    let future = ownFuture.get(editorId);
    if (!future) {
      future = [];
      ownFuture.set(editorId, future);
    }
    const entry = { kind: 'notes', targets, editorId: entryEditor, futureEditor: editorId };
    future.push(entry);
    globalFuture.push(entry);
  }

  /** A drums change landing in the redo lane (shared — the grid is shared). */
  function pushDrumFuture(entry) {
    globalFuture.push(entry);
  }

  function undoOwn(editorId) {
    const entry = ownPast.get(editorId)?.pop();
    if (!entry || !audio) return false;
    dropEntry(globalPast, entry);
    if (entry.kind === 'drums') {
      pushDrumFuture(entry);
      restoreDrums(entry.before);
      return true;
    }
    pushFuture(editorId, snapshotOf(entry.targets.map((item) => item.playerId)), entry.editorId);
    markLoopDirty(editorId);
    restoreTargets(entry.targets);
    refreshLoops();
    flushLoopPush();
    return true;
  }

  function undoAll(editorId) {
    const entry = globalPast.pop();
    if (!entry || !audio) return false;
    dropEntry(ownPast.get(entry.editorId), entry);
    if (entry.kind === 'drums') {
      pushDrumFuture(entry);
      restoreDrums(entry.before);
      return true;
    }
    // Whoever pressed 'undo all' gets the redo — a stray press is theirs to
    // take back, not the original author's.
    pushFuture(editorId, snapshotOf(entry.targets.map((item) => item.playerId)), entry.editorId);
    markLoopDirty(editorId, entry.editorId);
    restoreTargets(entry.targets);
    refreshLoops();
    flushLoopPush();
    return true;
  }

  /**
   * Local drum undo: splice the newest drums entry out of the chronological
   * stack (not just the top) so a following global undo hits the last NOTE,
   * never a bit that was already undone.
   */
  function undoDrums() {
    if (!audio) return false;
    for (let i = globalPast.length - 1; i >= 0; i -= 1) {
      const entry = globalPast[i];
      if (entry.kind !== 'drums') continue;
      globalPast.splice(i, 1);
      dropEntry(ownPast.get(entry.editorId), entry);
      pushDrumFuture(entry);
      restoreDrums(entry.before);
      return true;
    }
    return false;
  }

  /** Local drum redo: newest drums entry out of the shared future, applied. */
  function redoDrums() {
    if (!audio) return false;
    for (let i = globalFuture.length - 1; i >= 0; i -= 1) {
      const entry = globalFuture[i];
      if (entry.kind !== 'drums') continue;
      globalFuture.splice(i, 1);
      pushPast(entry.editorId, entry);
      restoreDrums(entry.after);
      return true;
    }
    return false;
  }

  /** Chronological redo for the top bar — whichever kind comes off first. */
  function redoAll(editorId) {
    const entry = globalFuture.pop();
    if (!entry || !audio) return false;
    if (entry.kind === 'drums') {
      pushPast(entry.editorId, entry);
      restoreDrums(entry.after);
      return true;
    }
    dropEntry(ownFuture.get(entry.futureEditor), entry);
    const back = { kind: 'notes', targets: snapshotOf(entry.targets.map((item) => item.playerId)), editorId: entry.editorId };
    pushPast(entry.editorId, back);
    markLoopDirty(editorId, entry.editorId);
    restoreTargets(entry.targets);
    refreshLoops();
    flushLoopPush();
    return true;
  }

  function redoOwn(editorId) {
    const entry = ownFuture.get(editorId)?.pop();
    if (!entry || !audio) return false;
    dropEntry(globalFuture, entry);
    const back = { kind: 'notes', targets: snapshotOf(entry.targets.map((item) => item.playerId)), editorId: entry.editorId };
    pushPast(entry.editorId, back);
    markLoopDirty(editorId, entry.editorId);
    restoreTargets(entry.targets);
    refreshLoops();
    flushLoopPush();
    return true;
  }

  /** Voice ids + scale degrees an entry would change if applied right now. */
  function previewTargets(entry) {
    const voices = new Set();
    const degrees = new Set();
    if (!audio || !entry) return { voices, degrees };
    for (const { playerId, events } of entry.targets || []) {
      const now = audio.loops.get(playerId)?.events ?? [];
      const before = new Map((events || []).map((event) => [`${event.voiceId}:${event.step}:${event.type}`, event]));
      const after = new Map(now.map((event) => [`${event.voiceId}:${event.step}:${event.type}`, event]));
      const changed = (event) => {
        voices.add(event.voiceId);
        if (Number.isFinite(event.degree)) degrees.add(event.degree);
      };
      for (const [key, event] of after) if (!before.has(key)) changed(event);
      for (const [key, event] of before) if (!after.has(key)) changed(event);
    }
    return { voices, degrees };
  }

  /**
   * While an undo/redo button is held, ring the pad dots and roll strips it
   * would affect — nobody has to guess what the arrow will move.
   */
  function bindHistoryPreview(button, peekEntry) {
    let active = false;
    const show = () => {
      if (active || !peekEntry()) return;
      active = true;
      const { voices, degrees } = previewTargets(peekEntry());
      renderer.setUndoPreview(degrees);
      if (!el.notesSheet.hidden) setRollUndoPreview(el.noteTape, voices);
    };
    const hide = () => {
      if (!active) return;
      active = false;
      renderer.setUndoPreview(null);
      if (!el.notesSheet.hidden) setRollUndoPreview(el.noteTape, null);
    };
    button.addEventListener('pointerdown', show);
    for (const type of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(type, hide);
  }

  function drumCellPx() {
    const steps = Math.max(1, state.drumSteps || 16);
    const view = el.sequencer?.clientWidth || 0;
    const width = view > 80 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(8, (width - 128 - STEP_GAP * Math.max(0, steps - 1) - 8) / steps);
    return fit + (Math.max(fit, DRUM_EDIT_PX) - fit) * drumZoom;
  }

  /** Pinch/wheel zoom: translate a wanted cell size back into drumZoom. */
  function applyDrumCellPx(px) {
    const steps = Math.max(1, state.drumSteps || 16);
    const view = el.sequencer?.clientWidth || 0;
    const width = view > 80 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(8, (width - 128 - STEP_GAP * Math.max(0, steps - 1) - 8) / steps);
    const span = Math.max(fit, DRUM_EDIT_PX) - fit;
    drumZoom = span > 0 ? Math.max(0, Math.min(1, (px - fit) / span)) : 0;
    renderSequencer();
    return drumCellPx();
  }

  function drumsPayload() {
    return {
      steps: state.drumSteps,
      preset: state.drumPreset,
      repeat: state.drumRepeat,
      pitch: state.drumPitch,
      kit: state.drumKit,
      // Hidden bars sit in the stash — the guest's length sheet offers
      // Restore only when a regrow can actually bring something back.
      stash: hasLengthStash(),
      // '0' off, '1' on, '3' triplet — one char per cell instead of an object.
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

  /** The grid ships inside the shared host state so every guest sees edits. */
  let drumPushTimer = 0;
  let drumPushDirty = false;
  function publishDrums() {
    socket.broadcastState({ drums: drumsPayload() });
  }
  function queueDrumPush() {
    drumPushDirty = true;
    if (drumPushTimer) return;
    drumPushTimer = setTimeout(() => {
      drumPushTimer = 0;
      if (!drumPushDirty) return;
      drumPushDirty = false;
      publishDrums();
    }, 60);
  }
  function flushDrumPush() {
    if (drumPushTimer) {
      clearTimeout(drumPushTimer);
      drumPushTimer = 0;
    }
    if (!drumPushDirty) return;
    drumPushDirty = false;
    publishDrums();
  }

  /**
   * History snapshot for the shared drum grid — preset + repeat + the
   * packed cell string (same '0'/'1'/'3' format as drumsPayload). Kit and
   * pitch are deliberately absent: undo never retunes the room.
   */
  function drumsSnapshot() {
    return {
      steps: state.drumSteps,
      preset: state.drumPreset,
      repeat: state.drumRepeat,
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

  /** Steps change outside history — fit a snapshot to the live length. */
  function restoreDrums(snap) {
    flushDrumPush();
    markDirty();
    for (const { id } of TRACKS) {
      const row = typeof snap.grid?.[id] === 'string' ? snap.grid[id] : '';
      for (let i = 0; i < state.drumSteps; i += 1) {
        const ch = i < (snap.steps ?? row.length) ? row[i] : '0';
        setDrumCell(id, i, ch === '3' ? { on: true, division: 3 } : { on: ch === '1', division: 1 });
      }
    }
    state.drumPreset = typeof snap.preset === 'string' ? snap.preset : '';
    state.drumRepeat = snap.repeat ?? 1;
    markDrumPreset(state.drumPreset);
    paintDrumEditRows();
    renderSequencer();
    publishDrums();
    // Undo/redo flipped the shared flags — guests need a fresh pack.
    queueLoopPush();
    syncHostHistory();
  }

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

  /* On-cells a loop shrink parked — a later regrow's Restore puts them back
     instead of re-tiling. Mirrors the note stash every recorder keeps. */
  const drumStash = new Map(); // trackId → Map<step, {on, division}>

  function drumStashCount() {
    let n = 0;
    for (const cells of drumStash.values()) n += cells.size;
    return n;
  }

  function clearDrumStash() {
    drumStash.clear();
  }

  /** Park every 'on' cell at step ≥ keep for a non-destructive shrink. */
  function stashDrumTail(keep) {
    for (const track of TRACKS) {
      const row = state.grid[track.id];
      for (let s = keep; s < row.length; s += 1) {
        const cell = row[s];
        if (!cell?.on) continue;
        let cells = drumStash.get(track.id);
        if (!cells) drumStash.set(track.id, (cells = new Map()));
        cells.set(s, { on: true, division: cell.division === 3 ? 3 : 1 });
      }
    }
  }

  /** Write every stashed cell that fits `length` back onto the grid. */
  function restoreDrumStash(length) {
    for (const [trackId, cells] of [...drumStash]) {
      for (const [step, cell] of [...cells]) {
        if (step >= length) continue;
        setDrumCell(trackId, step, cell);
        cells.delete(step);
      }
      if (!cells.size) drumStash.delete(trackId);
    }
  }

  /** Hidden bars anywhere — the drum stash or a recorder's parked notes. */
  function hasLengthStash() {
    if (drumStashCount()) return true;
    if (audio) {
      for (const recorder of audio.loops.values()) {
        if (recorder.droppedCount) return true;
      }
    }
    return false;
  }

  /** Open gesture's snapshot + dirty flag (grid writes group into one entry). */
  let drumGestureSnap = null;
  let drumGestureDirty = false;

  /** One write from the grid; repeat mode lands it on every matching bar. */
  function applyDrumCell(track, step, value) {
    // A write that arrives with no open gesture is its own history entry.
    const wrap = !drumGestureSnap;
    if (wrap) drumGestureSnap = drumsSnapshot();
    let changed = false;
    for (const s of repeatTargets(state.drumRepeat, state.drumSteps, step)) {
      changed = setDrumCell(track, s, value) || changed;
    }
    if (!changed) {
      if (wrap) drumGestureSnap = null;
      return;
    }
    drumGestureDirty = true;
    markDrumEdited();
    markDirty();
    queueDrumPush();
    if (wrap) {
      pushDrumEdit('host', drumGestureSnap, drumsSnapshot());
      drumGestureSnap = null;
      drumGestureDirty = false;
      syncHostHistory();
    }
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
      if (phase === 'start') {
        drumGestureSnap = drumsSnapshot();
        drumGestureDirty = false;
      }
      if (phase === 'end') {
        flushDrumPush();
        if (drumGestureDirty && drumGestureSnap) {
          pushDrumEdit('host', drumGestureSnap, drumsSnapshot());
          syncHostHistory();
        }
        drumGestureSnap = null;
        drumGestureDirty = false;
      }
    },
    onZoom: applyDrumCellPx,
  });

  function renderSequencer() {
    // The tape exists only while the sheet is open — a hidden render builds
    // hundreds of nodes nobody sees; the open handler renders fresh anyway.
    if (el.drumsSheet.hidden) return;
    drumGrid.render();
    applyKitLabels();
  }

  /**
   * Copy the leading bars over the rest of the loop when repeat allows it.
   * A forced span says "the held grow": stamp the bars that just fit,
   * ignoring the repeat mode's own span (or its off state).
   */
  function tileDrumRepeat(forcedSpan) {
    const span = forcedSpan || repeatSpanSteps(state.drumRepeat, state.drumSteps);
    if (!span) return;
    for (const track of TRACKS) {
      const row = state.grid[track.id];
      for (let s = span; s < state.drumSteps; s += 1) {
        setDrumCell(track.id, s, row[s % span] || { on: false, division: 1 });
      }
    }
  }

  function paintDrumLength() {
    el.drumLengthRow?.querySelectorAll('[data-steps]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.steps) === state.drumSteps);
    });
    paintLengthSheet();
  }

  function paintDrumEditRows() {
    el.drumWriteRow?.querySelectorAll('[data-write]').forEach((chip) => {
      chip.classList.toggle('is-picked', chip.dataset.write === state.drumWrite);
    });
    el.drumRepeatRow?.querySelectorAll('[data-repeat-bars]').forEach((chip) => {
      const mode = chip.dataset.repeatBars;
      const picked = String(state.drumRepeat) === mode;
      const bars = mode === 'off' ? 0 : Number(mode) || 0;
      // A repeat that spans the whole loop changes nothing — grey it out.
      setControlEnabled(chip, bars === 0 || bars * 16 < state.drumSteps || picked);
      chip.classList.toggle('is-picked', picked);
      chip.setAttribute('aria-pressed', picked ? 'true' : 'false');
    });
  }

  function drumPitchLabel() {
    const st = state.drumPitch;
    return `Drum pitch · ${st > 0 ? '+' : ''}${st} st`;
  }

  function setDrumPitch(value, { republish = true } = {}) {
    const next = Math.min(12, Math.max(-12, Math.round(Number(value) || 0)));
    if (next === state.drumPitch) return;
    state.drumPitch = next;
    markDirty();
    audio?.drums.setPitch(next);
    if (el.drumPitch && String(el.drumPitch.value) !== String(next)) el.drumPitch.value = String(next);
    if (el.drumPitchLabel) el.drumPitchLabel.textContent = drumPitchLabel();
    // A dragged slider fires input at pointer rate — batch through the drum push.
    if (republish) queueDrumPush();
  }

  el.drumPitch?.addEventListener('input', () => setDrumPitch(el.drumPitch.value));

  /** The cowbell row reads 'Ride' on kit2 — rewrite the grid's row labels. */
  function applyKitLabels() {
    for (const track of TRACKS) {
      drumGrid.setTrackLabel(track.id, drumTrackLabel(state.drumKit, track));
    }
  }

  function paintDrumKit() {
    for (const row of [el.drumKitRow, el.drumKitHead]) {
      row?.querySelectorAll('[data-kit]').forEach((chip) => {
        const picked = chip.dataset.kit === state.drumKit;
        chip.classList.toggle('is-picked', picked);
        chip.setAttribute('aria-pressed', picked ? 'true' : 'false');
      });
    }
    applyKitLabels();
  }

  /**
   * Swap the live kit: state + chips + row labels land immediately; the
   * audio swap awaits the kit's bake/decode (a hit mid-swap keeps the old
   * buffer — the source already holds its own reference).
   */
  async function setDrumKit(kitId, { republish = true } = {}) {
    const kit = kitId === 'kit2' ? 'kit2' : 'kit1';
    if (kit === state.drumKit) return;
    state.drumKit = kit;
    markDirty();
    paintDrumKit();
    if (audio) {
      const ss = await audio.drums.loadKit(kit);
      if (el.drumSource) {
        el.drumSource.textContent = describeSamples(ss);
        el.drumSource.dataset.state = 'online';
      }
    }
    if (republish) publishDrums();
  }

  for (const row of [el.drumKitRow, el.drumKitHead]) {
    row?.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-kit]');
      if (chip) setDrumKit(chip.dataset.kit);
    });
  }

  el.drumAdvCheck?.addEventListener('change', () => {
    const on = Boolean(el.drumAdvCheck.checked);
    if (el.drumAdvPanel) el.drumAdvPanel.hidden = !on;
    if (!on) setDrumWrite('single');
  });
  /* The Loop-length chips bind tap/hold below, next to the bars button —
     that is where setSharedLength lives. */

  function setDrumRepeat(mode, editor = 'host') {
    const next = mode === 'off' || mode === '0' || mode === 0 ? 'off' : Math.min(2, Math.max(1, Number(mode) || 1));
    if (next === state.drumRepeat) return;
    const before = drumsSnapshot();
    state.drumRepeat = next;
    markDirty();
    paintDrumEditRows();
    if (next !== 'off') tileDrumRepeat();
    renderSequencer();
    publishDrums();
    pushDrumEdit(editor, before, drumsSnapshot());
    syncHostHistory();
  }

  function setDrumWrite(mode) {
    state.drumWrite = mode === 'triplet' ? 'triplet' : 'single';
    paintDrumEditRows();
  }

  el.drumWriteRow?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-write]');
    if (!chip || chip.getAttribute('aria-disabled') === 'true') return;
    setDrumWrite(chip.dataset.write);
  });
  el.drumRepeatRow?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-repeat-bars]');
    if (!chip || chip.getAttribute('aria-disabled') === 'true') return;
    setDrumRepeat(chip.dataset.repeatBars);
  });

  function highlightStep(step, atTime) {
    litStep = step;
    if (!el.drumsSheet.hidden) drumGrid.setLit(step);
    const running = Boolean(audio?.engine.transportRunning);
    const shown = running && step >= 0 ? step % Math.max(1, state.noteSteps) : parkedLoopStep();
    paintNotePlayhead(step);
    // The Draw callback delivers the step's audio-clock time — anchoring
    // the carrier at `step + frac` instead of the callback instant removes
    // the lead/lag that callback delivery jitter (~8ms early by design,
    // arbitrarily late under main-thread load) used to imprint on the
    // playhead.
    const stepDur = beatSeconds() / 4;
    let frac = 0;
    if (running && Number.isFinite(atTime) && stepDur > 0) {
      const ctxNow = audio?.engine?.tone?.getContext?.().rawContext?.currentTime;
      if (Number.isFinite(ctxNow)) frac = Math.min(8, Math.max(-1, (ctxNow - atTime) / stepDur));
    }
    /* The carriers' CSS sweeps free-run on the compositor; each 16th we
       re-anchor their phase by Animation.currentTime off posNowSteps —
       no rAF on the main thread. */
    const n = Math.max(1, state.noteSteps);
    const pos = posNowSteps();
    const drivePos = running && pos != null ? ((pos % n) + n) % n : null;
    strip?.tick({ step: shown ?? 0, running, beatSeconds: beatSeconds(), steps: state.noteSteps, frac, drivePos });
    tickFxPlayhead({ step: shown ?? 0, running, beatSeconds: beatSeconds(), steps: state.noteSteps, frac, drivePos });
    syncPadPulse(running, step);
    renderer.setLitStep(running && step >= 0 ? step % Math.max(1, state.noteSteps) : -1);
  }

  function beatSeconds() {
    const bpm = Math.min(200, Math.max(40, Number(displayBpm()) || 96));
    return 60 / bpm;
  }

  function syncPadPulse(running, step = 0, { retune = false } = {}) {
    const pad = el.pad;
    if (!pad) return;
    const seconds = beatSeconds();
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

  function transportAbsoluteStep() {
    if (!audio?.engine.started) return -1;
    try {
      const transport = audio.engine.tone.getTransport();
      const ticksPerStep = (transport.PPQ || 192) / 4;
      const value = Math.floor(Math.max(0, Number(transport.ticks) || 0) / ticksPerStep);
      return value < 0 ? 0 : value;
    } catch {
      return -1;
    }
  }

  /**
   * The loop position on the clock the ear and the recorder share —
   * getTicksAtTime(immediate()). transport.ticks rides now() = currentTime
   * + lookAhead, which would show the playhead ~0.2-0.4 of a step ahead of
   * the grid it actually stamps onto. Same basis as PerformanceRecorder.
   */
  function posNowSteps() {
    const transport = audio?.engine?.tone?.getTransport?.();
    if (!transport) return null;
    try {
      const ticksPerStep = (transport.PPQ || 192) / 4;
      const at = audio.engine.audibleTime ? audio.engine.audibleTime() : audio.engine.tone.immediate();
      const pos = transport.getTicksAtTime(at) / ticksPerStep;
      // Same dead-region guard as PerformanceRecorder.#posNow: inside a
      // stopped window or before a restart, getTicksAtTime resolves to the
      // frozen pre-stop position — above the live render position, which the
      // trailing audible clock can never legitimately exceed. Fold back onto
      // the live timeline so pulses and playheads never ship a stale step.
      const now = audio.engine.tone.immediate();
      const nowPos = transport.getTicksAtTime(now) / ticksPerStep;
      if (pos > nowPos) {
        const ticksPerSecond =
          transport.frequency?.getValueAtTime?.(now) ?? ((transport.bpm?.value || 120) * (transport.PPQ || 192)) / 60;
        return nowPos - ((now - at) * ticksPerSecond) / ticksPerStep;
      }
      return pos;
    } catch {
      // Tone's tick timeline can briefly be empty right after (re)start —
      // getTicksAtTime throws reading .time of a missing event. Same as
      // "no transport": callers already degrade on null.
      return null;
    }
  }

  function parkedLoopStep() {
    const absolute = transportAbsoluteStep();
    if (absolute < 0) return null;
    return absolute % Math.max(1, state.noteSteps);
  }

  /** The transport's real rate — displayBpm() can carry a tap-tempo guess
     the transport isn't running; guests pace their clocks by this. */
  function transportRateBpm() {
    const rate = audio?.engine?.tone?.getTransport?.()?.bpm?.value;
    return Number.isFinite(rate) ? rate : undefined;
  }

  /** Authoritative pulse for boundaries guests can't guess (start/stop/bpm/join). */
  function pulseNow(reliable = false) {
    if (!state.peers.size) return;
    const at = posNowSteps();
    if (at == null || at < 0) return;
    socket.pulse(at, { reliable, running: Boolean(audio?.engine.transportRunning), bpm: displayBpm(), rate: transportRateBpm() });
  }

  function paintNotePlayhead(drumStep) {
    // The wire position is the FRACTIONAL audio-clock step (posNowSteps) —
    // the same domain guests' RTT lag and their recorded stamps live in.
    // transportAbsoluteStep() would ship the lookAhead-shifted floor: the
    // guest's playhead and their notes would sit ~a step ahead of truth.
    const absolute = drumStep < 0 ? -1 : posNowSteps();
    const local = absolute == null || absolute < 0 || !state.noteSteps ? -1 : absolute % state.noteSteps;
    if (!el.notesSheet.hidden) setRollPlayhead(el.noteTape, Math.floor(local));
    // Live ticks ride once per quarter note (2 Hz at 120 bpm); guests
    // interpolate the 16ths in between. Reliable boundary ticks go through
    // pulseNow so a dropped volatile frame can't hold a stale step.
    if (state.peers.size && absolute >= 0 && Math.floor(absolute) % 4 === 0) {
      socket.pulse(absolute, { running: audio.engine.transportRunning, bpm: displayBpm(), rate: transportRateBpm() });
    }
  }

  function ensureDrumRows(length) {
    for (const track of TRACKS) {
      const row = state.grid[track.id];
      while (row.length < length) row.push({ on: false, division: 1 });
    }
  }

  function applyPattern(pattern, span) {
    // The pattern owns the whole grid now — parked tail cells are obsolete.
    clearDrumStash();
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

  function pickDrumPreset(id, editor = 'host') {
    const preset = DRUM_PRESETS[id];
    if (!preset) return;
    const before = drumsSnapshot();
    state.drumPreset = id;
    // Every pattern ships with a repeat default: one bar everywhere but
    // Jersey Club, which repeats its two bars over a 4-bar loop.
    state.drumRepeat = preset.repeat ?? 1;
    markDirty();
    paintDrumEditRows();
    applyPattern(preset.pattern, preset.span);
    markDrumPreset(id);
    publishDrums();
    pushDrumEdit(editor, before, drumsSnapshot());
    syncHostHistory();
    // The tempo hint only answers a LOCAL tap — remote picks, hydration and
    // undo/redo restore state.drumPreset through other paths.
    if (editor === 'host' && Number.isFinite(preset.bpm) && Math.abs(preset.bpm - displayBpm()) > 3) {
      tempoHint.show(preset.label, preset.bpm);
    } else {
      tempoHint.hide();
    }
  }

  /** 🗑 — the whole grid to zeros; the 'clear' preset keeps the codec honest. */
  function clearDrums(editor = 'host') {
    const before = drumsSnapshot();
    clearDrumStash();
    for (const { id } of TRACKS) {
      for (let s = 0; s < state.drumSteps; s += 1) setDrumCell(id, s, { on: false, division: 1 });
    }
    state.drumPreset = 'clear';
    markDrumPreset('clear');
    markDirty();
    renderSequencer();
    publishDrums();
    pushDrumEdit(editor, before, drumsSnapshot());
    syncHostHistory();
  }

  function renderDrumPresets() {
    for (const row of [el.drumPresets, el.drumPresetsMain]) {
      if (!row) continue;
      row.replaceChildren();
      for (const preset of Object.values(DRUM_PRESETS)) {
        if (preset.hidden) continue;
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

  el.drumsOpen?.addEventListener('click', () => {
    el.drumsSheet.hidden = false;
    renderSequencer();
    // Steps kept landing while the sheet was shut — light the current one.
    drumGrid.setLit(litStep);
    syncPadPaused();
  });
  el.drumsClose?.addEventListener('click', () => {
    el.drumsSheet.hidden = true;
    syncPadPaused();
  });

  /* ---------- Per-instrument and drum effects ---------- */

  /** Drum effects moved into the drum sheet's Advanced panel as sliders. */
  function renderDrumFx() {
    const specs = drumFxSpecs(effLite());
    const box = el.drumFxBox;
    if (!box) return;
    box.replaceChildren();
    if (!specs.length) return;
    const heading = document.createElement('p');
    heading.className = 'fx-slider__group';
    heading.textContent = 'Drum effects';
    box.append(heading);
    for (const spec of specs) {
      const amount = clampFx(state.effects.drums?.[spec.id] ?? 0);
      const row = document.createElement('label');
      row.className = 'fx-slider';
      row.dataset.fx = spec.id;
      row.style.setProperty('--chip', FX_COLORS[spec.id] || '#e2b43a');
      const name = document.createElement('span');
      const specName = FX_FULL_LABELS[spec.id] ?? spec.label;
      name.textContent = `${specName} · ${Math.round(amount * 100)}%`;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.value = String(Math.round(amount * 100));
      input.setAttribute('aria-label', specName);
      input.addEventListener('input', () => {
        const value = Number(input.value) / 100;
        name.textContent = `${specName} · ${input.value}%`;
        state.effects.drums[spec.id] = value;
        audio?.drumsFx.setEffect(spec.id, value);
        queuePatch({ effects: { drums: { [spec.id]: value } } });
      });
      row.append(name, input);
      box.append(row);
    }
  }

  function applyStoredEffects() {
    if (!audio) return;
    for (const [instrument, levels] of Object.entries(state.effects)) {
      if (instrument === 'drums') {
        for (const [id, level] of Object.entries(levels)) audio.drumsFx.setEffect(id, level);
      } else {
        for (const [id, level] of Object.entries(levels)) audio.bus.setEffect(instrument, id, level);
      }
    }
    for (const [instrument, level] of Object.entries(state.levels)) audio.bus.setLevel(instrument, level);
  }

  const MIX_VOICES = ['pad', 'bass', 'organ', 'kalimba', 'synth', 'drums'];

  function applyMix() {
    if (!audio) return;
    // A held sampler SOLO overrides the whole mix until the last holder lets
    // go — the stored mute/solo flags themselves stay untouched.
    const sampleSolo = soloHolders.size > 0;
    const anySolo = !sampleSolo && MIX_VOICES.some((id) => state.solo[id]);
    for (const id of MIX_VOICES) {
      let heard = !sampleSolo && !state.mute[id] && (!anySolo || state.solo[id]);
      // A playing beat loop already carries the drums — the kit ducks under it.
      if (id === 'drums' && beatDucking.size) heard = false;
      if (id === 'drums') audio.drumsFx.setAudible(heard);
      else audio.bus.setAudible(id, heard);
    }
    // The sampler bus has no solo flag — an instrument solo cuts it too.
    audio.sampler.setAudible(!anySolo || sampleSolo);
  }

  function paintMixFlags() {
    document.querySelectorAll('#host-screen [data-mix]').forEach((button) => {
      const voice = button.dataset.voice;
      const on = button.dataset.mix === 'mute' ? state.mute[voice] : state.solo[voice];
      button.classList.toggle('is-on', Boolean(on));
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    // Any solo dims every unsoloed voice — the chips, the cards and the
    // drums row paint .is-silenced so the mix reads at a glance.
    const anySolo = MIX_VOICES.some((id) => state.solo[id]);
    const silenced = (id) => anySolo && !state.solo[id];
    el.instruments?.querySelectorAll('[data-instrument]').forEach((chip) => {
      paintChipFlags(chip, chip.dataset.instrument);
      chip.classList.toggle('is-silenced', silenced(chip.dataset.instrument));
    });
    el.instCards?.querySelectorAll('[data-card]').forEach((card) => {
      card.classList.toggle('is-silenced', silenced(card.dataset.card));
    });
    document.getElementById('sec-drums')?.classList.toggle('is-silenced', silenced('drums'));
  }

  /** The master slider under a finger (element), so remote echoes don't fight it. */
  let masterDrag = null;
  const MASTER_DIVISIONS = new Set(REPEAT_ORDER);

  function applyMasterFx({ prime = false } = {}) {
    const fx = audio?.engine.masterFx;
    if (!fx) return;
    if (prime) {
      fx.setBpm(state.bpm);
      fx.setDivision(state.masterFx.division);
      if (state.masterFx.hold) fx.setHold(true);
    }
    fx.setMode(state.masterFx.mode);
    fx.setCutoff(state.masterFx.cutoff);
    fx.setHipass(state.masterFx.hipass);
    fx.setCrush(state.masterFx.grit);
    fx.setWah(state.masterFx.wah);
    fx.setWahSweep(state.masterFx.wahSweep);
    fx.setDubDivision(state.masterFx.dubDiv);
    fx.setDub(state.masterFx.dub);
    audio.engine.setMasterVolume(state.masterFx.volume);
  }

  function masterLabel(key) {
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

  function syncMasterSliderInputs() {
    el.masterSliders?.querySelectorAll('[data-master]').forEach((input) => {
      const key = input.dataset.master;
      if (input === masterDrag) return;
      const next = String(Math.round(state.masterFx[key] * 100));
      if (input.value !== next) input.value = next;
      const name = input.previousElementSibling;
      if (name) name.textContent = masterLabel(key);
    });
  }

  function renderMasterSliders() {
    const rows = [];
    const add = (key, label, value, max, step, onInput) => {
      const row = document.createElement('label');
      row.className = 'fx-slider fx-slider--master';
      const name = document.createElement('span');
      name.textContent = label();
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = String(max);
      input.step = String(step);
      input.dataset.master = key;
      input.value = String(value);
      const claim = () => {
        masterDrag = input;
      };
      const release = () => {
        if (masterDrag === input) masterDrag = null;
      };
      input.addEventListener('pointerdown', claim);
      input.addEventListener('pointerup', release);
      input.addEventListener('pointercancel', release);
      input.addEventListener('input', () => {
        onInput(Number(input.value));
        name.textContent = label();
      });
      row.append(name, input);
      rows.push(row);
    };
    // Lite builds no 8-bit/wah inserts — only the volume slider stays.
    for (const key of effLite() ? ['volume'] : ['grit', 'wah', 'volume']) {
      add(
        key,
        () => masterLabel(key),
        Math.round(state.masterFx[key] * 100),
        100,
        1,
        (value) => {
          state.masterFx[key] = value / 100;
          applyMasterFx();
          queuePatch({ masterFx: { [key]: value / 100 } });
        },
      );
    }
    el.masterSliders.replaceChildren(...rows);
  }

  el.hostScreen.addEventListener('click', (event) => {
    const flag = event.target.closest('[data-mix]');
    if (!flag || !el.hostScreen.contains(flag)) return;
    const voice = flag.dataset.voice;
    if (!MIX_VOICES.includes(voice)) return;
    const bucket = flag.dataset.mix === 'mute' ? state.mute : state.solo;
    const next = !bucket[voice];
    bucket[voice] = next;
    // S and M are strict opposites on a voice: one coming on pushes the
    // other off (several voices may still solo together).
    if (next) {
      const other = flag.dataset.mix === 'mute' ? state.solo : state.mute;
      other[voice] = false;
    }
    paintMixFlags();
    applyMix();
    markDirty();
  });

  el.master?.addEventListener('click', () => {
    renderMasterSliders();
    el.masterSheet.hidden = false;
  });
  el.masterClose?.addEventListener('click', () => {
    el.masterSheet.hidden = true;
  });

  /** The pill is a static badge on the lean rig, a Full↔Lite toggle otherwise. */
  function paintLitePill() {
    if (!el.litePill) return;
    if (lite) {
      el.litePill.hidden = false;
      el.litePill.textContent = 'lite';
      el.litePill.setAttribute('aria-disabled', 'true');
      el.litePill.setAttribute('aria-pressed', 'true');
      el.litePill.tabIndex = -1;
      return;
    }
    el.litePill.hidden = false;
    el.litePill.removeAttribute('aria-disabled');
    el.litePill.tabIndex = 0;
    el.litePill.textContent = rebuiltHard
      ? 'lite · safe'
      : dynLite
        ? (autoLiteEngaged ? 'lite · auto' : 'lite')
        : 'full';
    el.litePill.setAttribute('aria-pressed', String(effLite()));
    // Amber flag on an auto-flip — a lite session nobody asked for must
    // never pass as a manual one.
    el.litePill.classList.toggle('pill--auto', effLite() && autoLiteEngaged);
  }

  /** A short toast explains the auto lite switch on screen, not just in the log.
   * `action` adds a tappable button (the toast itself never takes pointers). */
  let liteToastTimer = 0;
  function showLiteToast(text, action = null) {
    if (!el.toast) return;
    el.toast.style.bottom = '';
    delete el.toast.dataset.kind;
    el.toast.textContent = text;
    if (action?.label && typeof action.onTap === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast__action';
      btn.textContent = action.label;
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        el.toast.hidden = true;
        action.onTap();
      });
      el.toast.append(' ', btn);
    }
    el.toast.hidden = false;
    clearTimeout(liteToastTimer);
    liteToastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, action ? 9000 : 3500);
  }

  /** A delete toast is stale the moment the user edits again — hide it at the
   * entry of every editor action so a leftover Undo can't undo the wrong edit. */
  function hideDeleteToast() {
    if (el.toast?.dataset.kind !== 'delete') return;
    el.toast.hidden = true;
    el.toast.style.bottom = '';
    delete el.toast.dataset.kind;
    clearTimeout(liteToastTimer);
  }

  /** The delete undo affordance — same bottom toast lane, lifted above the
   * notes sheet's stage-bar so it never covers the editor's own buttons. */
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
      if (undoOwn('host')) {
        log('note delete undone', 'loop');
        syncHostHistory();
      }
    });
    el.toast.append(' ', btn);
    el.toast.dataset.kind = 'delete';
    const bar = el.notesSheet && !el.notesSheet.hidden ? el.notesSheet.querySelector('.stage-bar') : null;
    el.toast.style.bottom = bar
      ? `${Math.max(24, Math.round(window.innerHeight - bar.getBoundingClientRect().top + 8))}px`
      : '';
    el.toast.hidden = false;
    clearTimeout(liteToastTimer);
    liteToastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 4500);
  }

  /** Back-to-full affordance shown on every auto-degrade toast. */
  const backToFullAction = () => ({
    label: 'Back to full',
    onTap: () => setLiteMode(false),
  });

  /**
   * Live Full↔Lite flip on a full rig: the FX nodes already exist, so they
   * park behind their silence gates and come back with stored amounts. The
   * lean rig (lite flags) never built those nodes — no toggle there. A rig
   * REBUILT into hard lite (auto stage 2) returns to Full through a rebuild
   * onto the native context — not a park toggle.
   */
  function setLiteMode(on, { auto = false } = {}) {
    if (lite) return false;
    const next = Boolean(on);
    if (rebuiltHard) {
      // The rebuilt rig has no parked FX to ungate — Full is a rebuild.
      if (next) return true;
      if (!auto) autoLiteLocked = true;
      void rebuildAudio(null);
      return false;
    }
    if (next === dynLite) return dynLite;
    dynLite = next;
    if (next) {
      // Any soft-lite entry counts as stage 1 — the machine only ever
      // escalates to the hard rebuild from here.
      autoLiteStage = Math.max(autoLiteStage, 1);
    } else if (!auto) {
      // A manual return to Full pins the session: auto never pushes again.
      autoLiteLocked = true;
      autoLiteStage = 0;
      autoLiteEngaged = false;
      autoLiteStreak = 0;
    }
    if (audio) {
      audio.bus.setLite(next);
      audio.engine.masterFx?.setLite(next);
      audio.synth.setLite(next);
      audio.sampler.setLite(next);
      audio.engine.setLookAhead(next ? 0.05 : 0.025, next ? 0.02 : 0.012);
    }
    renderer.setLite(next);
    applyPadTuning(state.padMode);
    el.hostScreen.classList.toggle('is-lite', effLite());
    paintLitePill();
    if (next && auto) showLiteToast('switched to lite automatically', backToFullAction());
    if (!el.fxSheet.hidden) renderFxSliders();
    renderInstCtl();
    if (!el.masterSheet.hidden) renderMasterSliders();
    renderDrumFx();
    // Guests must flip open sheets now — not after the 85 ms coalesce.
    flushPatch();
    socket.broadcastState({ lite: effLite() });
    log(
      next
        ? auto
          ? 'audio glitches — switched to lite automatically'
          : 'lite mode on — FX parked, fewer voices'
        : 'full mode restored — FX back, full voice pools',
      'lite',
    );
    return dynLite;
  }

  /**
   * One 2 s adaptation window. Distress = Chrome's playbackStats deltas
   * (dEvents >= 4 or dDurationMs >= 40 — underrunDuration arrives normalized
   * to ms inside engine.playbackStats), OR the timer landing >120 ms late
   * (Safari/Firefox have no stats), OR the audio clock falling behind wall
   * time (clockRatio < 0.90 — the cross-browser starvation signal).
   * Two distressed windows per stage: stage 1 engages soft lite in place,
   * stage 2 rebuilds the rig onto the pooled hard-lite context — once.
   * Tests feed `sample` directly via __jam.autoLiteSample — that path
   * bypasses the webdriver/param gates, not the lock or the grace window.
   */
  function autoLiteTick(sample = null) {
    if (!audio || autoLiteLocked || autoLiteEscalated || rebuildBusy) return;
    if (autoLiteStage >= 2) return;
    if (document.visibilityState === 'hidden' || parked) return;
    // Startup/resume/rebuild allocations are not starvation — grace ~1 s.
    if (!sample && autoLiteArmAt > 0 && performance.now() - autoLiteArmAt < 1000) return;
    let distressed = false;
    if (sample) {
      distressed =
        (sample.underrunEvents ?? 0) >= 4 ||
        (sample.underrunDurationMs ?? 0) >= 40 ||
        (sample.drift ?? 0) > 120 ||
        (sample.clockRatio != null && sample.clockRatio < 0.9);
    } else {
      const stats = audio.engine.playbackStats();
      if (stats) {
        const dEvents = stats.underrunEvents - (autoLiteLastStats?.underrunEvents ?? 0);
        const dMs = stats.underrunDurationMs - (autoLiteLastStats?.underrunDurationMs ?? 0);
        distressed = dEvents >= 4 || dMs >= 40;
        autoLiteLastStats = {
          underrunEvents: stats.underrunEvents,
          underrunDurationMs: stats.underrunDurationMs,
        };
      } else {
        const now = Date.now();
        distressed = autoLiteLastTickAt > 0 && now - autoLiteLastTickAt > 2120;
        autoLiteLastTickAt = now;
      }
      // Cross-browser starvation: the render clock must track wall time —
      // a stalled output thread (or a throttled render thread) drifts low.
      const clock = audio.engine.clockProbe();
      const perfNow = performance.now() / 1000;
      if (clock?.state === 'running') {
        if (autoLiteClock) {
          const dCtx = clock.currentTime - autoLiteClock.ctxT;
          const dPerf = perfNow - autoLiteClock.perfT;
          if (dPerf > 0.5 && dCtx / dPerf < 0.9) distressed = true;
        }
        autoLiteClock = { ctxT: clock.currentTime, perfT: perfNow };
      }
    }
    autoLiteStreak = distressed ? autoLiteStreak + 1 : 0;
    if (autoLiteStreak < 2) return;
    autoLiteStreak = 0; // each stage earns its own two windows
    if (autoLiteStage === 0) {
      autoLiteStage = 1;
      autoLiteEngaged = true;
      setLiteMode(true, { auto: true });
    } else if (autoLiteStage === 1) {
      autoLiteStage = 2;
      autoLiteEngaged = true;
      autoLiteEscalated = true;
      void rebuildAudio(LITE);
    }
  }

  /** Wake/entry resets: stale baselines would read one long pause as distress. */
  function resetAutoLiteBaseline() {
    autoLiteStreak = 0;
    autoLiteLastStats = null;
    autoLiteLastTickAt = 0;
    autoLiteClock = null;
    autoLiteArmAt = performance.now();
  }

  /* ---------- In-place rig rebuild (auto stage 2 + "Back to full") ----------

   * Hot-swapping contexts is not survivable node-by-node (every node on the
   * old context strands the moment setContext lands), so a tier change that
   * crosses contexts is a full graph rebuild: silence, snapshot per-player
   * loop events, dispose the old rig, build a fresh one on the pooled
   * context the new flags pick, then replay the session state. */
  let rebuildBusy = false;
  async function rebuildAudio(liteFlags) {
    if (!audio || rebuildBusy) return;
    rebuildBusy = true;
    const targetLite = liteFlags ?? null;
    try {
      log(
        targetLite ? 'audio still glitches — rebuilding on the safe pipeline' : 'rebuilding the full rig',
        'lite',
      );
      // Held fingers and open voices must end BEFORE the snapshot so their
      // 'up' events land on the outgoing recorders — nothing sticks open.
      forgetFingers();
      audio.synth.silence();
      audio.drums.silence();
      audio.sampler.stopAll();
      const loopsSnapshot = [...audio.loops].map(([playerId, r]) => ({
        playerId,
        events: r.events,
        steps: r.loopSteps,
        recording: Boolean(r.isRecording),
        snap: snapByPlayer.get(playerId) ?? (playerId === 'host' ? state.snapSteps : 1),
      }));
      const wasTransport = audio.engine.transportRunning;
      disposePartial(audio);
      audio = null;
      // Settle the tier BEFORE startAudio — a build checks dynLite to decide
      // whether the fresh rig needs its FX parked (?lite=soft path). Leaving
      // the old value in place would park a rebuild-to-full rig.
      rebuiltHard = Boolean(targetLite);
      dynLite = rebuiltHard;
      const sampleState = await startAudio(targetLite);
      if (!audio) throw new Error('rebuild produced no audio rig');
      for (const snap of loopsSnapshot) {
        const recorder = recorderFor(snap.playerId);
        if (!recorder) continue;
        recorder.setLoopSteps(snap.steps);
        if (snap.snap !== 1) recorder.setSnapSteps(snap.snap);
        recorder.restoreEvents(snap.events);
        if (snap.recording) recorder.start();
      }
      renderer.setLite(effLite());
      applyPadTuning(state.padMode);
      el.hostScreen.classList.toggle('is-lite', effLite());
      paintLitePill();
      if (!el.fxSheet.hidden) renderFxSliders();
      renderInstCtl();
      if (!el.masterSheet.hidden) renderMasterSliders();
      renderDrumFx();
      if (wasTransport) {
        audio.engine.startTransport();
        paintTransport(true);
        // The rebuilt transport restarts at 0 — guests need a fresh anchor.
        pulseNow(true);
      } else {
        paintTransport(false);
      }
      paintRecButton();
      refreshLoops();
      markAllLoopsDirty();
      shareLoop();
      flushPatch();
      socket.broadcastState({ lite: effLite() });
      resetAutoLiteBaseline();
      showLiteToast(
        targetLite ? 'audio glitches — switched to safe mode' : 'back to full sound',
        targetLite ? backToFullAction() : null,
      );
      if (sampleState?.fallback) log('samples unavailable — synth drums', 'drums');
      log(targetLite ? 'safe mode — lean graph, short pipeline' : 'full rig restored', 'lite');
    } catch (error) {
      log(`rebuild failed — ${error.message}`, 'lite');
      showLiteToast('audio rebuild failed — tap Back to return to the role screen');
    } finally {
      rebuildBusy = false;
    }
  }

  el.litePill?.addEventListener('click', (event) => {
    // The pill sits inside the QR card — the tap is ours, not Invite's.
    event.stopPropagation();
    if (lite || el.litePill.getAttribute('aria-disabled') === 'true') return;
    setLiteMode(!dynLite);
  });

  // Only the stamp + room code block opens the share sheet — the status pills
  // next to it are display-only and can never fire the invite popup.
  el.qrTap?.addEventListener('click', () => {
    el.shareSheet.hidden = false;
  });
  el.shareClose?.addEventListener('click', () => {
    el.shareSheet.hidden = true;
  });

  /* ---------- Pad mode: Notes, or the master FX surface ---------- */

  /** Who currently holds the stutter: 'host', or a guest peerId. */
  let masterHolder = null;
  /** Who last steered the bipolar filter — reset on vanish so it can't stick. */
  let filterHolder = null;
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
   * Outgoing state patches coalesce ~85 ms: a slider drag otherwise emits a
   * full publishHarmony-sized frame per input event. Nested keys merge two
   * levels (effects/levels/octaves/masterFx/sampler.params), so two different
   * sliders inside one window can't overwrite each other's pending value.
   */
  const PATCH_DEEP_KEYS = new Set(['effects', 'levels', 'octaves', 'masterFx', 'sampler']);
  let patchPending = null;
  let patchTimer = 0;

  function mergePendingPatch(base, patch) {
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      const prev = out[key];
      const deep = PATCH_DEEP_KEYS.has(key) && prev && value && typeof prev === 'object' && typeof value === 'object';
      out[key] = deep ? { ...prev, ...value } : value;
    }
    return out;
  }

  function flushPatch() {
    if (patchTimer) {
      clearTimeout(patchTimer);
      patchTimer = 0;
    }
    const out = patchPending;
    patchPending = null;
    if (out) socket.broadcastState(out);
  }

  function queuePatch(patch) {
    markDirty();
    patchPending = patchPending ? mergePendingPatch(patchPending, patch) : patch;
    if (!patchTimer) patchTimer = setTimeout(flushPatch, 85);
  }

  /** One finger on the FX pad. Roll: X = stutter division (held), Y = bipolar
   * filter. Grit: X = 8-bit amount, Y = signed wah sweep. Dub: X = tempo-synced
   * delay-send zone, Y = bipolar filter. */
  function driveFxPad() {
    const point = [...fxFingers.values()].pop();
    const fx = audio?.engine.masterFx;
    if (!point) {
      // The engine may have released on its own (a thrown capture call) —
      // mirror that here so the state can't claim a hold that isn't real.
      if (!fx?.holding?.() && state.masterFx.hold) {
        state.masterFx.hold = false;
        if (masterHolder) masterHolder = null;
      }
      // A guest mid-hold keeps both: don't open the filter under their finger.
      const owned = masterHolder === 'host';
      if (owned) {
        masterHolder = null;
        state.masterFx.hold = false;
        fx?.setHold(false);
      }
      if (owned || !masterHolder) {
        if (state.masterFx.cutoff !== 0) {
          state.masterFx.cutoff = 0;
          fx?.setCutoff(0);
        }
        if (state.masterFx.hipass !== 0) {
          state.masterFx.hipass = 0;
          fx?.setHipass(0);
        }
        if (filterHolder === 'host') filterHolder = null;
      }
      // Momentary per-mode FX always die with the finger.
      if (state.masterFx.grit) { state.masterFx.grit = 0; fx?.setCrush(0); }
      if (state.masterFx.wahSweep) { state.masterFx.wahSweep = 0; fx?.setWahSweep(0); }
      if (state.masterFx.dub) { state.masterFx.dub = 0; fx?.setDub(0); }
      setLabel('—');
      queuePatch({ masterFx: { cutoff: state.masterFx.cutoff, hipass: state.masterFx.hipass, grit: 0, wahSweep: 0, dub: 0, hold: state.masterFx.hold } });
      return;
    }
    if (state.masterFx.mode === 'grit') {
      const grit = clampFx(point.x) < 0.02 ? 0 : clampFx(point.x);
      const { wah } = fxWah(point);
      filterHolder = 'host';
      state.masterFx.grit = grit;
      state.masterFx.wahSweep = wah;
      fx?.setCrush(grit);
      fx?.setWahSweep(wah);
      setLabel(fxCaption(point));
      queuePatch({ masterFx: { grit, wahSweep: wah } });
      return;
    }
    if (state.masterFx.mode === 'dub') {
      const { division } = fxZone(point);
      const { cutoff, hipass } = fxFilter(point);
      filterHolder = 'host';
      state.masterFx.cutoff = cutoff;
      state.masterFx.hipass = hipass;
      if (division) {
        if (state.masterFx.dubDiv !== division) {
          state.masterFx.dubDiv = division;
          fx?.setDubDivision(division);
        }
        if (!state.masterFx.dub) {
          state.masterFx.dub = 1;
          fx?.setDub(1);
        }
      } else if (state.masterFx.dub) {
        state.masterFx.dub = 0;
        fx?.setDub(0);
      }
      fx?.setCutoff(cutoff);
      fx?.setHipass(hipass);
      setLabel(fxCaption(point));
      queuePatch({ masterFx: { dub: state.masterFx.dub, dubDiv: state.masterFx.dubDiv, cutoff, hipass } });
      return;
    }
    const { division } = fxZone(point);
    const { cutoff, hipass } = fxFilter(point);
    filterHolder = 'host';
    // The left lane is filter-only: sliding into it releases the stutter
    // without lifting the finger, sliding back out re-grabs the slice.
    const wantsHold = Boolean(division);
    // Trust the engine's own held flag, not the mirrored state: if a capture
    // threw mid-schedule the engine released while state.masterFx.hold stayed
    // true, and a stale `wasHeld` would skip re-grabbing — the pad then moved
    // the filter but the beat never stuttered.
    const wasHeld = Boolean(audio?.engine.masterFx?.holding?.()) && masterHolder === 'host';
    state.masterFx.cutoff = cutoff;
    state.masterFx.hipass = hipass;
    if (wantsHold) {
      const divisionChanged = state.masterFx.division !== division;
      state.masterFx.division = division;
      state.masterFx.hold = true;
      if (!wasHeld) {
        masterHolder = 'host';
        audio?.engine.masterFx?.setDivision(division);
        audio?.engine.masterFx?.setHold(true);
      } else if (divisionChanged) {
        // A held stutter re-grabs the slice on a zone crossing.
        audio?.engine.masterFx?.setDivision(division);
      }
      if (!wasHeld || divisionChanged) {
        setLabel(fxCaption(point));
        audio?.engine.masterFx?.setCutoff(cutoff);
        audio?.engine.masterFx?.setHipass(hipass);
        queuePatch({ masterFx: { division, hold: true, cutoff, hipass } });
        return;
      }
    } else if (wasHeld || (masterHolder === 'host' && state.masterFx.hold)) {
      // Also covers a stale hold flag whose engine hold already died.
      masterHolder = null;
      state.masterFx.hold = false;
      audio?.engine.masterFx?.setHold(false);
      queuePatch({ masterFx: { hold: false } });
    }
    audio?.engine.masterFx?.setCutoff(cutoff);
    audio?.engine.masterFx?.setHipass(hipass);
    setLabel(fxCaption(point));
    queuePatch({ masterFx: { cutoff, hipass } });
  }

  function fxPadDown(point) {
    fxFingers.set(point.id, { x: point.x, y: point.y });
    paintTouch(`host:${point.id}`, { x: point.x, y: point.y });
    driveFxPad();
  }

  function fxPadMove(point) {
    if (!fxFingers.has(point.id)) return;
    fxFingers.set(point.id, { x: point.x, y: point.y });
    paintTouch(`host:${point.id}`, { x: point.x, y: point.y });
    driveFxPad();
  }

  function fxPadUp(point) {
    fxFingers.delete(point.id);
    paintTouch(`host:${point.id}`, null);
    driveFxPad();
  }

  /**
   * Pad emit-rate per mode × lite tier. FX wants near-pointer rate — the
   * stutter zones re-tap the roll; keys trade rate for retrigger calm; the
   * sampler lane ignores moves entirely, so its tier is just a CPU budget.
   * The zone bypass arms only in FX mode, where an X edge means a new
   * division and must not wait out the throttle window.
   */
  function applyPadTuning(mode) {
    const tier = lite?.coarseTouch ? 'hard' : dynLite ? 'soft' : 'full';
    const throttle = mode === 'fx'
      ? { full: 12, soft: 14, hard: 14 }[tier]
      : mode === 'sampler'
        ? { full: 33, soft: 28, hard: 24 }[tier]
        : { full: 16, soft: 20, hard: 20 }[tier];
    hostPad.setThrottleMs(throttle);
    hostPad.setZoneBypassCount(
      mode === 'fx'
        ? state.masterFx.mode === 'grit'
          ? 0
          : state.masterFx.mode === 'dub'
            ? FX_DUB_DIVISIONS.length
            : FX_PAD_DIVISIONS.length
        : 0,
    );
  }

  /**
   * Held fingers leave through the OLD mode first: notes get their note-off,
   * an FX hold releases the stutter — nothing rings across the flip.
   */
  function setPadMode(next) {
    const mode = ['fx', 'sampler'].includes(next) ? next : 'notes';
    if (mode === state.padMode) return;
    const leaving = state.padMode;
    hostPad.releaseHeld();
    fxFingers.clear();
    samplerUi.releaseAll();
    // The sampler owns the pad — a take still open on the notes pad ends here.
    if (mode === 'sampler' && audio?.loops.get('host')?.isRecording) setHostRecording(false);
    // A sounding one-shot rings on past the mode flip — only the held
    // gestures (SOLO, a pressed pad) release.
    if (leaving === 'sampler') state.samplerEdit = '';
    state.padMode = mode;
    applyPadTuning(mode);
    clearPop?.close();
    // Lazy pads: opening the sampler lane pulls the buffers so the first
    // tap sounds instead of waiting out a fetch. The ✕ marks also refresh on
    // entry — refreshLoops() skips them while the sampler layer is hidden.
    if (mode === 'sampler') {
      audio?.sampler.ensureLoaded();
      samplerUi.refreshErase();
    }
    syncModeChrome();
  }

  el.padMode?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-padmode]');
    if (chip) setPadMode(chip.dataset.padmode);
  });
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
    syncModeChrome();
  });

  /* ---------- Sampler ---------- */

  /** Peers currently holding SOLO — 'host' or guest peerIds. */
  const soloHolders = new Set();
  /** Beat-locked pads (spec.sync) currently sounding — the drum machine is
      muted while any plays, so the beat never fights the kit. */
  const beatDucking = new Set();
  let liveHitSeq = 0;

  /**
   * Seconds inside the session loop right now — the beat-locked pad enters
   * at this phase, so a mid-bar tap continues the loop's bar instead of
   * restarting it. Null before the audio engine exists.
   */
  function sampleLoopClock(at) {
    const transport = audio?.engine.tone.getTransport();
    if (!transport) return {};
    const steps = Math.max(1, Math.round(state.noteSteps || 16));
    const stepSeconds = 15 / (transport.bpm.value || state.bpm || 120);
    const ticksPerStep = (transport.PPQ || 192) / 4;
    // Read the session position on the clock the voice actually starts on —
    // PadSampler.#when falls back to immediate() for live hits, so sampling
    // the phase at now() would enter the beat lookAhead ahead of the grid.
    const when = Number.isFinite(at) ? at : (audio.engine.audibleTime ? audio.engine.audibleTime() : audio.engine.tone.immediate());
    let pos = 0;
    try {
      pos = transport.getTicksAtTime(when) / ticksPerStep;
    } catch {
      // getTicksAtTime throws on an empty tick timeline — the brief windows
      // around restart/stop and mid-ramp rebuilds (same guard posNowSteps
      // carries): a live hit during them enters at the loop start.
      pos = 0;
    }
    if (!Number.isFinite(pos) || pos < 0) pos = 0;
    pos %= steps;
    return { phase: pos * stepSeconds, cycle: steps * stepSeconds };
  }

  /**
   * One pad tap: trigger the engine hit and capture it when the player is
   * recording. Auditions (edit-mode release, roll taps) pass record=false so
   * they never land in history.
   */
  function fireSample(peerId, sampleId, { record = true, lagMs = 0, clientStep, voiceId, previewMs } = {}) {
    if (!audio || !SAMPLE_BANK.some((sample) => sample.id === sampleId)) return false;
    // A hit never knocks a held FX gesture off: the pad modes are exclusive,
    // so the holder can only be another peer whose finger is still down.
    const id = voiceId ?? `smp:${peerId}:${sampleId}:${liveHitSeq++}`;
    audio.sampler.trigger(sampleId, { id, ...sampleLoopClock() });
    // A bounded preview on a gate pad: the buffer loops now, so a fire-once
    // audition would drone forever without a scheduled note-off.
    if (previewMs && SAMPLE_BANK.find((sample) => sample.id === sampleId)?.mode === 'gate') {
      setTimeout(() => audio?.sampler.release(id), previewMs);
    }
    const wrote = record && recorderFor(peerId)?.captureHit(sampleId, lagMs, clientStep);
    if (wrote) {
      markLoopDirty(peerId);
      refreshLoops(true);
    }
    return true;
  }

  /**
   * Gate-style solo: any holder mutes every bus but the sampler until the
   * last finger lifts. Transient state only — never written to a loop.
   */
  function setSampleSolo(peerId, held) {
    const was = soloHolders.size > 0;
    if (held) {
      soloHolders.add(peerId);
    } else {
      soloHolders.delete(peerId);
    }
    // A guest's held SOLO glows on the host grid; the host's own hold is lit
    // by the grid's pointer tracking already.
    samplerUi.setSoloRemote(soloHolders.has('host') ? false : soloHolders.size > 0);
    if ((soloHolders.size > 0) !== was) {
      applyMix();
      queuePatch({ sampler: { solo: soloHolders.size > 0 } });
    }
  }

  /**
   * The session tempo moved: tempo-locked pads re-fit, badges and guests
   * follow.
   */
  function syncSamplerBpm() {
    if (!audio) return;
    for (const id of audio.sampler.setBpm(state.bpm)) {
      const cur = audio.sampler.paramsOf(id);
      if (cur && state.sampleParams[id]) state.sampleParams[id].stretch = cur.stretch;
      samplerUi.updateParam(id);
      queuePatch({ sampler: { params: { [id]: { ...state.sampleParams[id] } } } });
    }
  }

  /** Editor-panel move: store the new params, repaint the pad, push to guests. */
  function applySampleTune(peerId, sampleId, next, phase = 'move') {
    const params = state.sampleParams[sampleId];
    if (!params || !next) return;
    const spec = SAMPLE_BANK.find((item) => item.id === sampleId);
    params.pitch = clampSamplePitch(next.pitch);
    params.volume = clampSampleVolume(next.volume ?? params.volume);
    if (spec?.bpm) {
      // Tempo-locked: the sampler owns `stretch` (bpm-fitted); the panel
      // moves pitch and volume only. Keep the synced value in state so
      // badges and guests show the truth.
      const cur = audio?.sampler.paramsOf(sampleId);
      if (cur) params.stretch = cur.stretch;
      audio?.sampler.setParams(sampleId, { pitch: params.pitch, volume: params.volume });
    } else {
      params.stretch = clampSampleStretch(next.stretch ?? params.stretch);
      audio?.sampler.setParams(sampleId, params);
    }
    samplerUi.updateParam(sampleId);
    // 'end' auditions the retuned pad; slider commits arrive as 'set' and
    // stay silent — playback is triggered by the pad/name tap, not the knobs.
    // Gate pads get a bounded preview: a fire-once audition must self-release.
    if (phase === 'end') fireSample(peerId, sampleId, { record: false, previewMs: 1400 });
    queuePatch({ sampler: { params: { [sampleId]: { ...params } } } });
  }

  /** Any player's loop carries hits of this sample — gates the pad's ✕. */
  function sampleHasHits(sampleId) {
    if (!audio) return false;
    for (const recorder of audio.loops.values()) {
      if (recorder.hasSample(sampleId)) return true;
    }
    return false;
  }

  /**
   * Edit mode: the pad's corner ✕ drops that sample's recorded hits — across
   * every player's loop, like the shared note editor does.
   */
  function eraseSampleHits(peerId, sampleId) {
    if (!audio || !SAMPLE_BANK.some((sample) => sample.id === sampleId)) return;
    const owners = [];
    for (const [playerId, recorder] of audio.loops) {
      if (recorder.hasSample(sampleId)) owners.push(playerId);
    }
    if (!owners.length) return;
    rememberEdit(peerId, owners);
    for (const ownerId of owners) audio.loops.get(ownerId)?.clearSample(sampleId);
    markLoopDirty(...owners);
    refreshLoops();
    flushLoopPush();
    log(`${sampleLabel(sampleId)} hits cleared`, 'loop');
  }

  const samplerUi = createSampleGrid(el.sampler, {
    editMode: () => state.samplerEdit,
    params: (id) => state.sampleParams[id],
    onHit: (id, meta) => fireSample('host', id, { lagMs: meta?.lagMs }),
    onRelease: (id, meta) => {
      audio?.sampler.releasePad(id, undefined, { owner: 'host' });
      // The gate's 'up' lands at the real release spot — not the grid.
      if (recorderFor('host')?.captureRelease(id, meta?.lagMs)) refreshLoops(true);
    },
    onSolo: (held) => setSampleSolo('host', held),
    onTune: (id, next, phase) => applySampleTune('host', id, next, phase),
    onErase: (id) => eraseSampleHits('host', id),
    // Picking a sample for the panel plays it once — the tap doubles as an
    // audition so the edited sound is always heard.
    onSelect: (id) => fireSample('host', id, { record: false }),
    // Done keeps the committed params and leaves the edit layer.
    onDone: () => {
      state.samplerEdit = '';
      samplerUi.releaseAll();
      syncModeChrome();
    },
    hasHits: (id) => sampleHasHits(id),
    panelHost: el.hostScreen,
  });

  /* ---------- Harmony, tempo, instruments, loop ---------- */

  function renderRootChips() {
    el.rootChips.replaceChildren();
    for (const note of NOTE_NAMES) {
      const chip = pressable(`chip${note === state.root ? ' is-picked' : ''}`);
      chip.dataset.root = note;
      chip.textContent = note;
      chip.addEventListener('click', () => setRoot(note));
      el.rootChips.append(chip);
    }
    el.rootName.textContent = state.root;
  }

  el.rootPrev.addEventListener('click', () => stepRoot(-1));
  el.rootNext.addEventListener('click', () => stepRoot(1));

  function selectInRow(row, attr, value, className = 'is-picked') {
    row?.querySelectorAll(`[data-${attr}]`).forEach((chip) => chip.classList.toggle(className, chip.dataset[attr] === value));
  }

  function paintChipFlags(chip, id) {
    chip.querySelector('.inst-flag--s')?.classList.toggle('is-on', Boolean(state.solo[id]));
    chip.querySelector('.inst-flag--m')?.classList.toggle('is-on', Boolean(state.mute[id]));
  }

  function paintInstruments(row, selected) {
    row?.querySelectorAll('[data-instrument]').forEach((chip) => {
      const id = chip.dataset.instrument;
      const spec = INSTRUMENTS.find((item) => item.id === id);
      chip.classList.add('has-swatch');
      chip.classList.toggle('is-on', id === selected);
      chip.style.setProperty('--chip', INSTRUMENT_COLORS[id] || '#e2b43a');
      paintIconButton(chip, id, spec?.label || id);
      // paintIconButton wipes children — the non-interactive S/M badges go back
      // on top so solo/mute state reads on every chip, selected or not.
      const flags = document.createElement('span');
      flags.className = 'inst-chip__flags';
      flags.setAttribute('aria-hidden', 'true');
      flags.innerHTML = '<i class="inst-flag inst-flag--s">S</i><i class="inst-flag inst-flag--m">M</i>';
      chip.append(flags);
      paintChipFlags(chip, id);
    });
    // Exactly one card shows at a time — the one whose instrument is picked.
    el.instCards?.querySelectorAll('.inst-card').forEach((card) => {
      const on = card.dataset.card === selected;
      card.classList.toggle('is-on', on);
      card.querySelector('[data-instrument]')?.classList.toggle('is-on', on);
    });
    syncPresetPick('bass');
    syncPresetPick('kalimba');
  }

  el.hostScreen.querySelector('#mode-row')?.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip?.dataset.mode) return;
    state.mode = chip.dataset.mode;
    audio?.synth.setMode(state.mode);
    syncModeChrome();
  });

  el.hostScreen.querySelector('#harmony-row').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    if (chip.dataset.scale) {
      state.scale = chip.dataset.scale;
      audio?.synth.setScale(state.scale);
      selectInRow(el.hostScreen.querySelector('#harmony-row'), 'scale', state.scale, 'is-picked');
      paintSecValues();
      syncScaleGrid();
      publishHarmony();
      if (!el.notesSheet.hidden) paintHostRoll();
      markDirty();
    }
  });

  /** Paint the carousel label; re-paint and re-center the open roll. */
  /** The roll shows every instrument plus one sampler lane view. */
  const ROLL_VIEWS = [...INSTRUMENT_IDS, SAMPLER_INSTRUMENT];

  function rollInstrument() {
    return state.rollView === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : state.instrument;
  }

  function paintRollInstrument() {
    const view = rollInstrument();
    // A view change always drops the select-and-move mode — a selection is
    // only meaningful on the rows it was made on.
    setSelectMode(false);
    if (view === SAMPLER_INSTRUMENT) {
      el.instName.style.setProperty('--chip', INSTRUMENT_COLORS.sampler || '#e2b43a');
      paintIconButton(el.instName, 'sampler', 'Samples');
    } else {
      const spec = INSTRUMENTS.find((item) => item.id === state.instrument);
      el.instName.style.setProperty('--chip', INSTRUMENT_COLORS[state.instrument] || '#e2b43a');
      paintIconButton(el.instName, state.instrument, spec?.label || state.instrument);
    }
    if (!el.notesSheet.hidden) {
      paintHostRoll();
      revealRoll();
    }
  }

  function pickInstrument(instrument) {
    // A switch never interrupts an open take: recording keeps rolling, held
    // fingers stay on the instrument they started on (padFingers pins it),
    // and the mode/pad selection stays where the user left it.
    state.instrument = normalizeInstrument(instrument);
    state.fxFor = state.instrument;
    // The roll follows the picked instrument — a pinned sampler view and a
    // group selection both belong to the old view.
    state.rollView = null;
    setSelectMode(false);
    clearPop?.close();
    paintInstruments(el.instruments, state.instrument);
    paintSecValues();
    if (!el.fxSheet.hidden) renderFxSliders();
    renderInstCtl();
    syncModeChrome();
    paintRollInstrument();
  }

  function cycleInstrument(direction) {
    const index = INSTRUMENT_IDS.indexOf(state.instrument);
    const next = INSTRUMENT_IDS[(index + direction + INSTRUMENT_IDS.length) % INSTRUMENT_IDS.length];
    pickInstrument(next);
  }

  function cycleRollInstrument(direction) {
    const index = ROLL_VIEWS.indexOf(rollInstrument());
    const next = ROLL_VIEWS[(index + direction + ROLL_VIEWS.length) % ROLL_VIEWS.length];
    if (next === SAMPLER_INSTRUMENT) {
      state.rollView = SAMPLER_INSTRUMENT;
      paintRollInstrument();
      return;
    }
    state.rollView = null;
    pickInstrument(next);
  }

  el.instruments.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-instrument]');
    if (chip) {
      pickInstrument(chip.dataset.instrument);
      return;
    }
    // The whole card is a pick target — taps in the padding between the chip
    // and S / M / More / Auto used to land on nothing. The inline controls
    // and their sliders keep their own gestures though.
    const card = event.target.closest('.inst-card');
    if (!card || event.target.closest('[data-mix], [data-fx-open], #btn-auto-bass, .btn, .inst-ctl, .fx-slider, input')) return;
    pickInstrument(card.dataset.card);
  });

  /**
   * The Auto roll: the detector reads every pitched instrument's harmony —
   * all looped strips plus whatever fingers hold right now — then one
   * groove is re-voiced over each bar's chord and written into the host
   * loop as ordinary bass notes. A re-tap swaps the previous roll out.
   */
  /* The module arrives on the first tap — a second tap while it is still
     loading must not start a parallel roll over a half-read harmony. */
  let autoBassModule = null;
  let autoBassLoading = false;
  async function rollAutoBass() {
    if (!audio) return;
    const inst = 'bass';
    const recorder = recorderFor('host');
    if (!recorder) return;
    if (!autoBassModule) {
      if (autoBassLoading) return;
      autoBassLoading = true;
      try {
        autoBassModule = await loadAutoBass();
      } finally {
        autoBassLoading = false;
      }
    }
    const { generateBassLine, loopChordSpans } = autoBassModule;
    const steps = recorder.loopSteps;
    const bundles = [...audio.loops].map(([player, r]) => ({ player, notes: r.notes(), steps: r.loopSteps }));
    const at = transportAbsoluteStep();
    // The detector hears what the mix hears: muted and soloed-out layers are skipped.
    const anySolo = MIX_VOICES.some((id) => state.solo[id]);
    const audible = new Set(INSTRUMENT_IDS.filter((id) => !state.mute[id] && (!anySolo || state.solo[id])));
    const spans = loopChordSpans(bundles, {
      steps,
      root: state.root,
      scale: state.scale,
      live: audio.synth.soundingNotes(),
      atStep: at >= 0 ? at : 0,
      audible,
    });
    const bassPreset = BASS_PRESET_IDS[bassPresetIndex(state.effects.bass?.preset ?? 0)];
    // Re-roll context: harmony path + live kit + tempo + key + bass timbre
    // and drum kit — any change rewinds the variant deck; a same-context
    // tap advances it.
    const drumsSig = TRACKS.map((t) => drumsPayload().grid[t.id]).join('');
    const contextKey = [
      state.root, state.scale, steps, state.drumSteps, state.bpm, drumsSig,
      inst, bassPreset, state.drumKit,
      spans.map((s) => `${s.from}:${s.chord.rootPc}`).join(','),
    ].join('|');
    const live = new Set(recorder.notes().map((note) => String(note.voiceId).split('@@')[0]));
    const autoLeft = [...state.autoIds.bass].filter((id) => live.has(id));
    if (contextKey !== state.autoContextKey.bass || autoLeft.length === 0) {
      // Fresh context (or the user cleared the line): the deck restarts.
      state.autoRollIdx.bass = 0;
      state.autoContextKey.bass = contextKey;
    }
    const line = generateBassLine({
      bars: Math.max(1, Math.round(steps / 16)),
      spans,
      bassHome: () => instrumentHomeMidi(state.root, state.octaves.bass),
      root: state.root,
      scale: state.scale,
      drums: { grid: state.grid, steps: state.drumSteps, bpm: state.bpm },
      rollIndex: state.autoRollIdx.bass,
      instrument: inst,
      bassPreset,
      drumKit: state.drumKit,
    });
    // The target must sound — lift its mute.
    const targetWasMuted = state.mute[inst];
    if (targetWasMuted) {
      state.mute[inst] = false;
      paintMixFlags();
      applyMix();
      markDirty();
    }
    // The roll REPLACES the bass layer: every bass note on every recorder
    // (host's auto strips, hand-drawn host notes, guest bass) leaves under
    // one undo step, then the new line lands.
    const affected = [];
    const removedIds = [];
    for (const [peerId, r] of audio.loops) {
      // notes() can split a wrapped voice into `base@@step` segments —
      // dedupe to the base id so removeNote drops the whole voice.
      const bassIds = [
        ...new Set(
          r.notes()
            .filter((note) => storedInstrument(note.instrument) === inst)
            .map((note) => String(note.voiceId).split('@@')[0]),
        ),
      ];
      if (bassIds.length) {
        affected.push(peerId);
        removedIds.push(...bassIds.map((id) => ({ peerId, id })));
      }
    }
    rememberEdit('host', affected.length ? affected : ['host']);
    for (const { peerId, id } of removedIds) audio.loops.get(peerId)?.removeNote(id);
    const manualWiped = removedIds.some(({ id }) => !state.autoIds.bass.has(id));
    state.autoIds.bass.clear();
    const ids = line.map((event) =>
      recorder.addNote({
        step: event.step,
        x: event.x,
        y: event.y,
        instrument: inst,
        mode: 'single',
        degree: event.degree,
        duration: event.duration,
      }),
    );
    for (const id of ids) state.autoIds.bass.add(id);
    state.autoRollIdx.bass += 1;
    ensureTransport();
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    if (manualWiped) {
      showLiteToast('Bass replaced', {
        label: 'Undo',
        onTap: () => undoOwn('host'),
      });
    }
    // The caption is the detector's readout: the heard progression in
    // order — that is exactly what the generator was voicing against —
    // plus the kit's detected style, the bass timbre, and which deck
    // variant just rolled.
    const meta = line.meta ?? { style: 'free', variant: 'classic' };
    const heard = [];
    for (const span of spans) {
      if (heard.at(-1) !== span.chord.name) heard.push(span.chord.name);
    }
    setLabel(`${heard.join(' → ')} · ${meta.style} · ${bassPreset} · ${meta.variant}`);
    log(`auto bass rolled ${line.length} notes over ${heard.join(' → ')} (${meta.style} · ${bassPreset} · ${meta.variant}) — tap to re-roll`, inst);
  }

  el.autoBass?.addEventListener('click', () => rollAutoBass());

  /* Section headers toggle; carousel arrows and card MORE live outside the
     heads so they never fight the collapse toggle. Heads are plain divs so
     a touch drag still scrolls the page. */
  el.hostScreen.addEventListener('click', (event) => {
    const head = event.target.closest('.tool-sec__head');
    // Controls inside a head (Edit notes) act for themselves, never toggle.
    if (head && el.hostScreen.contains(head) && !event.target.closest('button, [role="button"], input, select, a')) {
      const section = head.closest('.tool-sec');
      const open = section.classList.toggle('is-open');
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    const cycle = event.target.closest('[data-inst-cycle]');
    if (cycle) {
      cycleInstrument(Number(cycle.dataset.instCycle) || 1);
      return;
    }
    const more = event.target.closest('[data-more]');
    if (more) openFxSheet(more.dataset.more);
  });

  el.hostScreen.addEventListener('keydown', (event) => {
    const head = event.target.closest('.tool-sec__head');
    if (!head || event.target !== head || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    head.click();
  });

  /* Landscape phone: the topbar is hidden by CSS, so Play and Back move
     into the play-bar (Play lands between the mode chips and Rec).
     Rotating back moves the buttons home. */
  const landscapeMq = matchMedia('(orientation: landscape) and (max-height: 560px) and (pointer: coarse)');
  const backButton = el.topbar?.querySelector('[data-action="back"]');
  const helpButton = el.topbar?.querySelector('[data-action="help"]');
  const chromeHomes = [el.transport, backButton, helpButton]
    .filter(Boolean)
    .map((node) => ({ node, parent: node.parentNode, next: node.nextSibling }));

  function placeLandscapeChrome() {
    if (!el.playBar || !el.transport) return;
    if (landscapeMq.matches) {
      el.playBar.insertBefore(el.transport, el.loop ?? null);
      if (backButton) el.playBar.insertBefore(backButton, el.playBar.firstChild);
      // '?' rides along — the topbar is gone, help must stay reachable.
      if (helpButton) el.playBar.insertBefore(helpButton, backButton?.nextSibling ?? el.playBar.firstChild);
    } else {
      for (const { node, parent, next } of chromeHomes) parent.insertBefore(node, next);
    }
    // The CSS flips .inst-ctl ↔ More on the same media query — re-render so
    // a half-finished slider drag can't leave stale rows behind the flip.
    renderInstCtl();
  }

  placeLandscapeChrome();
  landscapeMq.addEventListener('change', placeLandscapeChrome);

  /** The tempo on screen — the live preview while scrubbing, else the commit. */
  function displayBpm() {
    return previewBpmValue ?? state.bpm;
  }

  const clampBpm = (value) => Math.min(200, Math.max(40, Number(value) || 0));

  function paintTempoChrome() {
    const bpm = displayBpm();
    const text = `${bpm} BPM`;
    el.hostScreen.querySelectorAll('[data-group="bpm"] .tempo-pill__value').forEach((node) => {
      if (node.textContent !== text) node.textContent = text;
    });
    // Range and readout follow the committed tempo even while the sheet is
    // closed — the early return used to leave them stale after a hint Set.
    if (el.tempoValue) el.tempoValue.textContent = text;
    if (el.tempoRange && tempoRangeDrag !== el.tempoRange && document.activeElement !== el.tempoRange) {
      el.tempoRange.value = String(bpm);
    }
    if (!el.tempoSheet || el.tempoSheet.hidden) return;
    // Musical half/double-time only: ÷2 goes quiet below 80, ×2 above 100 —
    // no lopsided clamped jumps like 120 × 2 → 200.
    setControlEnabled(el.tempoHalve, Math.round(bpm / 2) >= 40);
    setControlEnabled(el.tempoDouble, Math.round(bpm * 2) <= 200);
    el.tempoPresets?.querySelectorAll('[data-tempo]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.tempo) === bpm);
    });
  }

  /**
   * Two-phase tempo. While a pill hold or the sheet slider scrubs, the
   * transport ramps toward the preview (≤14 Hz), the digits follow every
   * tick and guests ride a light volatile pulse (≤10 Hz) — state.bpm, the
   * harmony snapshot, masterFx and the sampler's stretch tables only move
   * when the gesture commits.
   */
  const tempoHint = createTempoHint(el.tempoHint, {
    onSet: (bpm) => commitSharedBpm(bpm),
  });

  function previewSharedBpm(bpm) {
    const next = clampBpm(bpm);
    if (!next) return;
    tempoHint.hide(); // any BPM change — scrub, step or wire — retires the offer
    previewBpmValue = next;
    paintTempoChrome();
    const now = performance.now();
    const dueIn = now - previewRampAt >= 70 ? 0 : 70 - (now - previewRampAt);
    if (!dueIn) {
      previewRampAt = now;
      audio?.engine.previewBpm(next);
    } else if (!previewRampTimer) {
      previewRampTimer = setTimeout(() => {
        previewRampTimer = 0;
        previewRampAt = performance.now();
        audio?.engine.previewBpm(previewBpmValue);
      }, dueIn);
    }
    // The beat CSS follows the preview too — syncPadPulse dedupes writes.
    syncPadPulse(Boolean(audio?.engine.transportRunning), transportAbsoluteStep());
    if (now - previewPulseAt >= 100) {
      previewPulseAt = now;
      pulseNow(false);
    }
  }

  function commitSharedBpm(bpm) {
    const next = Math.round(clampBpm(bpm));
    if (!next) return;
    tempoHint.hide();
    previewBpmValue = null;
    clearTimeout(previewRampTimer);
    previewRampTimer = 0;
    if (next === state.bpm) {
      // Landed back on the committed tempo — pull the in-flight preview ramp
      // home instead of re-running masterFx (a held stutter re-grabs there).
      // Still publish: a guest's commit waits on the state echo to settle.
      audio?.engine.previewBpm(next);
      paintTempoChrome();
      publishHarmony();
      return;
    }
    state.bpm = next;
    audio?.engine.setBpm(next);
    syncSamplerBpm();
    paintTempoChrome();
    syncPadPulse(Boolean(audio?.engine.transportRunning), transportAbsoluteStep(), { retune: true });
    publishHarmony();
    pulseNow(true);
    markDirty();
  }

  el.hostScreen.querySelectorAll('[data-group="bpm"]').forEach((row) => {
    row.querySelectorAll('[data-bpm-step]').forEach((button) => {
      const dir = Number(button.dataset.bpmStep) >= 0 ? 1 : -1;
      bindHoldRepeat(button, {
        onTap: () => commitSharedBpm(displayBpm() + dir),
        onStep: (size) => {
          // Accelerated holds snap to the next multiple of 5 on the way.
          const now = displayBpm();
          const next =
            size > 1 ? (dir > 0 ? Math.floor(now / 5) * 5 + 5 : Math.ceil(now / 5) * 5 - 5) : now + dir;
          previewSharedBpm(next);
        },
        onEnd: () => commitSharedBpm(displayBpm()),
      });
    });
  });
  el.hostScreen.querySelectorAll('[data-tempo-open]').forEach((button) => {
    button.addEventListener('click', () => openTempoSheet());
  });

  const tapTempo = createTapTempo({
    // Two taps are only a guess — show it, but keep the engine untouched.
    onPreview: (bpm) => {
      previewBpmValue = bpm;
      paintTempoChrome();
    },
    onApply: (bpm) => previewSharedBpm(bpm),
    onCommit: (bpm) => commitSharedBpm(bpm),
    onCancel: () => {
      previewBpmValue = null;
      audio?.engine.previewBpm(state.bpm);
      paintTempoChrome();
    },
  });

  function openTempoSheet() {
    if (!el.tempoSheet) return;
    el.tempoSheet.hidden = false;
    paintTempoChrome();
  }

  function closeTempoSheet() {
    if (!el.tempoSheet || el.tempoSheet.hidden) return;
    el.tempoSheet.hidden = true;
    tapTempo.flush();
    // A slider scrub previews into the engine but only commits on release —
    // leaving the sheet mid-gesture still commits it.
    if (previewBpmValue != null) commitSharedBpm(previewBpmValue);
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
      tempoRangeDrag = el.tempoRange;
    });
    el.tempoRange?.addEventListener('touchstart', () => {
      tempoRangeDrag = el.tempoRange;
    }, { passive: true });
    el.tempoRange?.addEventListener('input', () => previewSharedBpm(Number(el.tempoRange.value)));
    const commitRange = () => {
      tempoRangeDrag = null;
      commitSharedBpm(Number(el.tempoRange.value));
    };
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'change']) {
      el.tempoRange?.addEventListener(type, commitRange);
    }
    el.tempoHalve?.addEventListener('click', () => commitSharedBpm(Math.round(displayBpm() / 2)));
    el.tempoDouble?.addEventListener('click', () => commitSharedBpm(Math.round(displayBpm() * 2)));
    el.tempoPresets?.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-tempo]');
      if (chip) commitSharedBpm(Number(chip.dataset.tempo));
    });
    // TAP TEMPO samples on pointerdown; the click path stays for the keyboard
    // (Enter/Space synthesizes a click with no fresh pointerdown behind it).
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

  /* The Key & Scale sheet hosts the chips that used to live in #sec-harmony —
     same live controls, reached from the [ C Maj ] segment on the ctrl-bar. */
  function openKeySheet() {
    if (!el.keySheet) return;
    el.keySheet.hidden = false;
    syncPadPaused();
  }

  function closeKeySheet() {
    if (!el.keySheet || el.keySheet.hidden) return;
    el.keySheet.hidden = true;
    syncPadPaused();
  }

  el.keyOpen?.addEventListener('click', openKeySheet);
  el.keyClose?.addEventListener('click', closeKeySheet);
  el.keySheet?.addEventListener('click', (event) => {
    if (event.target === el.keySheet) closeKeySheet();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeKeySheet();
  });

  function ensureTransport() {
    if (!audio || audio.engine.transportRunning) return;
    audio.engine.startTransport();
    paintTransport(true);
    pulseNow(true);
  }

  function recorderFor(playerId) {
    if (!audio || !playerId) return null;
    let recorder = audio.loops.get(playerId);
    if (!recorder) {
      recorder = new PerformanceRecorder(audio.engine, audio.synth, {
        playerId,
        sampler: audio.sampler,
        loopSteps: state.noteSteps,
        // Every completed take is its own undo step: the callback hands the
        // loop as it was just before that take's first note-on.
        onTake: (events) => {
          pushEdit(playerId, [{ playerId, events }]);
        },
      });
      // The host recorder inherits the host's own snap pick; guests' snap
      // arrives privately through {snapSteps} and lands only on theirs.
      if (playerId === 'host') recorder.setSnapSteps(state.snapSteps);
      audio.loops.set(playerId, recorder);
    }
    return recorder;
  }

  function setHostRecording(next) {
    const recorder = recorderFor('host');
    if (!recorder) return;
    markLoopDirty('host');
    if (next) {
      ensureTransport();
      recorder.start();
      paintRecButton();
      log('recording into the loop from the next bar', 'loop');
    } else {
      recorder.stop();
      paintRecButton();
      refreshLoops();
      flushLoopPush();
      log(`${recorder.length} events`, 'loop');
    }
  }

  el.loop.addEventListener('click', () => {
    if (!audio) {
      showLiteToast('start sound first');
      return;
    }
    setHostRecording(!recorderFor('host').isRecording);
  });

  /** Popover row 2 — every instrument in your loop, one undo entry. */
  function clearOwnLoop() {
    if (!audio) return;
    const targets = snapshotOf(['host']);
    if (targets.some((target) => target.events?.length)) pushEdit('host', targets);
    recorderFor('host').clear();
    state.autoIds.bass.clear();
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    log('your loop cleared', 'loop');
  }

  function clearAllLoops() {
    if (!audio) return;
    const targets = snapshotOf(audio.loops.keys());
    // Clearing an already-empty loop would push a dead entry the next undo
    // silently eats — only record a clear that actually removed notes.
    if (targets.some((target) => target.events?.length)) pushEdit('host', targets);
    for (const recorder of audio.loops.values()) recorder.clear();
    state.autoIds.bass.clear();
    markAllLoopsDirty();
    refreshLoops();
    flushLoopPush();
    log('all loops cleared', 'loop');
  }

  /** Popover row 1 and the editor's 'clear inst' share one path: own loop,
   * one instrument, one undo entry. A bass wipe also rewinds the auto-bass
   * deck so the next roll deals from the top. */
  function clearOwnInstrument(instrument) {
    if (!audio) return;
    const inst = storedInstrument(instrument);
    const recorder = recorderFor('host');
    if (!recorder?.notes().some((note) => storedInstrument(note.instrument) === inst)) return;
    rememberEdit('host', ['host']);
    recorder.clearInstrument(inst);
    if (inst === 'bass') {
      state.autoRollIdx.bass = 0;
      state.autoIds.bass.clear();
    }
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    log(`cleared ${inst} from your loop`, 'loop');
  }

  /** Trash is dead while nothing is recorded anywhere — there is no scope
   * the popover could offer that would change anything. */
  function syncClearEnabled() {
    let total = 0;
    for (const recorder of audio?.loops.values() ?? []) total += recorder.notes().length;
    setControlEnabled(el.loopClear, Boolean(audio) && total > 0);
  }

  function clearTargetLabel(instrument) {
    if (instrument === SAMPLER_INSTRUMENT) return 'Sampler';
    return INSTRUMENTS.find((item) => item.id === instrument)?.label ?? instrument;
  }

  /** Tap opens the scoped-clear menu anchored under the button; the rows
   * decide scope — a stray tap can't wipe the whole jam. */
  let clearPop = null;
  function openHostClearPopover() {
    const target = state.padMode === 'sampler' ? SAMPLER_INSTRUMENT : normalizeInstrument(state.instrument);
    const counts = new Map();
    for (const note of audio?.loops.get('host')?.notes() ?? []) {
      const inst = storedInstrument(note.instrument);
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
            action: () => clearOwnInstrument(target),
          }
        : { id: 'inst', disabled: true, label: `No ${clearTargetLabel(target)} notes` },
    );
    const distinct = [...counts.keys()];
    if (distinct.length > 1 || (distinct.length === 1 && distinct[0] !== target)) {
      rows.push({
        id: 'loop',
        label: 'Clear my loop',
        summary: distinct.map(clearTargetLabel).join(' · '),
        action: clearOwnLoop,
      });
    }
    const othersPresent =
      state.peers.size > 0 ||
      [...(audio?.loops.entries() ?? [])].some(([id, recorder]) => id !== 'host' && recorder.notes().length > 0);
    if (othersPresent) {
      rows.push({ id: 'all', danger: true, label: 'Hold: Clear all', hold: clearAllLoops });
    }
    clearPop = openClearPopover(el.loopClear, { mount: el.hostScreen, rows });
  }
  el.loopClear.addEventListener('click', () => {
    if (!audio || el.loopClear.getAttribute('aria-disabled') === 'true') return;
    if (clearPop?.isOpen) clearPop.close();
    else openHostClearPopover();
  });

  /* The docked 1D rhythm strip replaces the old ‹ Last ▾ › capsule: the
     pad's recorded loop renders as draggable time clusters directly above
     the pad; the snap-grid row lives in the Edit notes sheet. */
  const strip = createRhythmStrip(el.pad.parentElement, {
    hardLite: () => Boolean(lite?.coarseTouch),
    onShift: (ids, delta, tag) => applyClusterShift('host', ids, delta, tag),
    onResize: (ids, duration, tag) => applyClusterResize('host', ids, duration, tag),
    onRemove: (ids) => applyClusterRemove('host', ids),
  });

  /** FX pad mode chips — the same 48px slot the rhythm strip owns; on Lite a
   * 4px playhead takes the slot instead so the pad keeps its full height. */
  const fxModes = document.createElement('div');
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
  const fxPlayhead = document.createElement('div');
  fxPlayhead.className = 'fx-playhead';
  fxPlayhead.hidden = true;
  const fxCarrier = document.createElement('i');
  fxCarrier.className = 'fx-playhead__carrier';
  fxPlayhead.appendChild(fxCarrier);
  el.pad.before(fxPlayhead);
  let fxCarrierState = { running: false, seconds: 1, steps: 16, anchorStep: 0, anchorAt: 0 };

  function syncFxModeChips() {
    fxModes.querySelectorAll('.fx-mode').forEach((chip) => {
      chip.classList.toggle('is-picked', chip.dataset.fxmode === state.masterFx.mode);
    });
  }

  function setFxMode(mode) {
    const next = FX_MODES.includes(mode) ? mode : 'roll';
    if (next === state.masterFx.mode) return;
    fxFingers.clear();
    audio?.engine.masterFx?.setMode(next);
    state.masterFx.mode = next;
    state.masterFx.cutoff = 0;
    state.masterFx.hipass = 0;
    state.masterFx.grit = 0;
    state.masterFx.wahSweep = 0;
    state.masterFx.dub = 0;
    state.masterFx.hold = false;
    if (masterHolder === 'host') masterHolder = null;
    renderer.setFxMode(next);
    applyPadTuning(state.padMode);
    syncFxModeChips();
    setLabel('—');
    queuePatch({ masterFx: { mode: next, cutoff: 0, hipass: 0, grit: 0, wahSweep: 0, dub: 0, hold: false, liteFx: effLite() } });
  }

  /** The Lite playhead rides the same carrier math as the rhythm strip —
   * retuned only on start/stop, tempo, steps, or >45ms drift. Under
   * `drivePos` the phase write is Animation.currentTime — a seek, not a
   * restart — so the sweep keeps pacing while the anchor is exact. */
  function tickFxPlayhead({ step, running, beatSeconds, steps, frac = 0, drivePos = null }) {
    if (fxPlayhead.hidden) return;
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
        return;
      }
      const at = step + frac;
      const implied = fxCarrierState.anchorStep + (now - fxCarrierState.anchorAt) / stepMs;
      const drift = Math.abs(implied - at) * stepMs;
      if (!fxCarrierState.running || fxCarrierState.seconds !== loopS || fxCarrierState.steps !== n || drift > 45) {
        fxCarrierState = { running: true, seconds: loopS, steps: n, anchorStep: at, anchorAt: now };
        fxPlayhead.classList.remove('is-driven');
        fxCarrier.style.transform = '';
        fxPlayhead.style.setProperty('--loop-seconds', `${loopS}s`);
        fxPlayhead.classList.add('is-running');
        applyFxPhase(at, true);
      }
    } else if (fxCarrierState.running) {
      fxCarrierState = { ...fxCarrierState, running: false };
      fxPlayhead.classList.remove('is-running', 'is-driven');
      fxCarrier.style.transform = `translateX(${((step % n) / n - 1) * 100}%)`;
    }
  }

  /** The strip paints every recorder's notes for the current instrument —
   * host + parked 'saved:N' layers editable, live 'peer:*' loops visible but
   * read-only so the host can't yank a guest's notes mid-take. */
  function syncStrip() {
    const mode = state.padMode;
    const instrument = mode === 'sampler' ? SAMPLER_INSTRUMENT : normalizeInstrument(state.instrument);
    const notes = [];
    const live = [];
    if (mode !== 'fx' && audio) {
      for (const recorder of audio.loops.values()) {
        for (const note of recorder.notes()) {
          if (storedInstrument(note.instrument) !== instrument) continue;
          notes.push({ ...note, owner: recorder.playerId });
        }
        for (const take of recorder.openTakes()) {
          if (storedInstrument(take.instrument) !== instrument) continue;
          live.push({ ...take, owner: recorder.playerId });
        }
      }
    }
    const pos = posNowSteps();
    strip.setData({
      notes,
      steps: state.noteSteps,
      mode,
      instrument,
      canEdit: (note) => note.owner === 'host' || String(note.owner).startsWith('saved:'),
      live,
      liveClock: {
        posNow: pos != null && Number.isFinite(pos) ? pos : null,
        stepMs: (beatSeconds() / 4) * 1000,
        running: Boolean(audio?.engine?.transportRunning),
      },
    });
    syncSnapRow();
  }

  /** The Snap row's state: the button idles at 1/16 (every step is already
   *  on that grid) and arms once a coarser grid has layer notes to move. */
  function syncSnapRow() {
    const instrument = normalizeInstrument(state.instrument);
    const armed =
      state.audioReady && state.snapSteps > 1 && Boolean(recorderFor('host')?.hasNotesFor(instrument));
    setControlEnabled(el.snapApply, armed);
    el.snapApply.textContent = `Snap 1/${16 / state.snapSteps}`;
    el.snapApply.setAttribute(
      'aria-label',
      `Snap the ${clearTargetLabel(instrument)} layer to 1/${16 / state.snapSteps}`,
    );
    syncSnapChips();
  }

  /** The stage-bar chips and the tempo sheet's "Rec Snap" chips are one
   *  pick — every [data-snap] in the screen mirrors state.snapSteps. */
  function syncSnapChips() {
    el.hostScreen.querySelectorAll('[data-snap]').forEach((chip) => {
      chip.classList.toggle('is-on', Number(chip.dataset.snap) === state.snapSteps);
    });
  }

  function setSnapSteps(steps) {
    const n = Math.round(Number(steps));
    state.snapSteps = n === 2 || n === 4 ? n : 1;
    snapByPlayer.set('host', state.snapSteps);
    recorderFor('host')?.setSnapSteps(state.snapSteps);
    syncSnapRow();
  }

  /** Snap is its own undo step — and no entry at all when nothing moved. */
  function applySnap(peerId, scope, instrument, snapSteps) {
    const recorder = recorderFor(peerId);
    if (!recorder) return;
    const n = Math.round(Number(snapSteps));
    if (n !== 2 && n !== 4) return;
    const inst = instrument === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : namedInstrument(instrument);
    if (scope !== 'last' && !(scope === 'layer' && inst)) return;
    const snapshot = snapshotOf([peerId]);
    const shapeBefore = peerId === 'host' ? autoNoteShape() : null;
    if (!recorder.snapToGrid(n, { scope, instrument: inst })) return;
    if (shapeBefore) adoptChangedAutoNotes(shapeBefore);
    pushEdit(peerId, snapshot);
    markLoopDirty(peerId);
    refreshLoops();
    flushLoopPush();
    log(`snapped ${scope === 'last' ? 'last take' : `${clearTargetLabel(inst)} layer`} to 1/${16 / n}`, 'loop');
  }

  /**
   * Cluster ops act on the editor's own recorder — the host additionally
   * reaches parked 'saved:N' layers, so a cluster mixing host + saved voices
   * moves atomically under one undo entry. A guest can never shift, resize,
   * or remove another peer's (or the host's) voices: the recorder-level
   * filters simply drop foreign ids, and the strip marks peer:* read-only.
   */
  function stripOwners(editorId) {
    if (!audio) return [];
    if (editorId === 'host') {
      return [...audio.loops.keys()].filter((id) => id === 'host' || id.startsWith('saved:'));
    }
    return [editorId];
  }

  const CLUSTER_MERGE_MS = 8000; // live drags fold every crossing into one undo entry
  function mergeClusterEdit(editorId, snapshot, key) {
    const now = performance.now();
    const top = ownPast.get(editorId)?.at(-1);
    if (top && top.mergeKey === key && now < top.mergeUntil) {
      top.mergeUntil = now + CLUSTER_MERGE_MS;
    } else {
      const entry = pushEdit(editorId, snapshot);
      entry.mergeKey = key;
      entry.mergeUntil = now + CLUSTER_MERGE_MS;
    }
  }

  function applyClusterShift(editorId, voiceIds, delta, dragTag) {
    const steps = Math.max(-64, Math.min(64, Math.round(Number(delta) || 0)));
    const ids = (Array.isArray(voiceIds) ? voiceIds : []).slice(0, 128).map(String);
    const owners = stripOwners(editorId).map((id) => recorderFor(id)).filter(Boolean);
    if (!owners.length || !steps || !ids.length) return;
    const owned = new Set(owners.map((r) => r.playerId));
    const snapshot = snapshotOf(owners.map((r) => r.playerId));
    let moved = false;
    for (const recorder of owners) moved = recorder.shiftVoices(ids, steps) || moved;
    if (!moved) return;
    // Only notes the editor actually owns can be adopted — a guest can't
    // strip auto status off the host's strips without moving them.
    adoptAutoIds(ids.filter((id) => owned.has(ownerOfVoice(id))));
    mergeClusterEdit(editorId, snapshot, `cluster|${editorId}|${dragTag || ids.join(',')}`);
    for (const recorder of owners) markLoopDirty(recorder.playerId);
    refreshLoops();
  }

  function applyClusterResize(editorId, voiceIds, duration, dragTag) {
    const span = Math.round(Number(duration) || 0);
    const ids = (Array.isArray(voiceIds) ? voiceIds : []).slice(0, 128).map(String);
    const owners = stripOwners(editorId).map((id) => recorderFor(id)).filter(Boolean);
    if (!owners.length || span < 1 || span > state.noteSteps - 1 || !ids.length) return;
    const owned = new Set(owners.map((r) => r.playerId));
    const snapshot = snapshotOf(owners.map((r) => r.playerId));
    let moved = false;
    for (const recorder of owners) moved = recorder.resizeVoices(ids, span) || moved;
    if (!moved) return;
    adoptAutoIds(ids.filter((id) => owned.has(ownerOfVoice(id))));
    mergeClusterEdit(editorId, snapshot, `cluster|${editorId}|${dragTag || ids.join(',')}`);
    for (const recorder of owners) markLoopDirty(recorder.playerId);
    refreshLoops();
  }

  function applyClusterRemove(editorId, voiceIds) {
    const ids = (Array.isArray(voiceIds) ? voiceIds : []).slice(0, 128).map(String);
    const owners = stripOwners(editorId).map((id) => recorderFor(id)).filter(Boolean);
    if (!owners.length || !ids.length) return;
    const owned = new Set(owners.map((r) => r.playerId));
    const snapshot = snapshotOf(owners.map((r) => r.playerId));
    let moved = false;
    for (const recorder of owners) moved = recorder.removeVoices(ids) || moved;
    if (!moved) return;
    adoptAutoIds(ids.filter((id) => owned.has(ownerOfVoice(id))));
    pushEdit(editorId, snapshot);
    for (const recorder of owners) markLoopDirty(recorder.playerId);
    refreshLoops();
    flushLoopPush();
    log(`deleted a ${ids.length}-note cluster`, 'loop');
  }

  el.snapApply.addEventListener('click', () => {
    const instrument = normalizeInstrument(state.instrument);
    if (recorderFor('host')?.hasNotesFor(instrument)) {
      applySnap('host', 'layer', instrument, state.snapSteps);
    }
  });

  // Snap chips live in two places — the Edit-notes stage bar and the tempo
  // sheet — one delegated handler keeps both in sync.
  el.hostScreen.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-snap]');
    if (chip && el.hostScreen.contains(chip)) setSnapSteps(chip.dataset.snap);
  });

  // Top-bar ↶/↷ follow the single chronological history — notes AND drums.
  el.loopUndo.addEventListener('click', () => {
    if (undoAll('host')) log('change undone', 'loop');
    syncHostHistory();
  });
  el.loopRedo.addEventListener('click', () => {
    if (redoAll('host')) log('change redone', 'loop');
    syncHostHistory();
  });
  // Local drum-history buttons live on the drums sheet stage: drums entries
  // only — notes written after the bit stay untouched.
  el.drumSheetUndo?.addEventListener('click', () => {
    if (undoDrums()) log('drums undone', 'drums');
    syncHostHistory();
  });
  el.drumSheetRedo?.addEventListener('click', () => {
    if (redoDrums()) log('drums redone', 'drums');
    syncHostHistory();
  });
  for (const b of [el.drumClear, el.drumSheetClear]) {
    b?.addEventListener('click', () => {
      clearDrums();
      log('drums cleared', 'drums');
    });
  }
  // Ctrl+Z / Ctrl+Shift+Z (or Ctrl+Y) — matched on e.code so every keyboard
  // layout lands (RU Ctrl+Я too). The drums sheet reroutes to drum history;
  // everywhere else it's the shared chronological stack.
  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);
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
      (tag === 'INPUT' && TEXT_INPUT_TYPES.has(target.type ?? 'text'))
    ) {
      return;
    }
    const drumsOpen = !el.drumsSheet.hidden;
    if (code === 'KeyZ' && !event.shiftKey) {
      event.preventDefault();
      if (drumsOpen ? undoDrums() : undoAll('host')) log('change undone', 'loop');
    } else if ((code === 'KeyZ' && event.shiftKey) || (code === 'KeyY' && !event.shiftKey)) {
      event.preventDefault();
      if (drumsOpen ? redoDrums() : redoAll('host')) log('change redone', 'loop');
    } else {
      return;
    }
    syncHostHistory();
  });

  /* Note-roll keyboard editing — scoped to the open notes sheet. Delete and
     the arrows act on the current selection; Escape peels the selection off
     first, then closes the sheet. Modifier chords stay with the undo/redo
     handler above. */
  document.addEventListener('keydown', (event) => {
    if (el.notesSheet.hidden) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    const target = event.target;
    const tag = target?.tagName;
    if (
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target?.isContentEditable ||
      (tag === 'INPUT' && TEXT_INPUT_TYPES.has(target.type ?? 'text'))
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
      const removed = deleteRollNotes(selected);
      if (!removed) return;
      selectRollNotes(el.noteTape, []);
      log(`${removed} note${removed > 1 ? 's' : ''} removed from the loop`, 'loop');
      showDeleteToast(removed);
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
        shiftSelectedOctave(code === 'ArrowUp' ? 1 : -1);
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
      // Left/Right nudges by the sheet's own snap step — a partial hang over
      // the edge is rejected whole, like a drag.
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
    if (changes.length) moveSharedGroup('host', changes);
  });
  bindHistoryPreview(el.loopUndo, () => (globalPast.at(-1)?.kind === 'notes' ? globalPast.at(-1) : null));
  bindHistoryPreview(el.loopRedo, () => (globalFuture.at(-1)?.kind === 'notes' ? globalFuture.at(-1) : null));
  bindHistoryPreview(el.noteUndo, () => (ownPast.get('host')?.at(-1)?.kind === 'notes' ? ownPast.get('host').at(-1) : null));
  bindHistoryPreview(el.noteUndoAll, () => (globalPast.at(-1)?.kind === 'notes' ? globalPast.at(-1) : null));
  bindHistoryPreview(el.noteRedo, () => ownFuture.get('host')?.at(-1));

  function rollFocusMidi() {
    const instrument = normalizeInstrument(state.instrument);
    const octave = state.octaves[instrument] ?? defaultOctaves()[instrument];
    return instrumentHomeMidi(state.root, octave);
  }

  /** Rows painted for the viewed instrument — the reveal keeps them out of
   * the sticky ruler's dead band, not just the focus row. */
  function ownKeepMidis() {
    const view = rollInstrument();
    const out = [];
    const rec = recorderFor('host');
    if (!rec) return out;
    if (view === SAMPLER_INSTRUMENT) {
      for (const note of rec.notes()) {
        if (note.instrument !== SAMPLER_INSTRUMENT) continue;
        const index = SAMPLE_BANK.findIndex((lane) => lane.id === note.sample);
        if (index >= 0) out.push(index);
      }
      return out;
    }
    for (const note of rec.notes()) {
      if (note.instrument !== view) continue;
      for (const midi of pitchesFor(note) || []) out.push(midi);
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

  /** Delete several strips as one undoable edit — a single pre-delete
   * snapshot of every touched recorder, so one Undo restores the lot. */
  function deleteRollNotes(voiceIds) {
    if (!audio || !voiceIds?.length) return 0;
    const owners = new Set();
    const hit = [];
    for (const voiceId of voiceIds) {
      const ownerId = ownerOfVoice(voiceId);
      if (ownerId == null) continue;
      owners.add(ownerId);
      hit.push([voiceId, ownerId]);
    }
    if (!hit.length) return 0;
    rememberEdit('host', [...owners]);
    adoptAutoIds(hit.map(([id]) => id));
    for (const [voiceId, ownerId] of hit) audio.loops.get(ownerId)?.removeNote(voiceId);
    markLoopDirty(...owners);
    refreshLoops();
    return hit.length;
  }

  /** Octave nudge buttons are contextual — a selection in pitch view only —
   * and disabled when any member would clamp at the 0/127 edge (a partial
   * shift would flatten the chord). */
  function syncOctaveButtons() {
    const selection = el.noteTape.__selected || new Set();
    const show = selectMode && selection.size > 0 && !el.noteTape.__lanes;
    for (const btn of [el.noteOctaveDown, el.noteOctaveUp]) if (btn) btn.hidden = !show;
    if (!show) return;
    let downOk = true;
    let upOk = true;
    const rec = recorderFor('host');
    for (const voiceId of selection) {
      const note = rec?.notes().find((item) => item.voiceId === voiceId);
      if (!note || note.instrument === SAMPLER_INSTRUMENT) continue;
      const sounding = pitchesFor(note)[0];
      if (!Number.isFinite(sounding)) continue;
      if (sounding - 12 < 0) downOk = false;
      if (sounding + 12 > 127) upOk = false;
    }
    setControlEnabled(el.noteOctaveDown, downOk);
    setControlEnabled(el.noteOctaveUp, upOk);
  }

  /** ±8va goes through the shared move path so `choiceFor` re-derives the
   * degree-relative pitch — scales are octave-periodic, so the landing is
   * always in-scale and `midi` stays null (transposition keeps working). */
  function shiftSelectedOctave(direction) {
    const rec = recorderFor('host');
    if (!rec) return;
    const changes = [];
    for (const voiceId of el.noteTape.__selected || []) {
      const note = rec.notes().find((item) => item.voiceId === voiceId);
      if (!note || note.instrument === SAMPLER_INSTRUMENT) continue;
      const sounding = pitchesFor(note)[0];
      const midi = sounding + direction * 12;
      if (!Number.isFinite(sounding) || midi < 0 || midi > 127) return;
      changes.push({ voiceId, step: note.step, midi });
    }
    if (changes.length) moveSharedGroup('host', changes);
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

  function writePlacedNotes(recorder, { step, instrument, x, y, degree, midi, sample, duration }) {
    if (!recorder) return;
    recorder.addNote({
      step,
      x,
      y: Number.isFinite(Number(y)) ? Number(y) : 0.55,
      instrument,
      mode: 'single',
      degree,
      midi,
      sample,
      duration,
    });
  }

  function previewRoll(down, midi, pointerId, peerId = 'host', instrument = state.instrument) {
    const id = `preview:${peerId}:${pointerId ?? 0}`;
    if (!down) {
      previewHolds.delete(id);
      audio?.synth.release(id);
      return;
    }
    if (!audio?.synth || !Number.isFinite(Number(midi))) return;
    previewHolds.set(id, Number(midi));
    audio.synth.attack({
      id,
      x: 0.5,
      y: 0.62,
      instrument: normalizeInstrument(instrument),
      mode: 'single',
      midi,
    });
  }

  /**
   * Adoption: a strip the user moved, resized or erased by hand leaves the
   * auto pool — the next roll regenerates around it instead of under it.
   * Foreign or missing ids are a no-op (the pools only hold host ids).
   */
  function adoptAutoIds(voiceIds) {
    for (const id of voiceIds || []) {
      const key = String(id);
      state.autoIds.bass.delete(key);
    }
  }

  /** step:endStep signature of every live auto note — a before/after diff
   * catches edits whose id list isn't known up front (snap-to-grid). */
  function autoNoteShape() {
    const shape = new Map();
    const recorder = recorderFor('host');
    if (!recorder) return shape;
    const notes = new Map(recorder.notes().map((n) => [n.voiceId, n]));
    for (const inst of ['bass']) {
      for (const id of state.autoIds[inst]) {
        const note = notes.get(id);
        if (note) shape.set(id, `${note.step}:${note.endStep ?? note.step + 1}`);
      }
    }
    return shape;
  }

  function adoptChangedAutoNotes(before) {
    const recorder = recorderFor('host');
    const notes = new Map((recorder?.notes() ?? []).map((n) => [n.voiceId, n]));
    for (const [id, sig] of before) {
      const note = notes.get(id);
      if (!note || `${note.step}:${note.endStep ?? note.step + 1}` !== sig) adoptAutoIds([id]);
    }
  }

  /** Dragged strips can belong to any recorder — route each by voiceId. */
  function moveSharedGroup(editorId, changes) {
    if (!audio || !changes?.length) return;
    const jobs = [];
    const targets = new Set();
    for (const change of changes) {
      const ownerId = ownerOfVoice(change.voiceId);
      if (ownerId == null) continue;
      const recorder = audio.loops.get(ownerId);
      const note = recorder.notes().find((item) => item.voiceId === change.voiceId);
      if (!note) continue;
      targets.add(ownerId);
      jobs.push({ recorder, note, change });
    }
    if (!jobs.length) return;
    rememberEdit(editorId, [...targets]);
    markLoopDirty(...targets);
    adoptAutoIds(jobs.map(({ change }) => change.voiceId));
    for (const { recorder, note, change } of jobs) {
      // Sample strips move along the beat — and a vertical drag re-lanes the
      // hit onto another pad.
      if (note.instrument === SAMPLER_INSTRUMENT) {
        recorder.moveNote(change.voiceId, { step: change.step, sample: change.lane });
        continue;
      }
      const sounding = pitchesFor(note)[0];
      const prefer = change.midi > sounding ? 'up' : change.midi < sounding ? 'down' : undefined;
      const choice = choiceFor(change.midi, note, prefer);
      recorder.moveNote(change.voiceId, {
        step: change.step,
        x: choice.x,
        degree: choice.degree,
        // An in-scale landing stays scale-relative like a recorded take —
        // octave/key changes still reach it, a chord strip stays a chord.
        // An exact midi is kept only for a pitch no scale degree expresses.
        midi: choice.distance === 0 ? null : change.midi,
      });
    }
    refreshLoops();
  }

  /** New lengths for one or several strips — one gesture, one undo entry. */
  function resizeShared(editorId, changes) {
    if (!audio || !changes?.length) return;
    const jobs = [];
    const targets = new Set();
    for (const change of changes) {
      const ownerId = ownerOfVoice(change.voiceId);
      if (ownerId == null) continue;
      const recorder = audio.loops.get(ownerId);
      const note = recorder.notes().find((item) => item.voiceId === change.voiceId);
      if (!note) continue;
      targets.add(ownerId);
      jobs.push({ recorder, note, change });
    }
    if (!jobs.length) return;
    rememberEdit(editorId, [...targets]);
    markLoopDirty(...targets);
    adoptAutoIds(jobs.map(({ change }) => change.voiceId));
    for (const { recorder, note, change } of jobs) {
      recorder.moveNote(change.voiceId, {
        step: note.step,
        x: note.x,
        degree: note.degree,
        duration: change.duration,
      });
    }
    refreshLoops();
  }

  /**
   * Copy selected strips into the next bar(s) at the same in-bar position:
   * a selection spanning N bars repeats N bars ahead (phrase-duplicate).
   * When the next bars do not exist, the copy lands right after its
   * original — or wraps to the loop start if even that is full.
   * Returns the fresh voiceIds so the caller can light the copies.
   */
  function duplicateShared(editorId, voiceIds) {
    if (!audio || !voiceIds?.length) return null;
    const jobs = [];
    const targets = new Set();
    for (const voiceId of voiceIds) {
      const ownerId = ownerOfVoice(voiceId);
      if (ownerId == null) continue;
      const recorder = audio.loops.get(ownerId);
      const note = recorder.notes().find((item) => item.voiceId === voiceId);
      if (!note) continue;
      const steps = recorder.loopSteps;
      let duration = (note.endStep ?? note.step + 1) - note.step;
      if (duration <= 0) duration += steps;
      duration = Math.max(1, Math.min(steps, Math.round(duration)));
      targets.add(ownerId);
      jobs.push({ recorder, note, steps, duration });
    }
    if (!jobs.length) return null;
    // The selection's bar footprint decides how far ahead the copies go.
    let loBar = Infinity;
    let hiBar = -1;
    for (const { note, steps, duration } of jobs) {
      loBar = Math.min(loBar, Math.floor(note.step / 16));
      hiBar = Math.max(hiBar, Math.floor(Math.min(steps - 1, note.step + duration - 1) / 16));
    }
    const offset = (hiBar - loBar + 1) * 16;
    rememberEdit(editorId, [...targets]);
    markLoopDirty(...targets);
    const created = [];
    for (const { recorder, note, steps, duration } of jobs) {
      let step = note.step + offset;
      if (step + duration > steps) step = note.step + duration <= steps ? note.step + duration : 0;
      const id = recorder.addNote({
        step,
        x: note.x,
        y: note.y,
        instrument: note.instrument,
        mode: 'single',
        degree: note.degree,
        midi: note.midi,
        sample: note.sample,
        duration: Math.min(duration, steps - 1),
      });
      if (id) created.push(id);
    }
    // A guest editor learns its fresh copies on the next loopNotes push.
    if (created.length && editorId !== 'host') {
      pendingAdded.set(editorId, (pendingAdded.get(editorId) ?? []).concat(created));
    }
    refreshLoops();
    log('notes duplicated', 'loop');
    return created;
  }

  function syncHostHistory() {
    const drumPast = globalPast.some((entry) => entry.kind === 'drums');
    const drumFuture = globalFuture.some((entry) => entry.kind === 'drums');
    setControlEnabled(el.noteUndo, Boolean(ownPast.get('host')?.length));
    setControlEnabled(el.noteUndoAll, globalPast.length > 0);
    setControlEnabled(el.noteRedo, Boolean(ownFuture.get('host')?.length));
    setControlEnabled(el.loopUndo, globalPast.length > 0);
    setControlEnabled(el.loopRedo, globalFuture.length > 0);
    setControlEnabled(el.drumSheetUndo, drumPast);
    setControlEnabled(el.drumSheetRedo, drumFuture);
    for (const b of [el.drumClear, el.drumSheetClear]) setControlEnabled(b, state.drumSteps > 0);
  }

  function hostNoteStepPx() {
    const steps = Math.max(16, state.noteSteps || 32);
    const view = el.noteTape?.clientWidth || 0;
    const width = view > 40 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(6, (width - (ROLL_KEY_PX + ROLL_RPAD_PX + 4)) / steps);
    return fit + (Math.max(fit, 44) - fit) * noteZoom;
  }

  /** Pinch/wheel zoom: translate a wanted step width back into noteZoom. */
  function applyNoteStepPx(px) {
    const steps = Math.max(16, state.noteSteps || 32);
    const view = el.noteTape?.clientWidth || 0;
    const width = view > 40 ? view : Math.max(280, window.innerWidth - 16);
    const fit = Math.max(6, (width - (ROLL_KEY_PX + ROLL_RPAD_PX + 4)) / steps);
    const span = Math.max(fit, 44) - fit;
    noteZoom = span > 0 ? Math.max(0, Math.min(1, (px - fit) / span)) : 0;
    paintHostRoll();
    return hostNoteStepPx();
  }

  /** Row height is plain px — pinch and the scrollbar grips drive it.
   * Coarse pointers get a higher floor: a 10px row is a hairline. */
  function applyNoteRowPx(px) {
    const coarse = Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    noteRowPx = Math.max(coarse ? 18 : 10, Math.min(64, Number(px) || 28));
    paintHostRoll();
    return noteRowPx;
  }

  /** Pending debounced repaint of the open sheet during a recording burst. */
  let rollPaintTimer = 0;

  function paintHostRoll() {
    if (rollPaintTimer) {
      clearTimeout(rollPaintTimer);
      rollPaintTimer = 0;
    }
    const view = rollInstrument();
    // The samples lane pulls the lazy pad buffers so an audition tap on a
    // lane name doesn't land on silence.
    if (view === SAMPLER_INSTRUMENT) audio?.sampler.ensureLoaded();
    const lanes =
      view === SAMPLER_INSTRUMENT ? SAMPLE_BANK.map(({ id, label }) => ({ id, label })) : undefined;
    renderNoteRoll(el.noteTape, {
      notes: allLoopNotes(),
      steps: state.noteSteps,
      stepPx: hostNoteStepPx(),
      rowPx: noteRowPx,
      onZoom: applyNoteStepPx,
      onZoomY: applyNoteRowPx,
      pitchesFor,
      lanes,
      colorFor: (note) => INSTRUMENT_COLORS[storedInstrument(note.instrument)] || '#e0a12e',
      onDelete: (voiceId) => {
        hideDeleteToast();
        const removed = deleteRollNotes([voiceId]);
        if (!removed) return;
        log('note removed from the loop', 'loop');
        showDeleteToast(removed);
      },
      instrument: view,
      owner: 'host',
      selectMode,
      onMoveGroup: (changes) => {
        hideDeleteToast();
        moveSharedGroup('host', changes);
      },
      onResize: (voiceId, change) => {
        hideDeleteToast();
        resizeShared('host', [{ voiceId, duration: change.duration }]);
      },
      onResizeGroup: (changes) => {
        hideDeleteToast();
        resizeShared('host', changes);
      },
      onSelection: (selected) => {
        setControlEnabled(el.noteDuplicate, selectMode && Boolean(selected?.size));
        syncOctaveButtons();
      },
      focusMidi: rollFocusMidi(),
      inScale: (midi) => midiInScale(midi, state.root, state.scale),
      onAudition: ({ down, midi, pointerId, lane }) => {
        if (lane) {
          // Voice-id-addressed: the key-up releases exactly the audition it
          // started — never a live hold ringing on the same pad.
          const voiceId = `smp:host:${lane}:aud:${pointerId ?? 0}`;
          if (down) {
            laneAuditions.set(pointerId ?? 0, lane);
            fireSample('host', lane, { record: false, voiceId });
          } else {
            laneAuditions.delete(pointerId ?? 0);
            audio?.sampler.release(voiceId);
          }
          return;
        }
        previewRoll(down, midi, pointerId);
      },
      onPlace: ({ step, midi, lane }) => {
        hideDeleteToast();
        if (lane) {
          rememberEdit('host', ['host']);
          writePlacedNotes(recorderFor('host'), { step, instrument: SAMPLER_INSTRUMENT, x: 0.5, y: 0.55, sample: lane });
          ensureTransport();
          markLoopDirty('host');
          refreshLoops();
          return;
        }
        const instrument = state.instrument;
        const draft = { x: 0.5, y: 0.55, mode: 'single', instrument };
        const choice = choiceFor(midi, draft);
        rememberEdit('host', ['host']);
        // Keep an exact midi only for a pitch the scale can't express — an
        // in-scale note stays degree-relative and follows octave changes.
        writePlacedNotes(recorderFor('host'), {
          step,
          instrument,
          x: choice.x,
          y: 0.55,
          degree: choice.degree,
          midi: choice.distance === 0 ? null : midi,
        });
        ensureTransport();
        markLoopDirty('host');
        refreshLoops();
      },
    });
    syncHostHistory();
    paintNotePlayhead(litStep);
  }

  function fitDrumRows(length) {
    for (const track of TRACKS) {
      const row = state.grid[track.id];
      while (row.length < length) row.push({ on: false, division: 1 });
      if (row.length > length) row.length = length;
    }
  }

  /**
   * The loop and the drum machine share one length: 1, 2 or 4 bars.
   * Shrinking is non-destructive — the cut tail parks in `drumStash` (and in
   * each recorder's note stash) so a regrow puts it back. `grow` says what
   * fills the new span:
   *   'auto'/'restore' — the stash comes back; without one the repeat tile
   *   'repeat'         — the held-press grow: stamp the bars in play
   *   'empty'          — honest blanks; the stash is dropped
   * `duplicate`/`clearTail` are the guest wire flags for repeat/empty;
   * `editor` owns the undo entry.
   */
  function setSharedLength(length, { grow = 'auto', duplicate = false, clearTail = false, editor = 'host' } = {}) {
    const next = normalizeLoopSteps(length);
    if (next === state.noteSteps && next === state.drumSteps) {
      paintDrumLength();
      return next;
    }
    const mode = clearTail ? 'empty' : duplicate ? 'repeat' : grow;
    const previous = state.noteSteps;
    const growing = next > previous;
    if (!growing) stashDrumTail(next);
    state.noteSteps = next;
    state.drumSteps = audio?.drums.setLength(next) ?? next;
    fitDrumRows(next);
    const presetActive = Boolean(state.drumPreset && DRUM_PRESETS[state.drumPreset]);
    if (presetActive) {
      const preset = DRUM_PRESETS[state.drumPreset];
      applyPattern(preset.pattern, preset.span);
    }
    if (growing) {
      if (mode === 'repeat') {
        clearDrumStash();
        if (!presetActive) tileDrumRepeat(previous);
      } else if (mode === 'empty') {
        clearDrumStash();
        for (const track of TRACKS) {
          for (let s = previous; s < next; s += 1) {
            setDrumCell(track.id, s, { on: false, division: 1 });
          }
        }
        // Blanked bars depart from the pattern — drop the chip's pick.
        if (presetActive) markDrumEdited();
      } else if (!presetActive) {
        if (drumStashCount()) restoreDrumStash(next);
        else tileDrumRepeat(0);
      }
      renderSequencer();
    } else if (!presetActive) {
      tileDrumRepeat(0);
      renderSequencer();
    }
    paintDrumEditRows();
    paintDrumLength();
    publishDrums();
    if (audio) {
      // The stamped copy is an edit like any other: undo peels it off while
      // the loop stays at its new length. An all-empty grow pushes nothing —
      // a dead entry would eat an undo silently.
      if (mode === 'repeat' && growing) {
        const targets = snapshotOf(audio.loops.keys());
        if (targets.some((target) => target.events?.length)) pushEdit(editor, targets);
      }
      let copied = false;
      for (const recorder of audio.loops.values()) {
        const before = recorder.length;
        recorder.setLoopSteps(next, { duplicate: mode === 'repeat', clearTail: mode === 'empty' });
        copied ||= recorder.length > before;
      }
      // A shrink can cut hits off the grid — the pad marks follow at once,
      // not on the next edit.
      if (state.padMode === 'sampler') samplerUi.refreshErase();
      markAllLoopsDirty();
      shareLoop();
      if (copied) log('bars copied into the grown loop', 'loop');
    }
    setIconLabel(el.bars, barCountLabel(next));
    syncStrip();
    strip?.tick({
      step: (audio?.engine.transportRunning ? litStep % Math.max(1, next) : parkedLoopStep()) ?? 0,
      running: Boolean(audio?.engine.transportRunning),
      beatSeconds: beatSeconds(),
      steps: next,
      drivePos: audio?.engine.transportRunning ? (posNowSteps() ?? 0) % next : null,
    });
    tickFxPlayhead({
      step: (audio?.engine.transportRunning ? litStep % Math.max(1, next) : parkedLoopStep()) ?? 0,
      running: Boolean(audio?.engine.transportRunning),
      beatSeconds: beatSeconds(),
      steps: next,
      drivePos: audio?.engine.transportRunning ? (posNowSteps() ?? 0) % next : null,
    });
    if (!el.notesSheet.hidden) paintHostRoll();
    publishHarmony();
    markDirty();
    return next;
  }

  /* The loop-length sheet — reached from the [ 2 bars ] segment. Three size
     chips plus the always-visible grow block: Restore only shows while the
     stash holds parked bars; the picked mode rides the next grow. */
  let lengthGrowPick = null; // 'restore' | 'repeat' | 'empty' — null = auto

  function effectiveGrowPick() {
    const stash = hasLengthStash();
    const pick = lengthGrowPick ?? (stash ? 'restore' : 'repeat');
    return pick === 'restore' && !stash ? 'repeat' : pick;
  }

  function paintLengthSheet() {
    if (!el.lengthSheet) return;
    el.lengthSizes?.querySelectorAll('[data-length]').forEach((chip) => {
      chip.classList.toggle('is-picked', Number(chip.dataset.length) === state.noteSteps);
    });
    const stash = hasLengthStash();
    const pick = effectiveGrowPick();
    const maxed = state.noteSteps >= 64;
    el.lengthGrow?.classList.toggle('is-disabled', maxed);
    el.lengthGrow?.querySelectorAll('[data-grow]').forEach((chip) => {
      chip.hidden = chip.dataset.grow === 'restore' && !stash;
      chip.classList.toggle('is-picked', chip.dataset.grow === pick);
      setControlEnabled(chip, !maxed);
    });
    if (el.lengthHint) {
      const bars = Math.max(1, Math.round(state.noteSteps / 16));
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
    paintLengthSheet();
    el.lengthSheet.hidden = false;
    syncPadPaused();
  }

  function closeLengthSheet() {
    if (!el.lengthSheet || el.lengthSheet.hidden) return;
    el.lengthSheet.hidden = true;
    syncPadPaused();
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
    setSharedLength(Number(chip.dataset.length), { grow: effectiveGrowPick() });
  });
  el.lengthGrow?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-grow]');
    if (!chip || chip.hidden || chip.getAttribute('aria-disabled') === 'true') return;
    lengthGrowPick = chip.dataset.grow;
    paintLengthSheet();
  });

  /* Tap opens the length sheet. Holding through a grow still stamps the
     current bars into the added ones — the quick-grow alternative. The amber
     fill only previews when the hold would actually copy. */
  const cancelBarsHold = bindHoldTap(el.bars, {
    arm: () => (nextLoopSteps(state.noteSteps) > normalizeLoopSteps(state.noteSteps) ? 'is-arming--dup' : ''),
    onTap: openLengthSheet,
    onHold: () => {
      const next = nextLoopSteps(state.noteSteps);
      if (next > state.noteSteps) setSharedLength(next, { grow: 'repeat' });
    },
  });
  const cancelLengthHolds = [];
  el.drumLengthRow?.querySelectorAll('[data-steps]').forEach((chip) => {
    cancelLengthHolds.push(
      bindHoldTap(chip, {
        arm: () => (Number(chip.dataset.steps) > state.drumSteps ? 'is-arming--dup' : ''),
        onTap: () => setSharedLength(Number(chip.dataset.steps)),
        onHold: () => setSharedLength(Number(chip.dataset.steps), { grow: 'repeat' }),
      }),
    );
  });

  /** Bumps on every shareLoop: guests skip repaints on identical echoes. */
  let loopVersion = 0;
  /** peerId → voiceIds a guest duplicate just created — selects them client-side. */
  const pendingAdded = new Map();
  /** Players whose loop payload changed since the last push — a partial
     loopNotes ships only these; #shared still accumulates the full map. */
  const dirtyPlayers = new Set();
  /** Structural changes (length, clear-all, session reopen) ship every player. */
  let loopPushAll = false;

  function markLoopDirty(...playerIds) {
    for (const id of playerIds) if (id != null) dirtyPlayers.add(id);
  }

  function markAllLoopsDirty() {
    loopPushAll = true;
  }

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
        open: (recorder?.openTakes() ?? []).map((take) => ({
          id: take.id,
          segId: take.segId,
          step: take.step,
          attackAbs: Math.round(take.attackAbs * 1000) / 1000,
          kind: take.kind,
          instrument: take.instrument,
        })),
        noteSteps: recorder?.loopSteps ?? state.noteSteps,
        canUndo: Boolean(ownPast.get(playerId)?.length),
        canRedo: Boolean(ownFuture.get(playerId)?.length),
        recording: Boolean(recorder?.isRecording),
        hasLastTake: Boolean(recorder?.hasLastTake),
        takeSeq: recorder?.takeSeq ?? 0,
      };
    }
    const addedFor = pendingAdded.size ? Object.fromEntries(pendingAdded) : undefined;
    pendingAdded.clear();
    const pack = {
      v: ++loopVersion,
      noteSteps: state.noteSteps,
      players,
      canUndoAll: globalPast.length > 0,
      canRedoAll: globalFuture.length > 0,
      // The drum grid is shared — its history flags are room-wide, not per player.
      drumUndo: globalPast.some((entry) => entry.kind === 'drums'),
      drumRedo: globalFuture.some((entry) => entry.kind === 'drums'),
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

  /* A recording burst lands a note per grid step: collapse the broadcast to
     ~80 ms so guests get the latest map once instead of every note. */
  let loopPushTimer = 0;
  let loopPushDirty = false;
  function queueLoopPush() {
    loopPushDirty = true;
    if (loopPushTimer) return;
    loopPushTimer = setTimeout(() => {
      loopPushTimer = 0;
      if (!loopPushDirty) return;
      loopPushDirty = false;
      shareLoop();
    }, 80);
  }
  function flushLoopPush() {
    if (loopPushTimer) {
      clearTimeout(loopPushTimer);
      loopPushTimer = 0;
    }
    if (!loopPushDirty) return;
    loopPushDirty = false;
    shareLoop();
  }

  /** Recorded loop notes of the selected instrument show as dots on the pad. */
  function syncPadMarks() {
    if (state.padMode !== 'notes' || !audio) {
      renderer.setMarks([]);
      return;
    }
    const notes = [];
    for (const recorder of audio.loops.values()) notes.push(...recorder.notes());
    renderer.setMarks(padNoteMarks(notes, state.instrument));
  }

  /** Notes from every recorder, tagged with the owning player. */
  function allLoopNotes() {
    const rows = [];
    if (!audio) return rows;
    for (const [playerId, recorder] of audio.loops) {
      for (const note of recorder.notes()) rows.push({ ...note, owner: playerId });
    }
    return rows;
  }

  /* A capture lands on every grid step of a slide: while a take is open the
     open sheet repaints on a ~180 ms timer instead of per note. Stops, undo
     and manual edits call refreshLoops() eager and paint at once — the eager
     paint in paintHostRoll clears any pending lazy timer. */
  function queueHostRoll() {
    if (el.notesSheet.hidden || rollPaintTimer) return;
    rollPaintTimer = setTimeout(() => {
      rollPaintTimer = 0;
      if (!el.notesSheet.hidden) paintHostRoll();
    }, 180);
  }

  /** Any loop changed: repaint the open sheet and push the map to the guests. */
  function refreshLoops(lazy = false) {
    if (!el.notesSheet.hidden) {
      if (lazy) queueHostRoll();
      else paintHostRoll();
    }
    // Hits may have appeared/vanished — the pad ✕ marks track the loops, but
    // only while the sampler layer is up (it re-syncs on entering SMP mode).
    if (state.padMode === 'sampler') samplerUi.refreshErase();
    syncHostHistory();
    syncClearEnabled();
    syncStrip();
    queueLoopPush();
  }

  /** Preset chip rows — bass's 6 timbres and the kalimba|cowbell switch.
   * Active chip tracks state.effects[inst].preset (bass: idx/5 encoding;
   * kalimba: 0|1 — the codec clamps fx levels to 0..1 either way). */
  const PRESET_CHIP_DEFS = {
    bass: { ids: BASS_PRESET_IDS, labels: BASS_PRESET_LABELS, index: bassPresetIndex, value: (idx) => idx / 5 },
    kalimba: { ids: KALIMBA_PRESET_IDS, labels: KALIMBA_PRESET_LABELS, index: kalimbaPresetIndex, value: (idx) => idx },
  };

  function buildPresetChips(instrument) {
    const def = PRESET_CHIP_DEFS[instrument];
    const wrap = document.createElement('div');
    wrap.className = 'preset-chips';
    const active = def.index(state.effects[instrument]?.preset ?? 0);
    def.ids.forEach((id, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip preset-chips__chip';
      chip.dataset[`preset${instrument}`] = String(idx);
      chip.textContent = def.labels[id];
      chip.classList.toggle('is-on', idx === active);
      chip.addEventListener('click', () => applyPreset(instrument, idx));
      wrap.append(chip);
    });
    return wrap;
  }

  /** Preset chips ride the normal effect slot — the value reaches the
   * voice through the bus's voice-param sink, and goes out to guests
   * immediately instead of waiting on the ~85 ms patch merge. */
  function applyPreset(instrument, idx) {
    const def = PRESET_CHIP_DEFS[instrument];
    const value = def.value(idx);
    state.effects[instrument] = { ...(state.effects[instrument] ?? {}), preset: value };
    audio?.bus.setEffect(instrument, 'preset', value);
    queuePatch({ effects: { [instrument]: { preset: value } } });
    flushPatch();
    if (!el.fxSheet.hidden && state.fxFor === instrument) renderFxSliders();
    if (state.instrument === instrument) renderInstCtl();
    syncPresetPick(instrument);
    log(`${INSTRUMENTS.find((item) => item.id === instrument)?.label ?? instrument} · ${def.labels[def.ids[idx]] ?? 'preset'}`, 'effect');
  }

  /** The card pick chip carries the active preset as its detail line. */
  function syncPresetPick(instrument) {
    const def = PRESET_CHIP_DEFS[instrument];
    if (!def) return;
    const idx = def.index(state.effects[instrument]?.preset ?? 0);
    const pick = el.instCards?.querySelector(`.inst-card[data-card="${instrument}"] .inst-card__pick`);
    if (!pick) return;
    const label = INSTRUMENTS.find((item) => item.id === instrument)?.label ?? instrument;
    if (!pick.querySelector('.chip-label')) paintIconButton(pick, instrument, label);
    setIconLabel(pick, instrument, def.labels[def.ids[idx]] ?? label);
  }

  /** Slider rows for one instrument — shared by the More sheet (full) and
   *  the card's inline .inst-ctl (compact: no group heading, short labels,
   *  CSS squeezes the geometry). */
  function buildFxRows(instrument, { compact = false } = {}) {
    const rows = [];
    if (instrument === 'bass' || instrument === 'kalimba') rows.push(buildPresetChips(instrument));
    const level = clampFx(state.levels[instrument] ?? 1);
    const volumeRow = document.createElement('label');
    volumeRow.className = 'fx-slider';
    volumeRow.style.setProperty('--chip', INSTRUMENT_COLORS[instrument] || '#e2b43a');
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
      state.levels[instrument] = value;
      audio?.bus.setLevel(instrument, value);
      queuePatch({ levels: { [instrument]: value } });
    });
    volumeRow.append(volumeName, volume);
    rows.push(volumeRow);
    const octaveValue = state.octaves[instrument] ?? defaultOctaves()[instrument];
    const octaveRow = document.createElement('label');
    octaveRow.className = 'fx-slider fx-slider--octave';
    octaveRow.style.setProperty('--chip', INSTRUMENT_COLORS[instrument] || '#e2b43a');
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
      state.octaves[instrument] = value;
      audio?.synth.setInstrumentOctave(instrument, value);
      queuePatch({ octaves: { [instrument]: value } });
      syncScaleGrid();
    });
    octaveRow.append(octaveName, octave);
    rows.push(octaveRow);
    const specs = instrumentFxSpecs(instrument, effLite());
    if (specs.length && !compact) {
      const heading = document.createElement('p');
      heading.className = 'fx-slider__group';
      heading.textContent = 'This instrument';
      rows.push(heading);
    }
    if (specs.length) {
      for (const spec of specs) {
        if (spec.hidden) continue;
        const amount = clampFx(state.effects[instrument]?.[spec.id] ?? 0);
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
          state.effects[instrument][spec.id] = value;
          audio?.bus.setEffect(instrument, spec.id, value);
          queuePatch({ effects: { [instrument]: { [spec.id]: value } } });
        });
        row.append(name, input);
        rows.push(row);
      }
    }
    return rows;
  }

  function renderFxSliders() {
    const instrument = state.fxFor;
    const spec0 = INSTRUMENTS.find((item) => item.id === instrument);
    if (el.fxTitle) el.fxTitle.textContent = spec0 ? `${spec0.label} · sound` : 'Effect detail';
    el.fxSliders.replaceChildren(...buildFxRows(instrument));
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
    box.replaceChildren(...buildFxRows(state.instrument, { compact: true }));
  }

  /** A card's MORE opens the slider sheet for that card's instrument —
      selecting it is optional, editing does not steal the pad. */
  function openFxSheet(instrument) {
    const named = namedInstrument(instrument);
    if (!named) return;
    state.fxFor = named;
    renderFxSliders();
    el.fxSheet.hidden = false;
  }
  el.fxSheetClose.addEventListener('click', () => {
    el.fxSheet.hidden = true;
  });
  let selectMode = false;
  function setSelectMode(on) {
    selectMode = Boolean(on);
    const button = document.getElementById('host-select-move');
    button?.classList.toggle('is-on', selectMode);
    button?.setAttribute('aria-pressed', selectMode ? 'true' : 'false');
    setRollSelectMode(el.noteTape, selectMode);
    setControlEnabled(el.noteDuplicate, false);
    syncOctaveButtons();
  }
  document.getElementById('host-select-move')?.addEventListener('click', () => {
    setSelectMode(!selectMode);
  });

  el.notes.addEventListener('click', () => {
    if (!audio) return;
    el.notesSheet.hidden = false;
    // The sheet opens on the instrument under your fingers — sampler pads
    // land on the lane view.
    state.rollView = state.padMode === 'sampler' ? SAMPLER_INSTRUMENT : null;
    setSelectMode(false);
    paintRollInstrument();
    paintHostRoll();
    revealRoll();
    syncPadPaused();
  });
  el.notesClose.addEventListener('click', () => {
    hideDeleteToast();
    el.notesSheet.hidden = true;
    syncPadPaused();
  });
  el.noteDuplicate?.addEventListener('click', () => {
    hideDeleteToast();
    const created = duplicateShared('host', [...rollSelection(el.noteTape)]);
    // The copies are the new selection — the originals drop out.
    if (created?.length) selectRollNotes(el.noteTape, created);
  });
  el.noteOctaveDown?.addEventListener('click', () => {
    hideDeleteToast();
    shiftSelectedOctave(-1);
  });
  el.noteOctaveUp?.addEventListener('click', () => {
    hideDeleteToast();
    shiftSelectedOctave(1);
  });
  el.noteUndo.addEventListener('click', () => {
    hideDeleteToast();
    undoOwn('host');
  });
  el.noteUndoAll.addEventListener('click', () => {
    hideDeleteToast();
    undoAll('host');
  });
  el.noteRedo.addEventListener('click', () => {
    hideDeleteToast();
    redoOwn('host');
  });
  el.instPrev.addEventListener('click', () => {
    hideDeleteToast();
    cycleRollInstrument(-1);
  });
  el.instNext.addEventListener('click', () => {
    hideDeleteToast();
    cycleRollInstrument(1);
  });
  el.instPrev.replaceChildren(chipIcon('prev'));
  el.instNext.replaceChildren(chipIcon('next'));
  paintRollInstrument();
  el.noteClear.addEventListener('click', () => {
    if (!audio) return;
    hideDeleteToast();
    // 'clear inst' touches only your own loop — in a jam the whole-party
    // wipe stays on the held clear-all.
    const instrument = rollInstrument() === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : normalizeInstrument(state.instrument);
    clearOwnInstrument(instrument);
  });
  // Row-height zoom — the wheel/pinch path to the same rowPx state.
  el.rollZoomOut?.addEventListener('click', () => applyNoteRowPx(noteRowPx / 1.25));
  el.rollZoomIn?.addEventListener('click', () => applyNoteRowPx(noteRowPx * 1.25));
  // Time zoom — the Ctrl+wheel path to the same noteZoom state.
  el.rollZoomXOut?.addEventListener('click', () => applyNoteStepPx(hostNoteStepPx() / 1.25));
  el.rollZoomXIn?.addEventListener('click', () => applyNoteStepPx(hostNoteStepPx() * 1.25));

  /* ---------- Audio boot ---------- */

  function describeSamples(sampleState) {
    const kit = sampleState?.kit === 'kit2' ? 'Kit 2' : 'Kit 1';
    if (!sampleState?.fallback) return `drums: ${kit}`;
    return `drums: ${kit} — ${sampleState.kit === 'kit2' ? 'procedural cymbals' : 'procedural'}`;
  }

  function setSplashPhase(phase, message = '') {
    el.splash.hidden = false;
    el.splash.dataset.phase = phase;
    el.spinner.hidden = phase !== 'loading';
    const failed = phase === 'error' || phase === 'warn';
    el.splashError.hidden = !failed;
    el.splashStart.hidden = phase === 'loading' || phase === 'warn';
    el.splashContinue.hidden = phase !== 'warn';
    if (phase === 'idle') {
      el.splashTitle.textContent = loadedTitle ? `“${loadedTitle}”` : 'Sound is off';
      el.splashDetail.textContent = loadedTitle
        ? `Loaded “${loadedTitle}” — Tap to play`
        : 'Tap to warm up Tone.js and the drum samples. The pad stays quiet until the engine is ready.';
      el.splashStart.textContent = loadedTitle ? 'Tap to play' : 'Start sound';
    }
    if (phase === 'loading') {
      el.splashTitle.textContent = 'Warming up';
      el.splashDetail.textContent = 'Tone.js, instruments, and drum samples. The pad turns on when startup finishes.';
    }
    if (phase === 'error') {
      el.splashTitle.textContent = 'Sound did not start';
      el.splashDetail.textContent = 'Try again. Touches stay blocked while this error is on screen.';
      el.splashError.textContent = message;
    }
    if (phase === 'warn') {
      el.splashTitle.textContent = 'Some samples did not load';
      el.splashDetail.textContent = 'The engine is ready. Missing drum files play as synthesis.';
      el.splashError.textContent = message;
    }
  }

  function unlockHost() {
    state.audioReady = true;
    state.audioError = null;
    hostPad.setLocked(false);
    el.pad.classList.remove('is-locked');
    setControlEnabled(el.loop, true);
    syncClearEnabled();
    setControlEnabled(el.notes, true);
    setControlEnabled(el.transport, true);
    setControlEnabled(el.drumTransport, true);
    setControlEnabled(el.autoBass, true);
    el.audioStatus.textContent = 'audio: on';
    el.audioStatus.dataset.state = 'online';
    syncStrip();
  }

  function finishSplash() {
    el.splash.hidden = true;
    el.splash.dataset.phase = 'ready';
    publishHarmony();
  }

  function disposePartial({ engine, drums, synth, bus, drumsFx, sampler }) {
    try {
      sampler?.dispose();
      synth?.dispose();
      bus?.dispose();
      drumsFx?.dispose();
      drums?.dispose();
      engine?.dispose();
    } catch (error) {
      log(error.message, 'dispose');
    }
  }

  /** `liteFlags` defaults to the entry tier — the in-place rebuild passes
   * LITE (auto stage 2) or null (Back-to-full) explicitly. */
  async function startAudio(liteFlags = lite) {
    if (audio) return null;
    // engine.start() resumes the AudioContext — when the gesture's
    // transient activation has expired (iOS), resume() pends forever and
    // the splash would sit on "Warming up" with no way out. Race the start
    // against a 3 s watchdog so the attempt is abandoned and the Start
    // button comes back instead.
    const engine = new AudioEngine({ bpm: state.bpm, lite: liteFlags });
    const starting = engine.start();
    const raced = await Promise.race([
      starting.then(
        () => 'ok',
        (error) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve('stalled'), 3000)),
    ]);
    if (raced !== 'ok') {
      // The pending start may still resolve on a later gesture — dispose
      // this engine then; a retry builds a fresh graph on a new one.
      starting.then(() => engine.dispose()).catch(() => {});
      if (raced !== 'stalled') throw raced;
      const stall = new Error('audio start timed out — tap Start sound to try again');
      stall.stalled = true;
      throw stall;
    }
    /** @type {{ drums?: DrumMachine, synth?: TouchSynth, bus?: ReturnType<typeof createInstrumentBus>, drumsFx?: ReturnType<typeof createDrumBus> }} */
    const partial = { engine };
    try {
      partial.bus = createInstrumentBus(engine.tone, liteFlags);
      partial.drumsFx = createDrumBus(engine.tone, liteFlags);
      partial.drums = new DrumMachine(engine);
      partial.synth = new TouchSynth(engine, partial.bus, {
        root: state.root,
        scale: state.scale,
        mode: state.mode,
        lite: liteFlags,
      });
      partial.sampler = new PadSampler(engine, { params: state.sampleParams, lite: liteFlags });
      // The sampler sits outside the instrument bus so SOLO can mute
      // everything else without muting itself.
      partial.sampler.output.connect(engine.master);
      partial.sampler.onFire = (id) => samplerUi.flash(id);
      // Gate pads stay lit for their real sounding length — live hold,
      // audition and loop playback alike.
      partial.sampler.onVoice = (id, on) => {
        samplerUi.setPlaying(id, on);
        // A beat-locked pad replaces the drum machine while it sounds.
        if (SAMPLE_BANK.some((spec) => spec.id === id && spec.sync)) {
          const was = beatDucking.size > 0;
          if (on) beatDucking.add(id);
          else beatDucking.delete(id);
          if ((beatDucking.size > 0) !== was) applyMix();
        }
      };
      // Tempo-synced pads start stretched to the session bpm; the params the
      // grid badges show must carry that fit from the start.
      for (const id of partial.sampler.setBpm(state.bpm)) {
        const cur = partial.sampler.paramsOf(id);
        if (cur && state.sampleParams[id]) state.sampleParams[id].stretch = cur.stretch;
        samplerUi.updateParam(id);
      }
      partial.drums.output.connect(partial.drumsFx.input);
      partial.drumsFx.output.connect(engine.master);
      partial.bus.mix.connect(engine.master);
      partial.drums.onKick = (time) => partial.bus.duckLowEnd(time);
      partial.drums.onStep(highlightStep);
      partial.drums.setLength(state.drumSteps);

      for (const track of TRACKS) {
        for (let i = 0; i < state.drumSteps; i += 1) {
          const slot = state.grid[track.id][i];
          partial.drums.setStep(track.id, i, slot.on, slot.division);
        }
      }
      // A jam hydrated before "Start sound" carries its own kit tuning —
      // applyHydratedPlayers syncs it for mid-session loads; the boot path
      // needs the same write or the saved pitch silently resets to 0.
      partial.drums.setPitch(state.drumPitch);

      /** Lite still loads the full kit — only the drum FX chain is leaner. */
      const samples = partial.drums.loadKit(state.drumKit);
      const [sampleState] = await Promise.all([samples, partial.bus.ready, partial.drumsFx.ready, partial.sampler.ready]);
      for (const [id, octave] of Object.entries(state.octaves)) partial.synth.setInstrumentOctave(id, octave);
      partial.synth.warmUp();

      audio = {
        engine,
        drums: partial.drums,
        synth: partial.synth,
        bus: partial.bus,
        drumsFx: partial.drumsFx,
        sampler: partial.sampler,
        loops: new Map(),
      };
      watchdog?.stop();
      watchdog = createVoiceWatchdog({
        synth: audio.synth,
        sampler: audio.sampler,
        loops: () => audio?.loops,
        transportRunning: () => audio?.engine.transportRunning,
        isHeld: (id) => padFingers.has(id) || previewHolds.has(id),
        lastHeard: () => lastHeard,
        clock: () => (audio.engine.audibleTime ? audio.engine.audibleTime() : audio.engine.tone.immediate()),
      });
      watchdog.start();
      applyStoredEffects();
      applyMix();
      applyMasterFx({ prime: true });
      // A rig built while soft lite is already on (?lite=soft, or a rebuild
      // back onto a full context that should stay parked) must park its FX
      // nodes immediately — they were constructed live, not parked.
      if (dynLite && !liteFlags) {
        audio.bus.setLite(true);
        audio.engine.masterFx?.setLite(true);
        audio.synth.setLite(true);
        audio.sampler.setLite(true);
        audio.engine.setLookAhead(0.05, 0.02);
      }
      /* iOS Safari parks the context as 'interrupted' (call/Siri banner)
       * with no visibilitychange — drop held fingers immediately and let
       * the next trusted gesture resume it. */
      contextWatch?.();
      contextWatch = engine.onContextState((ctxState) => {
        if (ctxState === 'interrupted') {
          audioInterrupted = true;
          releaseHeldInputs();
        } else if (ctxState === 'running') {
          audioInterrupted = false;
        }
      });
      if (pendingHydrate) {
        // A jam loaded before "Start sound" lands here: recorders arm on the
        // live transport and the whole map ships to guests already joined.
        const { players, targets } = pendingHydrate;
        pendingHydrate = null;
        for (const { playerId, events } of players) {
          const recorder = recorderFor(playerId);
          if (recorder) {
            recorder.clear();
            recorder.setLoopSteps(state.noteSteps);
            recorder.restoreEvents(events);
          }
        }
        // History keeps the load undoable without flagging an edit —
        // the previous autosave survives until a real user change (3A).
        if (targets.length) pushEdit('host', targets, { dirty: false });
        markAllLoopsDirty();
        shareLoop();
      }
      partial.drums.start();
      // Decode pad buffers once the kit is in — the first tap then fires
      // instead of dropping; a tap mid-decode queues inside the sampler.
      // Deferred a tick so eleven wav fetches+decodes don't contend with the
      // rest of boot (applyMix, FX prime, first paint) on weak lite CPUs.
      setTimeout(() => partial.sampler.ensureLoaded(), 0);
      strip?.tick({ step: parkedLoopStep() ?? 0, running: false, beatSeconds: beatSeconds(), steps: state.noteSteps });
      tickFxPlayhead({ step: parkedLoopStep() ?? 0, running: false, beatSeconds: beatSeconds(), steps: state.noteSteps });

      el.drumSource.textContent = describeSamples(sampleState);
      el.drumSource.dataset.state = 'online';
      log(describeSamples(sampleState), 'drums');
      applyKitLabels();
      log(`Tone.js ${globalThis.Tone.version}, context ${engine.contextState} @ ${Math.round(engine.sampleRate / 100) / 10} kHz`, 'audio');
      if (liteFlags) log('lite mode — own low-buffer context, fewer voices, dry instruments, EQ drums, no 8-bit/wah', 'audio');
      if (!AUTO_LITE_OFF) {
        resetAutoLiteBaseline();
        clearInterval(autoLiteTimer);
        autoLiteTimer = setInterval(autoLiteTick, 2000);
      }
      return sampleState;
    } catch (error) {
      disposePartial(partial);
      audio = null;
      throw error;
    }
  }

  async function beginAudio() {
    if (state.audioReady || state.booting) return;
    state.booting = true;
    setSplashPhase('loading');
    setControlEnabled(el.splashStart, false);
    try {
      const sampleState = await startAudio();
      state.audioError = null;
      if (sampleState?.fallback) {
        setSplashPhase('warn', describeSamples(sampleState));
        setControlEnabled(el.splashStart, true);
        return;
      }
      unlockHost();
      finishSplash();
      // A hydrated jam's splash is "Tap to play": the start tap drops the
      // user straight into a running transport, not a silent session.
      if (loadedTitle) ensureTransport();
    } catch (error) {
      if (error?.stalled) {
        // Activation expired (iOS-style): fall back to a tappable Start —
        // the engine that may still resume is disposed by startAudio.
        setSplashPhase('idle');
        setControlEnabled(el.splashStart, true);
        log(error.message, 'audio');
        return;
      }
      state.audioError = error?.message || String(error?.stack || error) || 'Could not start audio';
      publishHarmony();
      setSplashPhase('error', state.audioError);
      setControlEnabled(el.splashStart, true);
      el.audioStatus.dataset.state = 'error';
      el.audioStatus.textContent = 'audio: error';
      log(state.audioError, 'error');
    } finally {
      state.booting = false;
    }
  }

  el.splashStart.addEventListener('click', () => {
    beginAudio();
  });
  el.hostScreen.addEventListener('pointerdown', (event) => {
    if (event.target.closest('[data-action="back"]')) return;
    if (!state.audioReady && !state.booting) beginAudio();
  });
  el.splashContinue.addEventListener('click', () => {
    if (!audio) return;
    unlockHost();
    finishSplash();
    if (loadedTitle) ensureTransport();
  });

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
      drumKit: state.drumKit,
      sampleParams: state.sampleParams,
    };
  }

  function showExportError(message) {
    if (!el.exportError) return;
    el.exportError.hidden = !message;
    el.exportError.textContent = message || '';
  }

  /* ---------- Session persistence (autosave / My Jams / share / file) ---------- */

  /** Loose snapshot → codec input; mirrors exportSnapshot's player walk. */
  function sessionSnapshot() {
    const players = [];
    if (audio) {
      for (const recorder of audio.loops.values()) {
        players.push({ playerId: recorder.playerId, events: recorder.exportEvents() });
      }
    }
    return {
      bpm: state.bpm,
      root: state.root,
      scale: state.scale,
      noteSteps: state.noteSteps,
      drumSteps: state.drumSteps,
      drumPreset: state.drumPreset,
      drumRepeat: state.drumRepeat,
      drumPitch: state.drumPitch,
      drumKit: state.drumKit,
      octaves: state.octaves,
      levels: state.levels,
      effects: state.effects,
      mute: state.mute,
      solo: state.solo,
      masterFx: { ...state.masterFx },
      sampleParams: state.sampleParams,
      drums: state.grid,
      players,
      autoIds: { bass: [...state.autoIds.bass] },
    };
  }

  const serializeSession = () => JSON.stringify(encodeSession(sessionSnapshot()));

  /**
   * Discrete edits only — never move frames. `userEdited` is the guard that
   * keeps a clean host boot from overwriting a stored autosave: until the
   * first real edit (or a successful load), nothing is written.
   */
  let userEdited = false;
  let autosaveTimer = 0;
  const AUTOSAVE_MS = 1200;
  /** Title of the last hydrated jam — drives the splash's loaded message. */
  let loadedTitle = '';

  let dirtyTrace = '';
  function markDirty() {
    // Boot-window writes (sampler stretch refits, FX primes, drum-length
    // repaints during startAudio) are derived, not edits — while `booting`
    // they must not flag the session or they would overwrite the stored
    // autosave with a pristine jam.
    if (state.booting) return;
    if (!userEdited) dirtyTrace = new Error('first dirty mark').stack;
    userEdited = true;
    if (!autosaveTimer) autosaveTimer = setTimeout(flushAutosave, AUTOSAVE_MS);
  }

  function flushAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = 0;
    if (!userEdited) return;
    persistStorage();
    try {
      writeAutosave(serializeSession()).catch(() => {});
    } catch {
      // A codec rejection leaves the previous autosave untouched.
    }
  }

  /** Synchronous localStorage write for pagehide/park/destroy. */
  function emergencySave() {
    if (!userEdited) return;
    try {
      writeEmergency(serializeSession());
    } catch {
      // Storage failure is silent — the debounced IDB copy still stands.
    }
  }

  window.addEventListener('pagehide', emergencySave);

  /**
   * Hydrate a decoded snapshot into the running or pre-audio host.
   * Full replace: every existing loop (host + live guests) is swapped for
   * the snapshot's players; one undo entry rolls the whole load back.
   */
  let pendingHydrate = null;

  function hydrateSession(raw) {
    const snap = sanitizeSnapshot(raw);

    // 1. Silence: fingers, held gates, stutter, open takes, every voice.
    hostPad.releaseHeld();
    fxFingers.clear();
    samplerUi.releaseAll();
    padFingers.clear();
    for (const id of [...state.activeTouches]) paintTouch(id, null);
    soloHolders.clear();
    samplerUi.setSoloRemote(false);
    masterHolder = null;
    filterHolder = null;
    if (audio) {
      for (const recorder of audio.loops.values()) recorder.stop();
      audio.synth.silence();
      audio.sampler.stopAll();
      audio.drums.silence();
      audio.engine.masterFx?.setHold(false);
    }
    setLabel('—');

    // 2. History: the loaded jam owns the timeline now — the single undo
    //    entry below is the only way back.
    ownPast.clear();
    globalPast.length = 0;
    ownFuture.clear();

    // 3. State writes — direct, not through the editor setters: those would
    //    retile presets/repeats over the loaded grid.
    state.bpm = snap.bpm;
    state.root = snap.root;
    state.scale = snap.scale;
    state.noteSteps = snap.noteSteps;
    state.drumSteps = snap.drumSteps;
    state.drumPreset = snap.drumPreset;
    state.drumRepeat = snap.drumRepeat;
    state.drumPitch = snap.drumPitch;
    state.drumKit = snap.drumKit === 'kit2' ? 'kit2' : 'kit1';
    state.octaves = snap.octaves;
    state.levels = snap.levels;
    state.effects = snap.effects;
    state.mute = snap.mute;
    state.solo = snap.solo;
    state.masterFx = { mode: 'roll', dub: 0, dubDiv: '8n', wahSweep: 0, ...snap.masterFx, hold: false };
    state.sampleParams = snap.sampleParams;
    state.autoIds = {
      bass: new Set(snap.autoIds?.bass ?? snap.autoBassIds ?? []),
    };
    // A next Auto roll replaces the loaded bass line instead of layering.
    state.autoRollIdx = { bass: 0 };
    state.autoContextKey = { bass: '' };
    // The loaded jam owns the grid — a parked tail from before the load
    // would resurrect foreign cells on the next regrow.
    clearDrumStash();
    fitDrumRows(state.drumSteps);
    for (const track of TRACKS) {
      const row = snap.drums[track.id] ?? [];
      for (let i = 0; i < state.drumSteps; i += 1) {
        const cell = row[i];
        state.grid[track.id][i] = cell?.on
          ? { on: true, division: cell.division === 3 ? 3 : 1 }
          : { on: false, division: 1 };
      }
    }

    // 4. Undo targets: pre-load events of every existing recorder plus
    //    `events: null` placeholders for each incoming track.
    const targets = [];
    if (audio) {
      for (const [playerId, recorder] of audio.loops) {
        targets.push({ playerId, events: recorder.exportEvents() });
      }
    }
    for (const player of snap.players) targets.push({ playerId: player.playerId, events: null });

    // 5. Players — when audio is already up they restore now; before the
    //    "Start sound" gesture they park and startAudio() drains them.
    if (audio) {
      applyHydratedPlayers(snap);
      if (targets.length) pushEdit('host', targets, { dirty: false });
    } else {
      pendingHydrate = { players: snap.players, targets };
    }

    // 6. Repaint every control — the sheet DOM follows the loaded state.
    paintTempoChrome();
    setIconLabel(el.bars, barCountLabel(state.noteSteps));
    paintDrumLength();
    markDrumPreset(state.drumPreset);
    paintDrumEditRows();
    paintDrumKit();
    if (el.drumPitch) el.drumPitch.value = String(state.drumPitch);
    if (el.drumPitchLabel) el.drumPitchLabel.textContent = drumPitchLabel();
    renderSequencer();
    paintMixFlags();
    syncMasterSliderInputs();
    renderDrumFx();
    if (!el.fxSheet.hidden) renderFxSliders();
    renderInstCtl();
    el.rootName.textContent = state.root;
    el.rootChips.querySelectorAll('.chip').forEach((chip) => chip.classList.toggle('is-picked', chip.dataset.root === state.root));
    selectInRow(el.hostScreen.querySelector('#harmony-row'), 'scale', state.scale, 'is-picked');
    paintSecValues();
    syncModeChrome();
    for (const spec of SAMPLE_BANK) samplerUi.updateParam(spec.id);
    if (!el.notesSheet.hidden) paintHostRoll();
    strip?.tick({
      step: (audio?.engine.transportRunning ? litStep % Math.max(1, state.noteSteps) : parkedLoopStep()) ?? 0,
      running: Boolean(audio?.engine.transportRunning),
      beatSeconds: beatSeconds(),
      steps: state.noteSteps,
      drivePos: audio?.engine.transportRunning ? (posNowSteps() ?? 0) % state.noteSteps : null,
    });
    tickFxPlayhead({
      step: (audio?.engine.transportRunning ? litStep % Math.max(1, state.noteSteps) : parkedLoopStep()) ?? 0,
      running: Boolean(audio?.engine.transportRunning),
      beatSeconds: beatSeconds(),
      steps: state.noteSteps,
      drivePos: audio?.engine.transportRunning ? (posNowSteps() ?? 0) % state.noteSteps : null,
    });
    paintTransport(Boolean(audio?.engine.transportRunning));

    // 7. Guests resync: harmony patch, drum grid, the full loop map, and a
    //    reliable transport re-anchor.
    publishHarmony();
    publishDrums();
    if (audio) {
      markAllLoopsDirty();
      refreshLoops();
      flushLoopPush();
      pulseNow(true);
    }
    loadedTitle = jamTitle(snap);
    log(`loaded “${loadedTitle}”`, 'jam');
    // 3A: the loaded jam is NOT an edit — it must not overwrite the user's
    // own autosave, but the user deserves to know it landed and that a tap
    // on "Save to My Jams" is what keeps it permanently.
    showLiteToast(`Loaded “${loadedTitle}” — tap Save to keep it in My Jams`);
    if (!audio) setSplashPhase('idle');
    // A load while the export sheet is open refreshes the share link.
    if (!el.exportSheet.hidden) refreshSharePanel();
  }

  /** Replace all recorders with the snapshot's players (audio must exist). */
  function applyHydratedPlayers(snap) {
    const incoming = new Set(snap.players.map((player) => player.playerId));
    for (const [playerId, recorder] of [...audio.loops]) {
      if (!incoming.has(playerId)) {
        recorder.clear();
        audio.loops.delete(playerId);
      }
    }
    for (const { playerId, events } of snap.players) {
      const recorder = recorderFor(playerId);
      // clear() resets the dropped-stash and take counters restoreEvents
      // leaves alone, then the snapshot takes over. setLoopSteps MUST come
      // before restoreEvents — a stale #loopSteps clamps longer jams into
      // #dropped and parks shorter ones off-grid.
      recorder.clear();
      recorder.setLoopSteps(state.noteSteps);
      recorder.restoreEvents(events);
    }
    // Audio graph follows the loaded session.
    audio.engine.setBpm(state.bpm);
    audio.drums.setLength(state.drumSteps);
    for (const track of TRACKS) {
      for (let i = 0; i < state.drumSteps; i += 1) {
        const cell = state.grid[track.id][i];
        audio.drums.setStep(track.id, i, cell.on, cell.division);
      }
    }
    audio.drums.setPitch(state.drumPitch);
    if (audio.drums.kit !== state.drumKit) audio.drums.loadKit(state.drumKit);
    // Sampler params before the bpm refit: tempo-locked pads keep the
    // loaded pitch/volume and take a fresh stretch for the loaded bpm.
    for (const spec of SAMPLE_BANK) {
      const params = state.sampleParams[spec.id];
      if (!params) continue;
      if (spec.bpm) audio.sampler.setParams(spec.id, { pitch: params.pitch, volume: params.volume });
      else audio.sampler.setParams(spec.id, params);
    }
    audio.synth.setRoot(state.root);
    audio.synth.setScale(state.scale);
    for (const [id, octave] of Object.entries(state.octaves)) audio.synth.setInstrumentOctave(id, octave);
    syncSamplerBpm();
    applyStoredEffects();
    applyMix();
    applyMasterFx({ prime: true });
    if (snap.players.some((player) => player.events.some((event) => event.instrument === SAMPLER_INSTRUMENT))) {
      audio.sampler.ensureLoaded();
    }
  }

  /* ---------- Save & Share Jam (export sheet top block) ---------- */

  async function renderJamLibrary() {
    if (!el.jamLibrary) return;
    const jams = await listJams().catch(() => []);
    el.jamLibrary.replaceChildren();
    if (!jams.length) {
      el.jamLibrary.hidden = true;
      return;
    }
    for (const jam of [...jams].reverse()) {
      const row = document.createElement('div');
      row.className = 'jam-row';
      const name = document.createElement('input');
      name.className = 'jam-row__name';
      name.type = 'text';
      name.value = jam.name;
      name.maxLength = 60;
      name.setAttribute('aria-label', `Rename ${jam.name}`);
      name.addEventListener('change', () => {
        const next = name.value.trim();
        if (next && next !== jam.name) renameJam(jam.id, next);
      });
      name.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') name.blur();
      });
      const load = pressable('btn btn--ghost');
      load.textContent = 'Load';
      load.addEventListener('click', async () => {
        const record = await readJam(jam.id);
        if (!record) {
          showExportError('That jam is gone.');
          renderJamLibrary();
          return;
        }
        try {
          hydrateSession(decodeSession(record.json));
          showExportError('');
        } catch {
          showExportError('Could not read that jam.');
        }
      });
      const del = pressable('btn btn--ghost');
      del.textContent = '✕';
      del.setAttribute('aria-label', `Delete ${jam.name}`);
      del.addEventListener('click', async () => {
        await deleteJam(jam.id);
        renderJamLibrary();
      });
      row.append(name, load, del);
      el.jamLibrary.append(row);
    }
    el.jamLibrary.hidden = false;
  }

  /** Info/success line — #export-error stays error-only. */
  function showExportStatus(message) {
    if (!el.exportStatus) return;
    el.exportStatus.hidden = !message;
    el.exportStatus.textContent = message || '';
  }

  const isMobileShareDevice =
    /android|iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /* ---------- Share link panel ----------
     The URL is encoded when the sheet opens (never inside the share tap —
     an awaited deflate would burn iOS transient activation) and parked in
     `shareUrl`/`shareTitle` for the click handlers. */

  let shareUrl = '';
  let shareTitle = 'DoggoJam';
  let shareQrReady = false;

  async function refreshSharePanel() {
    shareUrl = '';
    shareQrReady = false;
    if (!el.sharePanel) return;
    if (el.shareQrBox) {
      el.shareQrBox.hidden = true;
      el.shareQrBox.replaceChildren();
    }
    if (el.shareQrBtn) el.shareQrBtn.setAttribute('aria-expanded', 'false');
    try {
      const snap = sessionSnapshot();
      const url = `${location.origin}${location.pathname}#jam=${await encodeJamUrl(snap)}`;
      shareTitle = `DoggoJam — ${jamTitle(snap)}`;
      if (url.length > 3500) {
        el.sharePanel.hidden = true;
        showExportStatus('This jam is too big for a link — Save .doggo.json instead.');
        return;
      }
      shareUrl = url;
      if (el.shareUrl) el.shareUrl.value = url;
      if (el.shareQrBtn) el.shareQrBtn.hidden = url.length > 850;
      el.sharePanel.hidden = false;
      showExportStatus('');
    } catch {
      // No CompressionStream (old WebKit) or a codec failure — link sharing
      // is simply unavailable, the file export still works.
      el.sharePanel.hidden = true;
      showExportStatus('Jam links need a newer browser — Save .doggo.json instead.');
    }
  }

  /* qrcodejs renders a canvas that only swaps to <img> asynchronously —
     paint it and do the canvas→img swap synchronously, like paintJoinQr. */
  async function paintShareQr() {
    if (!el.shareQrBox || !shareUrl) return;
    el.shareQrBox.textContent = 'QR…';
    try {
      await loadScript(QR_SRC, 15000);
      const QRCode = globalThis.QRCode;
      if (!QRCode) throw new Error('QR library failed to load');
      el.shareQrBox.replaceChildren();
      new QRCode(el.shareQrBox, {
        text: shareUrl,
        width: 168,
        height: 168,
        colorDark: '#06231d',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M,
      });
      const canvas = el.shareQrBox.querySelector('canvas');
      if (canvas) {
        const img = document.createElement('img');
        img.src = canvas.toDataURL('image/png');
        img.alt = 'Scan me!';
        el.shareQrBox.replaceChildren(img);
      }
    } catch {
      el.shareQrBox.textContent = 'QR unavailable';
    }
  }

  /**
   * Copy `text` — Clipboard API first, then a selected-field execCommand
   * for insecure LAN pages. `field` is the visible input holding `text`
   * (keeps the selection for a manual copy); without one a scratch
   * textarea is parked offscreen so execCommand copies the right string.
   */
  async function copyText(text, field) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      let target = field;
      if (!target) {
        target = document.createElement('textarea');
        target.value = text;
        target.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
        document.body.append(target);
      }
      target.focus();
      target.select();
      try {
        return document.execCommand('copy');
      } catch {
        return false;
      } finally {
        if (!field) target.remove();
      }
    }
  }

  function openExportSheet() {
    loadExportLoop();
    showExportError('');
    showExportStatus('');
    if (el.jamReplace) el.jamReplace.hidden = true;
    renderJamLibrary();
    el.exportSheet.hidden = false;
    refreshSharePanel();
  }
  el.exportOpen?.addEventListener('click', openExportSheet);
  el.saveOpen?.addEventListener('click', openExportSheet);

  let jamSaveBusy = false;
  el.jamSave?.addEventListener('click', async () => {
    if (jamSaveBusy) return;
    jamSaveBusy = true;
    try {
      const name = jamTitle(sessionSnapshot());
      const result = await saveJam(name, serializeSession());
      if (result.ok) {
        showExportError('');
        showLiteToast(`saved “${name}” to My Jams`);
        renderJamLibrary();
      } else if (result.reason === 'full') {
        showExportError(`My Jams is full (${JAM_SLOTS}/${JAM_SLOTS}) — delete one or overwrite the oldest.`);
        if (el.jamReplace) el.jamReplace.hidden = false;
      } else {
        showExportError('Could not save to this browser — try downloading the .doggo.json file instead.');
      }
    } finally {
      jamSaveBusy = false;
    }
  });

  el.jamReplace?.addEventListener('click', async () => {
    const name = jamTitle(sessionSnapshot());
    const result = await replaceOldest(name, serializeSession());
    if (result.ok) {
      el.jamReplace.hidden = true;
      showExportError('');
      showLiteToast(`saved “${name}” — replaced the oldest jam`);
      renderJamLibrary();
    } else {
      showExportError('Could not save to this browser — try downloading the .doggo.json file instead.');
    }
  });

  el.jamShare?.addEventListener('click', async () => {
    showExportError('');
    if (!shareUrl) {
      showExportStatus('No share link right now — Save .doggo.json instead.');
      return;
    }
    // Mobile share sheet stays synchronous on the pre-encoded URL so iOS
    // transient activation survives. Desktop (and insecure http) → copy.
    if (isMobileShareDevice && typeof navigator.share === 'function' && window.isSecureContext) {
      try {
        await navigator.share({ url: shareUrl, title: shareTitle });
        showLiteToast('jam link shared');
        return;
      } catch (error) {
        if (error?.name === 'AbortError') return;
      }
    }
    if (await copyText(shareUrl, el.shareUrl)) {
      showExportStatus('Link copied to clipboard.');
      showLiteToast('jam link copied');
    } else {
      // The field is already selected — leave it for a manual copy.
      showExportStatus('Copy the link from the field above.');
    }
  });

  el.shareCopy?.addEventListener('click', async () => {
    if (!shareUrl) return;
    if (await copyText(shareUrl, el.shareUrl)) {
      showExportStatus('Link copied to clipboard.');
      showLiteToast('jam link copied');
    } else {
      showExportStatus('Copy the link from the field above.');
    }
  });

  el.shareQrBtn?.addEventListener('click', () => {
    if (!el.shareQrBox) return;
    const show = el.shareQrBox.hidden;
    el.shareQrBox.hidden = !show;
    el.shareQrBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (show && !shareQrReady) {
      shareQrReady = true;
      paintShareQr();
    }
  });

  /** Share-sheet cancellation on mobile must be re-pressable in the same
   *  click window — same pattern as the WAV/MP3 pendingExport above. */
  let pendingJamFile = null;
  el.jamSaveFile?.addEventListener('click', async () => {
    const { exportFile } = await loadExportLoop();
    const bytes = pendingJamFile ?? new TextEncoder().encode(serializeSession());
    pendingJamFile = null;
    const safe = jamTitle(sessionSnapshot()).replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '') || 'jam';
    // .doggo.json is the only export allowed the server form-POST path —
    // it is the download lifeline for phones on insecure LAN pages.
    const result = await exportFile(bytes, `${safe}.doggo.json`, 'application/json', { postDownload: true });
    if (result === 'retry') {
      pendingJamFile = bytes;
      showExportError('Share sheet lost the tap — press “Save .doggo.json” once more.');
    } else {
      showExportError('');
      if (result === 'posted') showExportStatus('Download started — check Downloads.');
      else if (result === 'opened') {
        if (el.jamCopyJson) el.jamCopyJson.hidden = false;
        showExportStatus('File opened in a new tab — save it from there, or use “Copy jam as JSON text”.');
      }
    }
  });

  /* On insecure LAN pages the file picker can fail silently — "Copy jam as
     JSON text" is the always-works lifeline, so show it up front. */
  if (isMobileShareDevice && !window.isSecureContext && el.jamCopyJson) {
    el.jamCopyJson.hidden = false;
  }

  el.jamCopyJson?.addEventListener('click', async () => {
    if (await copyText(serializeSession())) {
      showExportStatus('Jam JSON copied — paste it into a .doggo.json file.');
      showLiteToast('jam JSON copied');
    } else {
      showExportError('Copy failed — select the jam link field and copy by hand.');
    }
  });

  /* "Load file" is a <label for> — the tap is a native trusted click that
     opens the picker without JS (iOS WebKit refuses programmatic input
     clicks from synthesized events). Keyboard still needs the manual hop. */
  el.jamLoadFile?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    el.jamFileInput?.click();
  });
  el.jamFileInput?.addEventListener('change', async () => {
    try {
      const file = el.jamFileInput.files?.[0];
      if (file) loadJamFile(file);
    } finally {
      // Keep the same file re-loadable: resetting value re-arms 'change'.
      el.jamFileInput.value = '';
    }
  });

  async function loadJamFile(file) {
    // Reject oversized files BEFORE reading — a 50 MB text() call can stall
    // a phone tab and decodeSession would refuse it anyway.
    if (file.size > 512 * 1024) {
      showExportError('That file is too large — DoggoJam files stay under 512 KB.');
      return;
    }
    try {
      const text = await file.text();
      hydrateSession(decodeSession(text));
      showExportError('');
    } catch (error) {
      showExportError(error instanceof CodecError ? `Not a valid DoggoJam file (${error.code}).` : 'Could not read that file.');
    }
  }

  /* Paste jam: accepts a full URL, a bare "#jam=v1.…" hash, a bare
     "v1.…" payload, or raw .doggo.json text — the file picker's fallback. */
  async function loadPastedJam() {
    const text = el.jamPaste?.value.trim();
    if (!text) return;
    try {
      let snap;
      const hashMatch = text.match(/#?jam=v1\.[A-Za-z0-9_-]+/);
      if (hashMatch) {
        snap = await decodeJamUrl(hashMatch[0]);
        if (!snap) throw new CodecError('BAD_LINK', 'broken or truncated');
      } else if (/^v1\.[A-Za-z0-9_-]+$/.test(text)) {
        snap = await decodeJamUrl(`#jam=${text}`);
        if (!snap) throw new CodecError('BAD_LINK', 'broken or truncated');
      } else {
        snap = decodeSession(text);
      }
      hydrateSession(snap);
      el.jamPaste.value = '';
      showExportError('');
    } catch (error) {
      showExportError(error instanceof CodecError ? `Not a valid jam (${error.code}).` : 'That did not decode — paste a jam link or .doggo.json text.');
    }
  }
  el.jamPasteLoad?.addEventListener('click', loadPastedJam);
  el.jamPaste?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      loadPastedJam();
    }
  });

  /* Desktop drop: a .doggo.json dragged onto the host screen loads the jam.
     The is-drop overlay is pointer-events:none, so the pad never sees it. */
  const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');
  el.hostScreen.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    el.hostScreen.classList.add('is-drop');
  });
  el.hostScreen.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && el.hostScreen.contains(event.relatedTarget)) return;
    el.hostScreen.classList.remove('is-drop');
  });
  el.hostScreen.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    el.hostScreen.classList.remove('is-drop');
    const file = [...(event.dataTransfer?.files ?? [])].find((item) => /\.(doggo\.)?json$/i.test(item.name));
    if (file) loadJamFile(file);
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
  function paintExportFormat() {
    if (el.exportWav) el.exportWav.textContent = exportFormat.toUpperCase();
  }
  el.exportSheet?.addEventListener('click', (event) => {
    const arrow = event.target.closest('[data-export-cycle]');
    if (!arrow) return;
    const index = EXPORT_FORMATS.indexOf(exportFormat);
    const next = (index + Number(arrow.dataset.exportCycle) + EXPORT_FORMATS.length) % EXPORT_FORMATS.length;
    exportFormat = EXPORT_FORMATS[next];
    pendingExport = null;
    paintExportFormat();
  });
  paintExportFormat();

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
  el.exportWav?.addEventListener('click', async () => {
    const { encodeAudioOffThread, exportFile, mp3Bytes, readRepeats, renderLoopAudio, wavBytes } =
      await loadExportLoop();
    // The share sheet lost its activation on the first try: this tap is a
    // fresh gesture, so save the already-rendered bytes — no re-render.
    if (pendingExport) {
      const pending = pendingExport;
      const result = await exportFile(pending.bytes, pending.filename, pending.mime);
      if (result === 'retry') {
        el.exportWav.textContent = 'Tap to save';
        return;
      }
      pendingExport = null;
      paintExportFormat();
      return;
    }
    const repeats = readRepeats(el.exportRepeats.value);
    if (!repeats) {
      showExportError('Use a whole number of repeats from 1 to 128.');
      return;
    }
    if (!globalThis.Tone) {
      showExportError('Tone.js is not loaded yet.');
      return;
    }
    const format = exportFormat;
    showExportError('');
    setControlEnabled(el.exportWav, false);
    el.exportWav.textContent = 'Rendering…';
    try {
      const rendered = await renderLoopAudio(globalThis.Tone, {
        ...exportSnapshot(),
        repeats,
        includeSamples: el.exportSamples ? !el.exportSamples.checked : false,
      });
      let bytes;
      let filename;
      let mime;
      if (format === 'mp3') {
        el.exportWav.textContent = 'Encoding…';
        bytes = await encodeAudioOffThread(rendered, { format: 'mp3', kbps: 192, lameSrc: LAME_SRC });
        if (!bytes) {
          // The worker could not run — encode inline and load lamejs here.
          await loadScript(LAME_SRC, 30000);
          bytes = mp3Bytes(rendered);
        }
        filename = 'jam-loop.mp3';
        mime = 'audio/mpeg';
      } else {
        bytes = (await encodeAudioOffThread(rendered, { format: 'wav' })) ?? wavBytes(rendered);
        filename = 'jam-loop.wav';
        mime = 'audio/wav';
      }
      const result = await exportFile(bytes, filename, mime);
      if (result === 'retry') {
        pendingExport = { bytes, filename, mime };
        el.exportWav.textContent = 'Tap to save';
        return;
      }
    } catch (error) {
      showExportError(error?.message || `Could not export the ${format.toUpperCase()}.`);
    } finally {
      setControlEnabled(el.exportWav, true);
      if (!pendingExport) paintExportFormat();
    }
  });

  /** Play/Stop is shared: the topbar button, the drum machine button, and guest toggles all land here. */
  function toggleTransport() {
    if (!audio) return;
    if (audio.engine.transportRunning) {
      audio.engine.stopTransport();
      audio.synth.releaseMatching('loop:');
      // boombap (gate + source.loop=true) rings forever without this — Stop
      // must silence recorded sampler voices exactly like synth ones.
      audio.sampler.releaseMatching('loop:');
      // The clock reset to tick 0: re-anchor every loop strip into the first
      // cycle, or a note armed at bar N stays silent for N bars after resume.
      for (const recorder of audio.loops.values()) recorder.rearm();
      highlightStep(-1);
      pulseNow(true);
      paintTransport(false);
    } else {
      audio.engine.startTransport();
      paintTransport(true);
      pulseNow(true);
    }
    publishHarmony();
  }

  el.transport.addEventListener('click', toggleTransport);
  el.drumTransport.addEventListener('click', toggleTransport);

  /* ---------- One sound path for the host pad and for guests ---------- */

  function paintTouch(id, point) {
    if (point) state.activeTouches.add(id);
    else state.activeTouches.delete(id);
    renderer.update(id, point);
    el.pad.classList.toggle('is-active', state.activeTouches.size > 0);
  }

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

  const hostPad = new TouchPad(el.pad, {
    locked: true,
    // Lite moves at ~21 Hz: fewer retriggers, captures and repaints per slide.
    throttleMs: lite?.coarseTouch ? 48 : undefined,
    onStart: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadDown(point);
        return;
      }
      soundTouch({ ...point, id: `host:${point.id}`, name: 'host', instrument: state.instrument, mode: state.mode });
    },
    onMove: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadMove(point);
        return;
      }
      // A finger keeps the instrument it came down on — an instrument switch
      // mid-hold must not re-voice it or write chord notes under the new pick.
      const held = padFingers.get(`host:${point.id}`);
      soundTouch({ ...point, id: `host:${point.id}`, name: 'host', instrument: held?.instrument ?? state.instrument, mode: state.mode });
    },
    onEnd: (point) => {
      if (state.padMode === 'sampler') return;
      if (state.padMode === 'fx') {
        fxPadUp(point);
        return;
      }
      const held = padFingers.get(`host:${point.id}`);
      soundTouch({ ...point, id: `host:${point.id}`, name: 'host', instrument: held?.instrument ?? state.instrument, mode: state.mode });
    },
  });
  applyPadTuning(state.padMode);

  function handleTouch(data) {
    heardPeer(data?.peerId);
    const id = `${data.peerId}:${data.id}`;
    soundTouch({ ...data, id });
    if (data.type !== 'move') {
      log(`${data.name ?? 'guest'} · ${data.type} · x=${data.x.toFixed(2)} y=${data.y.toFixed(2)}`, 'touch');
    }
  }

  function namedInstrument(value) {
    if (value === 'piano') return 'synth';
    return INSTRUMENT_IDS.includes(value) ? value : null;
  }

  function applyGuestEffect(data) {
    const effect = data?.effect;
    const instrument = namedInstrument(effect?.instrument);
    if (!effect || !instrument) return;
    const known = INSTRUMENT_FX[instrument]?.some((item) => item.id === effect.id);
    if (!known || !Number.isFinite(Number(effect.level))) return;
    const level = clampFx(effect.level);
    state.effects[instrument][effect.id] = level;
    audio?.bus.setEffect(instrument, effect.id, level);
    if (state.fxFor === instrument && !el.fxSheet.hidden) renderFxSliders();
    if (state.instrument === instrument) renderInstCtl();
    if ((instrument === 'bass' || instrument === 'kalimba') && effect.id === 'preset') syncPresetPick(instrument);
    queuePatch({ effects: { [instrument]: { [effect.id]: level } } });
    log(`${data.name ?? 'guest'} · ${instrument} ${effect.id} ${fxAmountLabel(level)}`, 'effect');
  }

  function applyGuestOctave(data) {
    const octave = data?.octave;
    const instrument = namedInstrument(octave?.instrument);
    if (!octave || !instrument || !Number.isFinite(Number(octave.value))) return;
    const value = Math.min(6, Math.max(1, Math.round(Number(octave.value))));
    state.octaves[instrument] = value;
    audio?.synth.setInstrumentOctave(instrument, value);
    if (state.fxFor === instrument && !el.fxSheet.hidden) renderFxSliders();
    if (state.instrument === instrument) renderInstCtl();
    queuePatch({ octaves: { [instrument]: value } });
    syncScaleGrid();
  }

  function applyGuestLevel(data) {
    const level = data?.level;
    const instrument = namedInstrument(level?.instrument);
    if (!level || !instrument || !Number.isFinite(Number(level.value))) return;
    const value = clampFx(level.value);
    state.levels[instrument] = value;
    audio?.bus.setLevel(instrument, value);
    if (state.fxFor === instrument && !el.fxSheet.hidden) renderFxSliders();
    if (state.instrument === instrument) renderInstCtl();
    queuePatch({ levels: { [instrument]: value } });
  }

  function applyGuestMaster(data) {
    const patch = data?.masterFx;
    if (!patch || typeof patch !== 'object') return;
    // The bipolar filter is owned by whoever last steered it — a guest who
    // vanishes mid-gesture then gets their leftover clamp reset on peer:leave.
    if (patch.cutoff !== undefined || patch.hipass !== undefined) {
      const peerId = data.peerId || 'guest';
      if (Number(patch.cutoff) > 0 || Number(patch.hipass) > 0) filterHolder = peerId;
      else if (filterHolder === peerId) filterHolder = null;
    }
    const sent = {};
    for (const key of ['cutoff', 'hipass', 'grit', 'wah', 'dub', 'volume']) {
      if (!Number.isFinite(Number(patch[key])) || masterDrag?.dataset?.master === key) continue;
      const value = clampFx(patch[key]);
      if (state.masterFx[key] !== value) {
        state.masterFx[key] = value;
        sent[key] = value;
      }
    }
    // The wah sweep is bipolar: clampFx would clip the dark half to 0.
    if (Number.isFinite(Number(patch.wahSweep))) {
      const value = Math.max(-1, Math.min(1, Number(patch.wahSweep)));
      if (state.masterFx.wahSweep !== value) {
        state.masterFx.wahSweep = value;
        sent.wahSweep = value;
      }
    }
    if (typeof patch.dubDiv === 'string' && FX_DUB_DIVISIONS.includes(patch.dubDiv) && state.masterFx.dubDiv !== patch.dubDiv) {
      state.masterFx.dubDiv = patch.dubDiv;
      sent.dubDiv = patch.dubDiv;
    }
    if (typeof patch.mode === 'string' && FX_MODES.includes(patch.mode)) setFxMode(patch.mode);
    if (!Object.keys(sent).length) return;
    applyMasterFx();
    syncMasterSliderInputs();
    queuePatch({ masterFx: sent });
  }

  function applyGuestHold(data) {
    const hold = data?.masterHold;
    if (!hold || typeof hold !== 'object') return;
    const peerId = data.peerId || 'guest';
    if (hold.hold) {
      const division = MASTER_DIVISIONS.has(hold.division) ? hold.division : '16n';
      masterHolder = peerId;
      state.masterFx.division = division;
      state.masterFx.hold = true;
      audio?.engine.masterFx?.setDivision(division);
      audio?.engine.masterFx?.setHold(true);
    } else if (masterHolder === peerId) {
      masterHolder = null;
      state.masterFx.hold = false;
      audio?.engine.masterFx?.setHold(false);
    } else {
      publishHarmony();
      return;
    }
    publishHarmony();
  }

  /** Guests write drum cells like the host brush: value + repeat expansion. */
  const drumGuestClusters = new Map(); // peerId → { before, timer }
  function applyGuestDrumSet(data) {
    const peer = data.peerId || 'guest';
    // A cluster folds one guest gesture (their drumSet flush batches) into
    // a single history entry — the window closes after 1.2 s of quiet.
    let cluster = drumGuestClusters.get(peer);
    if (!cluster) {
      cluster = { before: drumsSnapshot(), timer: 0 };
      drumGuestClusters.set(peer, cluster);
    }
    const list = Array.isArray(data.drumSet) ? data.drumSet : [data.drumSet];
    let changed = false;
    for (const entry of list) {
      const track = String(entry?.track ?? '');
      if (!TRACKS.some((item) => item.id === track)) continue;
      const step = Math.floor(Number(entry?.step));
      if (!(step >= 0 && step < state.drumSteps)) continue;
      const value = { on: Boolean(entry?.on), division: Number(entry?.division) === 3 ? 3 : 1 };
      for (const s of repeatTargets(state.drumRepeat, state.drumSteps, step)) {
        changed = setDrumCell(track, s, value) || changed;
      }
    }
    if (!changed) return;
    markDrumEdited();
    markDirty();
    queueDrumPush();
    clearTimeout(cluster.timer);
    cluster.timer = setTimeout(() => {
      drumGuestClusters.delete(peer);
      pushDrumEdit(peer, cluster.before, drumsSnapshot());
      syncHostHistory();
    }, 1200);
  }

  function handleControl(data) {
    heardPeer(data?.peerId);
    if (data.masterHold) applyGuestHold(data);
    if (data.masterFx) applyGuestMaster(data);
    if (data.drumSet) applyGuestDrumSet(data);
    if (typeof data.drumPreset === 'string' && DRUM_PRESETS[data.drumPreset]) {
      pickDrumPreset(data.drumPreset, data.peerId || 'host');
      log(`${data.name ?? 'guest'} · drums ${DRUM_PRESETS[data.drumPreset].label}`, 'drums');
    }
    if (data.drumClear) {
      clearDrums(data.peerId || 'host');
      log(`${data.name ?? 'guest'} · drums cleared`, 'drums');
    }
    if (data.drumMixFlag) {
      const mix = data.drumMixFlag.mix === 'mute' ? 'mute' : 'solo';
      const on = Boolean(data.drumMixFlag.on);
      const bucket = mix === 'mute' ? state.mute : state.solo;
      bucket.drums = on;
      if (on) (mix === 'mute' ? state.solo : state.mute).drums = false;
      paintMixFlags();
      applyMix();
      markDirty();
    }
    if (data.drumRepeat !== undefined) setDrumRepeat(data.drumRepeat, data.peerId || 'host');
    if (Number.isFinite(Number(data.drumLength))) {
      setSharedLength(Number(data.drumLength), {
        duplicate: data.duplicate === true,
        clearTail: data.clearTail === true,
        editor: data.peerId || 'host',
      });
    }
    if (Number.isFinite(Number(data.drumPitch))) setDrumPitch(Number(data.drumPitch));
    if (data.drumKit === 'kit1' || data.drumKit === 'kit2') {
      setDrumKit(data.drumKit);
      log(`${data.name ?? 'guest'} · drums ${data.drumKit === 'kit2' ? 'Kit 2' : 'Kit 1'}`, 'drums');
    }
    if (Number.isFinite(Number(data.bpmPreview))) previewSharedBpm(Number(data.bpmPreview));
    if (Number.isFinite(Number(data.bpm))) commitSharedBpm(Number(data.bpm));
    // Sampler pads — hits record into the peer's loop, previews never do.
    if (data.sampleHit) fireSample(data.peerId, String(data.sampleHit), { lagMs: data.lagMs, clientStep: data.clientStep });
    if (data.samplePreview) fireSample(data.peerId, String(data.samplePreview), { record: false });
    if (data.sampleAudition) {
      // A guest lane-key audition rides the same voice-addressed lease as the
      // host's own — its 'up' ends only the voice it started.
      const aud = data.sampleAudition;
      const audLane = String(aud.id ?? '');
      const audVoice = `smp:${data.peerId || 'guest'}:${audLane}:aud:${aud.pointerId ?? 0}`;
      if (aud.down) fireSample(data.peerId, audLane, { record: false, voiceId: audVoice });
      else audio?.sampler.release(audVoice);
    }
    if (data.sampleRelease) {
      const releaseId = String(data.sampleRelease);
      // Owner-scoped: a guest's finger-up must not cut another player's
      // still-held hit on the same pad.
      audio?.sampler.releasePad(releaseId, undefined, { owner: data.peerId || 'guest' });
      if (recorderFor(data.peerId)?.captureRelease(releaseId, data.lagMs, data.clientStep)) {
        markLoopDirty(data.peerId);
        refreshLoops(true);
      }
    }
    if (data.sampleSolo !== undefined) setSampleSolo(data.peerId, Boolean(data.sampleSolo));
    if (data.sampleClear) eraseSampleHits(data.peerId, String(data.sampleClear));
    if (data.sampleTune) {
      const tune = data.sampleTune;
      applySampleTune(
        data.peerId,
        String(tune.sample),
        { pitch: tune.pitch, stretch: tune.stretch, volume: tune.volume },
        'move',
      );
    }
    if (data.sampleTuneDone) {
      const tune = data.sampleTuneDone;
      // 'quiet' commits (e.g. a guest reset) skip the audition.
      applySampleTune(
        data.peerId,
        String(tune.sample),
        { pitch: tune.pitch, stretch: tune.stretch, volume: tune.volume },
        tune.quiet ? 'set' : 'end',
      );
    }
    if (data.preview) {
      previewRoll(Boolean(data.preview.down), data.preview.midi, data.preview.pointerId, data.peerId || 'guest', data.preview.instrument);
      return;
    }
    applyGuestEffect(data);
    applyGuestLevel(data);
    applyGuestOctave(data);
    if (data.eraseNote && audio) {
      const voiceId = String(data.eraseNote);
      const ownerId = ownerOfVoice(voiceId);
      if (ownerId != null) {
        rememberEdit(data.peerId, [ownerId]);
        adoptAutoIds([voiceId]);
        audio.loops.get(ownerId).removeNote(voiceId);
        markLoopDirty(ownerId);
        refreshLoops();
      }
    }
    if (data.snap) {
      applySnap(data.peerId, data.snap.scope, data.snap.instrument, data.snap.steps);
    }
    // A guest's record snap is private: it lands only on that peer's
    // recorder — never state.snapSteps, never a broadcast. snapByPlayer
    // keeps it for a mid-session rig rebuild (recorders are re-created).
    if (data.snapSteps !== undefined) {
      snapByPlayer.set(data.peerId, data.snapSteps);
      recorderFor(data.peerId)?.setSnapSteps(data.snapSteps);
    }
    /* Cluster gestures from the strip — strictly the guest's own recorder. */
    if (data.clusterShift && audio) {
      applyClusterShift(data.peerId, data.clusterShift.voices, data.clusterShift.delta, `g|${data.peerId}|${data.clusterShift.drag ?? ''}`);
    }
    if (data.clusterResize && audio) {
      applyClusterResize(data.peerId, data.clusterResize.voices, data.clusterResize.duration, `g|${data.peerId}|${data.clusterResize.drag ?? ''}`);
    }
    if (Array.isArray(data.clusterRemove) && data.clusterRemove.length && audio) {
      applyClusterRemove(data.peerId, data.clusterRemove);
    }
    // Keyboard multi-delete from the note roll — same batched own-recorder
    // path as a cluster wipe, so it lands as one undo step.
    if (Array.isArray(data.eraseNotes) && data.eraseNotes.length && audio) {
      applyClusterRemove(data.peerId, data.eraseNotes);
    }
    if (Array.isArray(data.moveGroup) && data.moveGroup.length && audio) {
      moveSharedGroup(data.peerId, data.moveGroup);
    }
    if (Array.isArray(data.duplicateNotes) && data.duplicateNotes.length && audio) {
      duplicateShared(data.peerId, data.duplicateNotes.map(String));
    }
    if (Array.isArray(data.resizeGroup) && data.resizeGroup.length && audio) {
      resizeShared(data.peerId, data.resizeGroup);
    }
    if (data.moveNote && audio) {
      const move = data.moveNote;
      const voiceId = String(move?.voiceId ?? '');
      const ownerId = ownerOfVoice(voiceId);
      if (ownerId != null) {
        rememberEdit(data.peerId, [ownerId]);
        adoptAutoIds([voiceId]);
        audio.loops.get(ownerId).moveNote(voiceId, {
          step: move.step,
          x: move.x,
          degree: move.degree,
          midi: move.midi,
          duration: move.duration,
          sample: move.sample,
        });
        markLoopDirty(ownerId);
        refreshLoops();
      }
    }
    if (data.addNote && audio) {
      const add = data.addNote;
      const instrument = add?.instrument === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : namedInstrument(add?.instrument);
      if (instrument && Number.isFinite(Number(add.step)) && Number.isFinite(Number(add.x))) {
        rememberEdit(data.peerId, [data.peerId]);
        writePlacedNotes(recorderFor(data.peerId), {
          step: add.step,
          instrument,
          x: add.x,
          y: Number.isFinite(Number(add.y)) ? Number(add.y) : 0.55,
          degree: add.degree,
          midi: add.midi,
          sample: add.sample,
          duration: add.duration,
        });
        ensureTransport();
        markLoopDirty(data.peerId);
        refreshLoops();
      }
    }
    if (data.history === 'undo' && audio) undoOwn(data.peerId);
    if (data.history === 'undo-all' && audio) undoAll(data.peerId);
    if (data.history === 'redo' && audio) redoOwn(data.peerId);
    if (data.history === 'drum-undo' && audio) undoDrums();
    if (data.history === 'drum-redo' && audio) redoDrums();
    if (data.history === 'redo-all' && audio) redoAll(data.peerId);
    if (data.transport === 'toggle' && audio) toggleTransport();
    if (data.syncRequest) socket.broadcastSnapshot();
    // 'show' needs the full map — a partial push would leave the sheet stale.
    if (data.erase === 'show' && audio) {
      markAllLoopsDirty();
      refreshLoops();
    }
    // A clear control carries `instrument` as its scope, not a pick — feeding
    // it here would fake a `guest → inst` switch for fromEditor/'inst' clears.
    const instrument = data.loop === 'clear' ? null : namedInstrument(data.instrument);
    if (instrument) {
      state.lastRemote = { peerId: data.peerId, name: data.name, instrument };
      log(`${data.name ?? 'guest'} → ${instrument}`, 'tone');
    }
    if (!data.loop || !audio) return;
    const recorder = recorderFor(data.peerId);
    if (!recorder) return;
    if (data.loop === 'record') {
      ensureTransport();
      recorder.start();
      markLoopDirty(data.peerId);
      log(`${data.name ?? 'guest'} is recording a loop`, 'loop');
    }
    if (data.loop === 'stop') {
      recorder.stop();
      markLoopDirty(data.peerId);
      refreshLoops();
      flushLoopPush();
      log(`${data.name ?? 'guest'} loop paused, ${recorder.length} events`, 'loop');
    }
    if (data.loop === 'clear') {
      const scoped = data.fromEditor || data.scope === 'mine' || data.scope === 'inst';
      if (scoped) {
        // Editor 'clear inst', the popover's 'inst' row and the panel tap all
        // stay in your own loop; clearing everyone's takes the held clear-all.
        const instrument =
          data.fromEditor || data.scope === 'inst'
            ? data.instrument === SAMPLER_INSTRUMENT
              ? SAMPLER_INSTRUMENT
              : namedInstrument(data.instrument)
            : null;
        const target = recorderFor(data.peerId);
        const has = instrument
          ? target?.notes().some((note) => storedInstrument(note.instrument) === instrument)
          : target?.length;
        if (has) {
          rememberEdit(data.peerId, [data.peerId]);
          if (instrument) target.clearInstrument(instrument);
          else target.clear();
          markLoopDirty(data.peerId);
        }
      } else {
        const targets = snapshotOf(audio.loops.keys());
        if (targets.some((target) => target.events?.length)) pushEdit(data.peerId, targets);
        for (const target of audio.loops.values()) target.clear();
        markAllLoopsDirty();
      }
      refreshLoops();
      flushLoopPush();
      log(`${data.name ?? 'guest'} cleared ${data.scope === 'mine' ? 'their loop' : data.fromEditor || data.scope === 'inst' ? `${data.instrument || 'notes'} in their loop` : 'all loops'}`, 'loop');
    }
    state.lastRemote = {
      peerId: data.peerId,
      name: data.name,
      instrument: instrument ?? state.lastRemote?.instrument ?? null,
      loop: data.loop,
      length: recorder.length,
      recording: recorder.isRecording,
    };
  }

  function clearPeer(peerId) {
    const prefix = `${peerId}:`;
    for (const id of [...state.activeTouches]) {
      if (id.startsWith(prefix)) paintTouch(id, null);
    }
    audio?.synth.releaseMatching(prefix);
    for (const id of [...previewHolds.keys()]) {
      if (id.startsWith(`preview:${prefix}`)) previewHolds.delete(id);
    }
    // A leaving peer can't hold SOLO or keep a live pad voice ringing.
    setSampleSolo(peerId, false);
    audio?.sampler.releaseMatching(`smp:${peerId}:`);
    // A finger still down when the peer vanished leaves an open take — close
    // it with a synthetic note-off at the last known position.
    const recorder = audio?.loops.get(peerId);
    for (const [id, finger] of [...padFingers]) {
      if (!id.startsWith(prefix)) continue;
      padFingers.delete(id);
      recorder?.capture({
        id,
        type: 'up',
        direction: 'up',
        instrument: finger.instrument,
        mode: 'single',
        x: finger.x,
        y: finger.y,
      });
    }
    markLoopDirty(peerId);
    queueLoopPush();
  }

  /* ---------- Socket ---------- */

  let session = null;
  let joinUrl = '';
  let reopening = false;
  let dialing = false;

  socket.on('connect', () => {
    el.socketStatus.textContent = 'socket: online';
    el.socketStatus.dataset.state = 'online';
    // A reconnect is a brand-new server socket — the old session is gone,
    // so open a fresh room instead of showing a dead join code.
    if (session && !reopening) reopenSession();
    // Server woke after the first dial timed out (Render free sleep can
    // outlast the 75 s budget) — claim a room now instead of staying solo.
    else if (!session && !dialing) openSession();
  });
  socket.on('disconnect', () => {
    el.socketStatus.textContent = 'socket: offline';
    el.socketStatus.dataset.state = 'error';
  });
  socket.on('connect_error', () => {
    // Still dialing — a cold backend can take a while to wake.
    el.socketStatus.textContent = 'socket: connecting…';
    el.socketStatus.dataset.state = 'pending';
  });

  /* The header stamp is 168px for crispness at thumbnail size; the invite
     sheet re-renders the same link at 512px so a camera can scan it across
     the room. */
  async function paintJoinQr(url) {
    // The library can take seconds on a cold CDN — mark the boxes while it
    // downloads so the empty white square doesn't read as broken.
    for (const box of [el.qr, el.shareQr]) {
      if (!box) continue;
      box.classList.add('qr-loading');
      box.textContent = 'QR';
    }
    try {
      await loadScript(QR_SRC, 15000);
      const QRCode = globalThis.QRCode;
      if (!QRCode) throw new Error('QR library failed to load');
      for (const [box, size] of [[el.qr, 168], [el.shareQr, 512]]) {
        if (!box) continue;
        box.classList.remove('qr-loading');
        box.replaceChildren();
        new QRCode(box, {
          text: url,
          width: size,
          height: size,
          colorDark: '#06231d',
          colorLight: '#ffffff',
          correctLevel: QRCode.CorrectLevel.M,
        });
        /* qrcode.js swaps its canvas for a data-URI <img> only after an async
           probe that can stall — then the raw 512px canvas stays visible and
           the card crops the finder patterns off. Do the swap synchronously. */
        const canvas = box.querySelector('canvas');
        if (canvas) {
          const img = document.createElement('img');
          img.src = canvas.toDataURL('image/png');
          img.alt = 'Scan me!';
          box.replaceChildren(img);
        }
      }
    } catch (error) {
      for (const box of [el.qr, el.shareQr]) box?.classList.remove('qr-loading');
      el.qr.textContent = 'QR unavailable';
      log(error.message, 'qr');
    }
  }

  /* Session code and join link are duplicated on the invite sheet — not
     every camera reads QR, so the text stays visible next to it. */
  function paintInvite() {
    el.code.textContent = session.code;
    el.codeBig.textContent = session.code;
    el.joinUrl.textContent = joinUrl;
    el.joinUrl.title = joinUrl;
    el.joinUrlBig.textContent = joinUrl;
    // Real values landed — stop the placeholder pulse in the header/sheet.
    for (const node of [el.code, el.codeBig, el.joinUrl, el.joinUrlBig]) {
      node?.classList.remove('is-pending');
    }
  }

  /** After a reconnect the server has already dropped the room: open a new one. */
  async function reopenSession() {
    reopening = true;
    try {
      session = await socket.createSession();
    } catch (error) {
      log(error.message, 'net');
      reopening = false;
      return;
    }
    joinUrl = await guestJoinUrl(session.code);
    paintInvite();
    for (const peerId of [...state.peers.keys()]) clearPeer(peerId);
    state.peers.clear();
    setPeers();
    if (masterHolder) {
      masterHolder = null;
      state.masterFx.hold = false;
      audio?.engine.masterFx?.setHold(false);
    }
    // Every peer is gone with the old room — a leftover guest filter opens.
    if (filterHolder && filterHolder !== 'host') {
      filterHolder = null;
      state.masterFx.cutoff = 0;
      state.masterFx.hipass = 0;
      audio?.engine.masterFx?.setCutoff(0);
      audio?.engine.masterFx?.setHipass(0);
    }
    if (audio) {
      for (const [playerId, recorder] of audio.loops) {
        // 'saved:' loops came from a file/link, not the dead room — keep them.
        if (playerId === 'host' || playerId.startsWith('saved:')) continue;
        recorder.clear();
        audio.loops.delete(playerId);
      }
      // The gone peers' loops left the map — only a full push drops them
      // from #shared.loopNotes for the guests who reconnect.
      markAllLoopsDirty();
      queueLoopPush();
    }
    publishHarmony();
    paintJoinQr(joinUrl);
    log(`reconnected — new session ${session.code}`, 'net');
    reopening = false;
  }
  socket.on(EVENTS.touch, handleTouch);
  socket.on(EVENTS.control, handleControl);
  // The guest's clock probe: bounce the timestamp straight back so they can
  // measure the true guest→host→guest RTT and anchor their playhead /
  // stamps at RTT/2 instead of a self-referential drift estimate.
  socket.on(EVENTS.ping, ({ peerId, t0 } = {}) => {
    heardPeer(peerId);
    if (peerId && Number.isFinite(Number(t0))) socket.pong(peerId, t0);
  });
  socket.on(EVENTS.peerJoin, ({ peerId, name }) => {
    state.peers.set(peerId, name);
    heardPeer(peerId);
    setPeers();
    // Full snapshot: a late joiner gets drums and loopNotes too, not just the harmony patch.
    socket.broadcastSnapshot();
    pulseNow(true);
    log(`${name} joined`, 'guest');
  });
  socket.on(EVENTS.peerLeave, ({ peerId, name }) => {
    state.peers.delete(peerId);
    setPeers();
    lastHeard.delete(peerId);
    clearPeer(peerId);
    audio?.synth.releaseMatching(`preview:${peerId}`);
    // A guest who leaves mid-recording never sends the note-off: close their
    // open takes so the loop does not replay an endless note.
    audio?.loops.get(peerId)?.stop();
    markLoopDirty(peerId);
    refreshLoops();
    if (masterHolder === peerId) {
      masterHolder = null;
      state.masterFx.hold = false;
      audio?.engine.masterFx?.setHold(false);
      publishHarmony();
    }
    // A socket that dies mid-gesture never sends the filter release — open
    // the master filter if the gone peer was the one steering it.
    if (filterHolder === peerId) {
      filterHolder = null;
      state.masterFx.cutoff = 0;
      state.masterFx.hipass = 0;
      audio?.engine.masterFx?.setCutoff(0);
      audio?.engine.masterFx?.setHipass(0);
      publishHarmony();
    }
    log(`${name ?? peerId} left`, 'guest');
  });

  function paintTransport(running) {
    for (const button of [el.transport, el.drumTransport]) {
      if (!button) continue;
      paintIconButton(button, running ? 'stop' : 'play', running ? 'Stop' : 'Play');
      button.classList.toggle('is-on', Boolean(running));
    }
  }

  function paintHostActions() {
    paintIconButton(el.loop, 'loop', 'Rec');
    el.loopUndo.replaceChildren(chipIcon('undo'));
    el.loopRedo.replaceChildren(chipIcon('redo'));
    el.loopClear.replaceChildren(chipIcon('erase'));
    el.loopClear.setAttribute('aria-label', 'Clear notes…');
    el.loopClear.title = 'Clear notes…';
    el.loopClear.setAttribute('aria-haspopup', 'menu');
    el.loopClear.setAttribute('aria-expanded', 'false');
    paintIconButton(el.notes, 'notes', 'Edit notes');
    paintIconButton(el.bars, 'bars', barCountLabel(state.noteSteps));
    paintIconButton(el.drumsOpen, 'edit', 'Edit drums');
    paintIconButton(el.noteUndo, 'undo', 'Undo');
    paintIconButton(el.noteUndoAll, 'undo', 'Undo all');
    paintIconButton(el.noteRedo, 'redo', 'Redo');
    paintIconButton(el.noteClear, 'erase', 'clear inst');
    el.modeRow?.querySelectorAll('[data-mode]').forEach((chip) => {
      paintIconButton(chip, chip.dataset.mode === 'chords' ? 'chords' : 'notes', chip.dataset.mode === 'chords' ? 'Chords' : 'Notes');
    });
    const padNotesChip = el.padMode?.querySelector('[data-padmode="notes"]');
    const padFxChip = el.padMode?.querySelector('[data-padmode="fx"]');
    const padSamplerChip = el.padMode?.querySelector('[data-padmode="sampler"]');
    if (padNotesChip) paintIconButton(padNotesChip, 'notes', 'Keys');
    if (padFxChip) paintIconButton(padFxChip, 'scissors', 'FX');
    if (padSamplerChip) paintIconButton(padSamplerChip, 'sampler', 'SMP');
    if (el.sampleEdit) paintIconButton(el.sampleEdit, 'edit', 'Tune');
    paintIconButton(el.notesClose, 'done', 'Done');
    paintIconButton(el.fxSheetClose, 'done', 'Done');
    paintIconButton(el.exportOpen, 'floppy', 'Save & Load');
    el.exportOpen?.setAttribute('aria-label', 'Save & Load');
    paintIconButton(el.saveOpen, 'floppy', 'Save & Load');
    el.saveOpen?.setAttribute('aria-label', 'Save & Load');
    el.topbar?.querySelector('[data-action="back"]')?.replaceChildren(chipIcon('xmark'));
    document.querySelectorAll('#host-screen [data-inst-cycle]').forEach((arrow) => {
      arrow.replaceChildren(chipIcon(Number(arrow.dataset.instCycle) < 0 ? 'prev' : 'next'));
    });
    document.querySelectorAll('#host-export-sheet [data-export-cycle]').forEach((arrow) => {
      arrow.replaceChildren(chipIcon(Number(arrow.dataset.exportCycle) < 0 ? 'prev' : 'next'));
    });
    paintTransport(Boolean(audio?.engine.transportRunning));
  }

  paintHostActions();
  paintDrumEditRows();
  paintDrumKit();
  paintDrumLength();
  if (el.drumPitchLabel) el.drumPitchLabel.textContent = drumPitchLabel();
  renderRootChips();
  renderDrumPresets();
  publishDrums();
  renderDrumFx();
  paintLitePill();
  el.hostScreen.classList.toggle('is-lite', effLite());
  paintInstruments(el.instruments, state.instrument);
  paintSecValues();
  paintMixFlags();
  renderInstCtl();
  syncModeChrome();
  setPeers();
  requestAnimationFrame(() => renderer.resize());

  /** DOM writes in the background session dial must stop once the view is
   *  torn down (Back pressed while the server still sleeps). */
  let destroyed = false;

  /* A jam carried in from the role screen / #jam= link hydrates BEFORE the
     socket finishes waking — Render's free tier can sleep 30–50 s and the
     user should see their jam the whole time, not a default empty host.
     The broadcasts inside hydrate no-op until the session exists; the
     connect continuation below re-publishes so late joiners get them. */
  if (hydrate) {
    try {
      hydrateSession(hydrate);
    } catch {
      log('the shared jam could not be read — starting empty', 'jam');
    }
  }
  if (autoStart) beginAudio();

  /**
   * The socket dials in the background — host UI, the hydrated jam and the
   * export sheet stay usable while the server wakes (or never answers). A
   * failure downgrades to an honest "solo" pill instead of tearing the
   * host down and stranding the loaded jam; a late 'connect' retries it.
   */
  function openSession() {
    if (destroyed || session || dialing) return;
    dialing = true;
    socket
      .createSession()
      .then(async (open) => {
        if (destroyed) return;
        session = open;
        joinUrl = await guestJoinUrl(session.code);
        if (destroyed) return;
        paintInvite();
        // Republish: pre-session broadcasts were no-ops, so guests joining
        // from here on get the (possibly hydrated) state, not boot defaults.
        publishHarmony();
        publishDrums();
        if (audio) {
          markAllLoopsDirty();
          queueLoopPush();
        }
        pulseNow(true);
        await paintJoinQr(joinUrl);
        if (!destroyed) log(`session ${session.code} is open`, 'net');
      })
      .catch((error) => {
        if (destroyed) return;
        el.socketStatus.textContent = 'socket: offline — solo jam';
        el.socketStatus.dataset.state = 'error';
        for (const node of [el.code, el.codeBig]) {
          if (!node) continue;
          node.textContent = 'solo';
          node.classList.remove('is-pending');
        }
        for (const node of [el.joinUrl, el.joinUrlBig]) {
          if (!node) continue;
          node.textContent = 'offline — guests cannot join';
          node.classList.remove('is-pending');
        }
        log(`offline (${error.message}) — hosting solo`, 'net');
      })
      .finally(() => {
        dialing = false;
      });
  }
  el.socketStatus.textContent = 'socket: connecting…';
  el.socketStatus.dataset.state = 'pending';
  openSession();
  markScrollEdges(document.querySelector('.host-tools'), 'y');
  markPageEdges();

  let parked = null;
  let parkGen = 0;
  let parkTimer = 0;
  /** Raw-context 'statechange' unsubscribe — iOS 'interrupted' handling. */
  let contextWatch = null;
  /** True while the context sits 'interrupted' — the next gesture resumes. */
  let audioInterrupted = false;
  /** Last snap pick per player — guests' snaps arrive via {snapSteps} and
   * must survive an in-place rig rebuild (recorders are re-created). */
  const snapByPlayer = new Map();

  /* An interrupted context (iOS call/Siri overlay) resumes only inside a
   * user gesture — the first pointerdown after it lands. Capture phase so
   * it fires ahead of the pad's own handlers. */
  function tryResumeInterrupted() {
    if (!audioInterrupted) return;
    audioInterrupted = false;
    void audio?.engine.resumeContext();
  }
  el.hostScreen?.addEventListener('pointerdown', tryResumeInterrupted, { capture: true });

  function forgetFingers() {
    hostPad.releaseHeld();
    fxFingers.clear();
    samplerUi.releaseAll();
    previewHolds.clear();
    audio?.sampler.stopAll();
    for (const id of [...state.activeTouches]) paintTouch(id, null);
    setLabel('—');
  }

  function beginPark() {
    if (!audio?.engine.started || parked) return;
    const gen = ++parkGen;
    parked = {
      gen,
      transport: audio.engine.transportRunning,
      drums: audio.drums.running,
      gain: audio.engine.duckMaster(0.18),
      effects: JSON.parse(JSON.stringify(state.effects)),
      levels: { ...state.levels },
    };
    forgetFingers();
    audio.synth.silence();
    audio.drums.silence();
    clearTimeout(parkTimer);
    parkTimer = setTimeout(() => {
      if (!audio || gen !== parkGen || !parked || document.visibilityState !== 'hidden') return;
      try {
        if (parked.transport) audio.engine.stopTransport();
        if (parked.drums) audio.drums.stop();
      } catch {
        // The context had already paused.
      }
      audio.synth.silence();
      audio.drums.silence();
      highlightStep(-1);
    }, 180);
  }

  async function beginWake() {
    if (!parked || !audio?.engine.started) return;
    const snapshot = parked;
    parked = null;
    parkGen += 1;
    clearTimeout(parkTimer);
    // The parked stretch must not read as distress — drop the baselines.
    resetAutoLiteBaseline();
    await audio.engine.resumeContext();
    if (document.visibilityState === 'hidden') {
      beginPark();
      return;
    }
    state.effects = snapshot.effects;
    state.levels = { ...state.levels, ...snapshot.levels };
    applyStoredEffects();
    renderDrumFx();
    audio.synth.silence();
    audio.engine.rewindTransport();
    for (const recorder of audio.loops.values()) recorder.rearm();
    if (snapshot.drums) audio.drums.start();
    audio.engine.restoreMaster(snapshot.gain, 0.18);
    if (snapshot.transport) {
      audio.engine.startTransport();
      paintTransport(true);
      // The transport rewound to 0 while guests interpolated ahead — a
      // reliable pulse re-anchors their playhead.
      pulseNow(true);
    } else {
      paintTransport(false);
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      // IDB may not commit on background timers — the localStorage lane is.
      emergencySave();
      // A parked lane audition would wake into a drone — its key-up already
      // happened while the page was away.
      releaseLaneAuditions();
      beginPark();
    } else beginWake();
  }

  document.addEventListener('visibilitychange', onVisibility);

  /**
   * Window-level barrier for the cases visibilitychange misses: a blur or
   * pagehide while the tab still reads 'visible'. Held fingers release NOW
   * — no park, no transport stop: guests keep playing, and a window that
   * comes back finds the jam exactly where it was.
   */
  function releaseHeldInputs() {
    hostPad.releaseHeld();
    fxFingers.clear();
    samplerUi.releaseAll();
    // Held roll auditions release too — a blur must not leave a preview
    // voice pinned open.
    for (const id of [...previewHolds.keys()]) {
      if (!id.startsWith('preview:host:')) continue;
      previewHolds.delete(id);
      audio?.synth.release(id);
    }
    releaseLaneAuditions();
  }

  /** End every open lane-key audition — blur/hidden never delivers the up. */
  function releaseLaneAuditions() {
    for (const [pointerId, lane] of [...laneAuditions.entries()]) {
      laneAuditions.delete(pointerId);
      audio?.sampler.release(`smp:host:${lane}:aud:${pointerId}`);
    }
  }
  const onWindowGone = () => releaseHeldInputs();
  window.addEventListener('pagehide', onWindowGone);
  window.addEventListener('blur', onWindowGone);

  const view = {
    get code() {
      // The session dials in the background — '' until it lands (or 'solo'
      // offline). main.js may still be awaiting enterHost's return here.
      return session?.code ?? '';
    },
    get joinUrl() {
      return joinUrl;
    },
    get audio() {
      return audio;
    },
    get harmony() {
      return { root: state.root, scale: state.scale, audioReady: state.audioReady, audioError: state.audioError };
    },
    get effects() {
      return state.effects;
    },
    get masterFx() {
      return { ...state.masterFx };
    },
    get bpm() {
      return state.bpm;
    },
    /** Test hook: the live preview tempo while a pill hold or sheet drag is
     * in flight — null once the gesture commits. */
    get tempoPreview() {
      return previewBpmValue;
    },
    get socket() {
      return socket;
    },
    /** Test hook: the voice watchdog — sweep()/actions expose the kills. */
    get watchdog() {
      return watchdog;
    },
    /** Test hook: peerId → last inbound ms — the watchdog's TTL input. */
    get lastHeard() {
      return lastHeard;
    },
    get drumSteps() {
      return state.drumSteps;
    },
    get noteSteps() {
      return audio?.loops.get('host')?.loopSteps ?? state.noteSteps;
    },
    /** Test hook: parked drum tail cells + hidden note bars — what the
     * length sheet's Restore can recall on the next grow. */
    get lengthStash() {
      return { drums: drumStashCount(), notes: [...(audio?.loops.values() ?? [])].reduce((n, r) => n + r.droppedCount, 0) };
    },
    drumHits(track = 'kick') {
      return (state.grid[track] || []).filter((slot) => slot.on).length;
    },
    get lastRemote() {
      return state.lastRemote;
    },
    get label() {
      return el.label.textContent;
    },
    get liteMode() {
      return effLite();
    },
    setLiteMode,
    get autoLiteStage() {
      return autoLiteStage;
    },
    /** Test hook: feed one synthetic underrun sample into the adaptation
     * state machine (bypasses the webdriver/param gates, not the lock). */
    autoLiteSample(sample) {
      autoLiteTick(sample);
      return autoLiteStage;
    },
    loopFor(playerId) {
      return audio?.loops.get(playerId) ?? null;
    },
    /** Test hook: the docked rhythm strip (setData/tick) for DOM probes. */
    get strip() {
      return strip;
    },
    /** Test hook: the codec-input snapshot — what autosave/files store. */
    sessionSnapshot,
    /** Test hook: hydrate a decoded doc or loose snapshot mid-session. */
    hydrateSession,
    get userEdited() {
      return userEdited;
    },
    get dirtyTrace() {
      return dirtyTrace;
    },
    flushAutosave,
    get history() {
      return {
        own: Object.fromEntries([...ownPast].map(([id, stack]) => [id, stack.length])),
        global: globalPast.length,
        future: Object.fromEntries([...ownFuture].map(([id, stack]) => [id, stack.length])),
      };
    },
    /** main.js's only way to surface a message on the host screen —
     *  e.g. a #jam= link pasted over a running host that fails to decode. */
    notify(text) {
      showLiteToast(text);
      log(text, 'jam');
    },
    destroy() {
      destroyed = true;
      landscapeMq.removeEventListener('change', placeLandscapeChrome);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onTempoEscape);
      window.removeEventListener('pagehide', emergencySave);
      window.removeEventListener('pagehide', onWindowGone);
      window.removeEventListener('blur', onWindowGone);
      el.hostScreen?.removeEventListener('pointerdown', tryResumeInterrupted, { capture: true });
      contextWatch?.();
      contextWatch = null;
      emergencySave();
      clearTimeout(autosaveTimer);
      autosaveTimer = 0;
      clearInterval(autoLiteTimer);
      clearTimeout(parkTimer);
      clearTimeout(previewRampTimer);
      clearTimeout(drumPushTimer);
      clearTimeout(loopPushTimer);
      clearTimeout(patchTimer);
      clearTimeout(rollPaintTimer);
      // An open popover would outlive the screen it is anchored to.
      clearPop?.close();
      // Same for a length-button hold armed but not yet fired.
      cancelBarsHold();
      for (const cancel of cancelLengthHolds) cancel();
      drumGrid.destroy();
      hostPad.destroy();
      samplerUi.destroy();
      watchdog?.stop();
      watchdog = null;
      if (audio) {
        for (const recorder of audio.loops.values()) recorder.clear();
        audio.drums.dispose();
        audio.synth.dispose();
        audio.sampler.dispose();
        audio.bus.dispose();
        audio.drumsFx.dispose();
        audio.engine.dispose();
      }
      audio = null;
      renderer.destroy();
      socket.disconnect();
      if (globalThis.__jam === view) delete globalThis.__jam;
    },
  };

  globalThis.__jam = view;
  return view;
}
