/**
 * Builds research/*.md — a 10-part, self-contained architecture package for
 * an external deep-research model (Gemini Deep Research). Each document is
 * a narrative section plus the full source of the files it covers, so no
 * repository access is needed on the other side. Re-run after code changes:
 *   node scripts/make-research-docs.mjs
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'research');

const src = (file) => readFileSync(path.join(ROOT, file), 'utf8');
const lines = (text) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

const LANG = { '.js': 'js', '.mjs': 'js', '.ts': 'ts', '.html': 'html', '.css': 'css', '.json': 'json', '.md': 'md' };

function embed(file) {
  const text = src(file);
  const lang = LANG[path.extname(file)] ?? '';
  return `\n## \`${file}\` — ${lines(text)} lines\n\n\`\`\`${lang}\n${text}\`\`\`\n`;
}

function build({ file, title, body, embeds = [] }) {
  const content = [`# ${title}\n`, body.trimEnd(), '\n', ...embeds.map(embed)].join('\n');
  writeFileSync(path.join(OUT, file), content);
  return { file, bytes: content.length };
}

/* ---------------------------------------------------------------- docs -- */

const docs = [
  {
    file: '00-overview.md',
    title: 'DoggoJam — Architecture Research Package, Part 0: Overview',
    body: `
> You are analyzing the architecture of **DoggoJam**, a real-time collaborative
> music web app. This document is part 0 of a 10-part package
> (\`research/00-overview.md\` … \`research/09-network-server-testing.md\`).
> Each part embeds the full source of the files it covers — the package is
> self-contained, no repository access is required. When parts disagree,
> embedded source wins over narrative.

## What the app is

Phones of several players become XY touch controllers ("guests" /
"controllers"); one machine — the **host** — renders all audio in the browser
via Tone.js and also plays on the same XY pad. A Socket.io server relays
touches and control edits; it stores no audio state — the host is the single
source of truth for loops, harmony, levels and transport.

- Guests send normalized coordinates \`x, y ∈ [0,1]\` + touch type
  (down/move/up), plus discrete and continuous control edits.
- The host voices every touch — its own and guests' — into a shared loop
  recorder (16/32/64 sixteenth-note bars), drums, sampler pads and five
  melodic instruments (pad, bass, organ, kalimba, synth).
- Loop contents are broadcast to guests (\`host:state\` patches + snapshot on
  join); the Notes editor everywhere shows the same shared session.
- A **Lite mode** targets weak hosts: 24 kHz AudioContext, reduced polyphony,
  no convolver/delay/chorus FX, cheaper pad rendering — flags live in
  \`effects.js\` (\`LITE\`) and \`engine.js\`.

## Module map

| Layer | Files | Owns |
|---|---|---|
| Role router / boot | \`src/main.js\`, \`index.html\` | Splash, role select, lazy Tone.js load, lazy view imports |
| Host view | \`src/views/host.js\` (~3.7k lines) | The whole host screen: pad, sheets, recorder UI, guest intake, export |
| Controller view | \`src/views/controller.js\` | Guest pad, mirrored sheets, control emit |
| Audio engine | \`src/audio/engine.js\` | AudioContext (incl. lite 24 kHz swap), master bus, transport BPM |
| Voices | \`src/audio/synth.js\` (~2.4k) | Instrument voices, scales/chords, \`resolveGesture\`, \`PerformanceRecorder\` |
| FX / mix | \`src/audio/effects.js\` | Per-instrument buses, effect slots, master FX, level defaults |
| Rhythm | \`src/audio/drums.js\` | TR-808 sample kit, pattern grid, drum bus |
| Sampler | \`src/audio/sampler.js\` | One-shot/gate/sample-lock pads, pitch/stretch/volume edits |
| Composition | \`src/audio/auto-bass.js\` | Chord-span detection + deterministic bass-line generation |
| Export | \`src/audio/export-loop.js\` | Offline-render the loop to a downloadable file |
| UI widgets | \`src/ui/*.js\` | TouchPad canvas, note-roll editor, drum/sample grids, sheets |
| Network | \`src/network/socket.js\`, \`server/server.js\` | Protocol, rooms, capacity gate, static whitelist |

## Threads and clocks worth knowing

- Everything audio is scheduled on the **Web Audio render thread** via Tone.js
  Transport (16th-note grid). The UI thread only *arms* events — lookAhead is
  20 ms full / 50 ms lite.
- The loop recorder stores **degrees, not midis**, so strips transpose when
  the session key changes; playback resolves degrees → midis against the
  live scale each tick.
- Touchpad drawing is a canvas loop on the UI thread (~60 fps full,
  ~30 fps lite), note dots baked into an offscreen layer in lite mode.
- All timing-critical emits are volatile (touch move, continuous controls,
  transport pulse); discrete edits ride reliable sockets with client-side
  throttle/coalescing (~50 ms) keyed by control target.

## What to optimize for (the ask)

Propose **very effective** optimizations — highest impact first — for:

1. **Main-thread CPU on the host** (it carries the audio graph + recorder +
   every guest's rendering data + its own UI).
2. **Audio-render-thread cost** (voice count, node graph shape, FX wet paths).
3. **DOM/layout cost** of the note-roll editor and pads (frequent re-renders
   during recording/playback).
4. **Network volume & latency** (touch streams, host:state fan-out).
5. **Memory/GC churn** (per-tick object allocation in synth/recorder paths).
6. **Startup & code weight** (single-file views, eager vs lazy loading).

For each proposal: what it changes, expected win (and how to measure with the
\`scripts/perf-probe.mjs\` harness described in part 9), risks/trade-offs.
`,
    embeds: ['package.json', 'index.html', 'src/main.js', 'src/network/load-script.js', 'README.md', 'PROMPT_CONTEXT.md', 'OPTIMIZATION_PLAN.md'],
  },

  {
    file: '01-audio-engine.md',
    title: 'Part 1: Audio Engine — context, master bus, transport (`src/audio/engine.js`)',
    body: `
The engine owns the **Tone.js context lifecycle** and the master bus.
Nothing here touches the DOM.

Key architectural facts:

- **Context swap for lite mode**: lite sessions build every node on a shared
  24 kHz \`AudioContext\` (\`liteContext\`); full sessions get the device-rate
  context. \`Tone.setContext\` is swapped *before* \`tone.start()\` so nothing
  strands on the wrong context; leaving contexts are \`suspend()\`ed, never
  closed (Chrome caps live contexts).
- **Master chain**: \`master (Gain 0.78) → Compressor → masterFx → Limiter(-2)\`.
  Master volume rides \`gain.rampTo\`; \`duckMaster\`/\`restoreMaster\` fade the
  bus when the tab backgrounds.
- **Transport**: BPM clamped 40–200; \`rewindTransport\` parks the clock at
  loop start so restarts stay in phase. \`lookAhead\` = 30 ms (60 ms lite),
  \`updateInterval\` = 12 ms (25 ms lite).
- **Failure path**: \`start()\` phases idle → starting → ready | error; the
  splash follows \`phase\`, not a timer.

Optimization surface: context swap correctness, compressor/limiter node
cost, transport scheduling granularity.
`,
    embeds: ['src/audio/engine.js'],
  },

  {
    file: '02-synth-and-recorder.md',
    title: 'Part 2: Voices, harmony and the loop recorder (`src/audio/synth.js`)',
    body: `
The largest audio file (~2.4k lines). Three concerns live here:

1. **Scale/chord math** — \`noteNameToMidi\`, \`scaleDegreeToMidi\`,
   \`midiInScale\`, chord templates, \`resolveGesture(pad x/y, mode)\` →
   { midis, rootMidi, degree, label }: the single source of truth for "what
   does this touch sound like" — used by host, guests (label only), tests.
2. **\`TouchSynth\`** — per-instrument voice pools (pad/bass/organ/kalimba/
   synth). Each instrument builds a voice per touch: oscillator stack +
   filter + envelope into its \`effects.js\` bus. Polyphony caps differ
   full/lite. \`soundingNotes()\` reports every live voice + loop voice for
   the auto-bass chord detector.
3. **\`PerformanceRecorder\`** — the shared loop. Stores events keyed by
   voice id (\`addNote\`/\`removeNote\`/\`notes()\`), quantizes note-ons to the
   16th grid (gate lengths stay real), replays all players' strips on the
   transport tick, supports undo (\`rememberEdit\`/\`restoreEvents\`),
   per-player clear, and loop grow (1→2→4 bars with strip duplication).

Hot paths to scrutinize: per-tick degree→midi resolution, voice allocation
on every touch-down, \`notes()\` allocations (called by UI renders and the
auto-bass detector), group/chord bookkeeping.
`,
    embeds: ['src/audio/synth.js'],
  },

  {
    file: '03-effects-and-mixing.md',
    title: 'Part 3: FX buses and mixing (`src/audio/effects.js`)',
    body: `
The mix layer: every instrument gets a bus (\`inputs.<name>\`), two assignable
effect slots, sends into shared returns (hall reverb / delay), and the master
FX strip (stutter, bipolar filter, 8-bit, wah) sits pre-limiter.

Key architectural facts:

- \`defaultLevels()\` — every instrument's base gain (pad recently 0.8 → 0.45);
  sliders write \`bus.setLevel\`; nothing is persisted.
- **Wet/dry bookkeeping**: \`sendLevel\` gates each instrument into the shared
  convolver/delay; lite mode builds **no convolvers/delays/chorus at all** —
  instruments run dry except the bass lowpass.
- **Drum bus**: distortion removed in all modes (waveshaper node cost) —
  replaced by a fixed highshelf +1.5 dB @ 3 kHz + baked makeup gain.
- **Master FX**: stutter (transport-synced gate by zone), bipolar filter
  (Y above center = low-cut, below = high-cut), crusher (8-bit), wah —
  built per-mode, disposed on lite.
- **FX pad gestures** map pad zones → stutter divisions + filter poles; the
  same code path serves host fingers and remote guest FX pads.

Optimization surface: node count per bus, convolver impulse cost, whether
sends stay live when silent, disposal completeness on lite swaps.
`,
    embeds: ['src/audio/effects.js'],
  },

  {
    file: '04-drums-and-sampler.md',
    title: 'Part 4: Drum machine and pad sampler (`drums.js`, `sampler.js`)',
    body: `
Two self-contained sound modules behind the same "play into the bus" seam.

**\`DrumMachine\`** — TR-808 WAV kit (all samples always load, even lite),
a pattern grid on the shared 16th transport, per-voice pitch controls, a
dedicated drum bus (Cut/Room send). Presets switch in one tap; patterns are
host state broadcast to guests.

**\`PadSampler\`** — 12 pads: 8 one-shots (retrigger kills own previous
voice), 3 gates including tempo-locked loops (SCR 105, BEAT) whose stretch
is pinned to session BPM — BEAT also phase-locks to the loop bar — and a
SOLO pad that mutes everything else and never records. Per-pad edit state
(pitch ±12 st, stretch ×0.5–×2, gain 0–200%) applies live and to already
recorded hits. Gate holds record their *real* duration into the loop.

Optimization surface: sample decode/buffer memory, gate voice lifecycle,
stretch resampling cost vs. pitch+rate trick, pattern-grid tick work.
`,
    embeds: ['src/audio/drums.js', 'src/audio/sampler.js'],
  },

  {
    file: '05-auto-bass-and-export.md',
    title: 'Part 5: Auto-bass composer and loop export (`auto-bass.js`, `export-loop.js`)',
    body: `
**Auto-bass** — a "composer into the loop": one tap detects the loop's
harmony and writes a finished bass line as *ordinary recorder notes*
(visible/editable/deletable like a player's own). No live generation.

- \`loopChordSpans(bundles, {steps, root, scale, live, atStep})\` — event-driven
  chord segmentation: the sounding pitch-class set is tracked per step
  (every player's loop folded onto the host grid + live touches in the
  current bar); a change anywhere opens a new segment; micro-segments
  (<3 steps) fold into neighbors; \`detectChord\` scores each segment against
  19 templates with coverage/outside penalties; recorded chord groups and
  live gestures hint the root. Returns \`[{from, to, chord}]\` tiling the loop.
- \`generateBassLine({bars, spans, bassHome, root, scale, rng})\` — one
  deterministic roll: a single 16-slot groove mask repeated per bar,
  re-voiced per span's chord; **every span boundary plants a root hit**
  exactly where harmony moves; odd-16th slots are approaches that lead
  ±1–2 semitones into the next hit; register is clamped C1–C4 with
  collapsible-edge handling. Output is {step, degree, duration, x, y} —
  degrees, so strips transpose with the key.
- \`detectChord\` — weighted template scorer; hysteresis handled by the
  caller's segment merging.

**Export** — offline-renders the whole loop (all recorders + drums) to a
file via Tone.Offline — a second full audio graph spun up for the bounce.

Optimization surface: detection is O(steps × templates) per tap (fine), but
the span/voicing pass allocates maps per step; export spins a complete
duplicate graph.
`,
    embeds: ['src/audio/auto-bass.js', 'src/audio/export-loop.js'],
  },

  {
    file: '06-host-view.md',
    title: 'Part 6: Host view — the whole host screen (`src/views/host.js`)',
    body: `
The biggest file in the project (~3.7k lines): every host-side concern in
one module — pad rendering, instrument cards & sheets, recorder UI, guest
intake, loop broadcast, note editor wiring, sampler edit layer, export,
transport, auto-bass roll, help/log, QR invite.

Key seams to evaluate:

- **Guest intake**: \`controller:touch\` → \`synth.touch\`/\`sampler\` +\n  recorder; \`controller:control\` → sheet-level edits (levels, octave,
  loops, undo, clear) written into the owner's state.
- **Loop broadcast**: \`flushLoopPush\` ships note snapshots in \`host:state\`
  patches (version-countered); snapshots on join.
- **rollAutoBass** (~line 1607): bundles all recorders → \`loopChordSpans\`
  → \`generateBassLine\` → \`rememberEdit\` + remove prior auto ids +
  \`recorder.addNote\` per event → label = full progression.
- **UI structure**: bottom sheets per instrument (More → FX/volume),
  transport + Rec, note-roll overlay (\`renderNoteRoll\` with horizontal
  stepPx + vertical rowPx zoom, custom vscroll overlay), log toasts,
  visibility-change duck/park.

Optimization surface: this file is the main-thread bottleneck — every
host:state patch, every recorder mutation, every guest touch lands here.
Look for: render thrash on note changes, broad DOM rebuilds vs targeted
patches, listener accumulation, the size/maintainability of the module
itself (a split may enable lazy sub-features).
`,
    embeds: ['src/views/host.js'],
  },

  {
    file: '07-controller-view.md',
    title: 'Part 7: Controller view — guest pad and mirrored sheets (`src/views/controller.js`)',
    body: `
The guest screen (~1.7k lines): an XY pad (canvas + pointer events →
normalized touches), instrument/loop controls, mirrored sheets, and the
guest-side of every protocol edit.

- **Touch stream**: down/move/up at pointer rate; moves are volatile emits;
  the pad renderer draws locally for feedback (active column, chord zones).
- **Control emit split**: continuous (sliders, FX pad) →
  \`sendControlThrottled\` (coalesced ~50 ms, volatile); discrete (drumSet,
  loop, history, transport, presets) → reliable \`sendControl\`.
- **Mirroring**: \`host:state\` patches merge into local state; FX chips and
  the drum grid only re-render on real payload change; \`loopNotes\` carries
  a version counter \`v\` so echoes don't rebuild note views.
- Guest never loads Tone.js (main.js only loads it for the host role).

Optimization surface: touch emit rate vs pointer rate, state-merge cost,
canvas work per frame, reconnect/resume flows.
`,
    embeds: ['src/views/controller.js'],
  },

  {
    file: '08-ui-and-styles.md',
    title: 'Part 8: UI widgets and styling (`src/ui/*`, `style.css`)',
    body: `
Reusable widgets + the full stylesheet (~4k lines).

- \`touch-pad.js\` — \`TouchPad\` (pointer capture, multi-touch) +
  \`TouchPadRenderer\` (canvas: column highlight, chord zones, recorded-note
  dots; lite mode bakes dots into an offscreen layer, 1.5× DPR cap).
- \`note-roll.js\` — the Notes editor overlay: piano-roll grid over the loop,
  marquee select, drag-move/resize, two-axis pinch zoom (stepPx × rowPx),
  custom vertical-scrollbar overlay whose thumb edges resize rows.
- \`drum-grid.js\`, \`sample-grid.js\` — pattern grid + sampler pad grid.
- \`quiet-touch.js\` — hold/tap gesture helpers used by recorder controls.
- \`scroll-edges.js\`, \`install-share.js\`, \`icons.js\`, \`help.js\` —
  edge-drag scrolling, PWA install/QR, icon set, help overlay.
- \`style.css\` — dark theme, large touch targets, sheet/overlays, roll
  chrome. Notable: custom properties for theme, heavy \`position: sticky\`
  use in the roll, backdrop blur on overlays.

Optimization surface: canvas invalidation strategy, DOM size of the roll at
64 steps × many rows, sticky/blur paint cost, icon rendering path.
`,
    embeds: [
      'src/ui/touch-pad.js', 'src/ui/note-roll.js', 'src/ui/drum-grid.js',
      'src/ui/sample-grid.js', 'src/ui/quiet-touch.js', 'src/ui/scroll-edges.js',
      'src/ui/icons.js', 'src/ui/help.js', 'src/ui/install-share.js', 'style.css',
    ],
  },

  {
    file: '09-network-server-testing.md',
    title: 'Part 9: Server, protocol, and the test/probe harness',
    body: `
**Server** (\`server/server.js\`, ~170 lines): Express static whitelist +
Socket.io. Pure relay — it validates roles, stamps \`peerId/name/serverTime\`,
fans events to the room/host, and hard-gates capacity (\`MAX_CONNECTIONS\`)
at the handshake. Sessions = \`Map<code, {hostId, controllers}>\`; no audio
state lives here.

**Client protocol** (\`src/network/socket.js\`): \`JamSocket\` wraps io —
createSession/joinSession with 75 s request budget (Render cold starts),
throttled+coalesced continuous controls keyed by target, volatile moves and
transport pulses, accumulated shared-state patches + full snapshot for
joiners, "server full" overlay with self-retry.

**Testing** — no unit-test framework; two harness styles:

- \`scripts/*-check.mjs\` — pure Node assertions over the audio-free logic
  (harmony, auto-bass, undo, recorder invariants).
- \`scripts/verify-*.mjs\` / \`*-probe.mjs\` — puppeteer-core end-to-end runs
  against \`node server/server.js\`: real host page + synthetic guests,
  assert \`__jam\`-exposed view state (audio, label, loopFor(id).notes()).
- \`scripts/perf-probe.mjs\` — the measurement harness: boots a host, jams
  scripted touches + guests, samples CPU/long-task/render timings, writes
  \`perf-*.json\` (several artifacts live at repo root — before/after pairs
  from past optimizations, e.g. \`perf-jam-before.json\` vs
  \`perf-jam-after.json\`).
- \`scripts/balance/\` — level-calibration probes (e.g. drum-lite-check).
- \`scripts/jam-scenario.mjs\` — a reusable scripted multi-player session.

Script inventory (purpose from filename):`,
    embeds: ['server/server.js', 'src/network/socket.js', 'scripts/perf-probe.mjs', 'scripts/jam-scenario.mjs', 'scripts/auto-bass-check.mjs', 'scripts/probe-auto-bass.mjs'],
  },
];

/* ------------------------------------------------------------ generate -- */

mkdirSync(OUT, { recursive: true });
const written = docs.map(build);

// Append the script inventory table to part 9 (dir listing at build time).
const part9 = path.join(OUT, '09-network-server-testing.md');
const inventory = readdirSync(path.join(ROOT, 'scripts'))
  .filter((f) => f.endsWith('.mjs'))
  .sort()
  .map((f) => `| \`scripts/${f}\` |`)
  .join('\n');
const table = `\n| script |\n|---|\n${inventory}\n\n` +
  `Repo-root perf artifacts: \`${readdirSync(ROOT).filter((f) => f.startsWith('perf-') && f.endsWith('.json')).join('`, `')}\`\n`;
let p9 = readFileSync(part9, 'utf8');
p9 = p9.replace('Script inventory (purpose from filename):', `Script inventory:\n${table}`);
writeFileSync(part9, p9);

for (const { file, bytes } of written) console.log(`${file}  ${(bytes / 1024).toFixed(0)} KB`);
console.log(`\nresearch/ — ${written.length} documents ready.`);
