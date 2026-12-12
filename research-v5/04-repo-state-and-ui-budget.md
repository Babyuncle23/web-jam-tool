# 04 — Repo state & UI budget

Snapshot of `origin/main` @ `9c6cb17` (committed 2026-12-08 15:41 +0200).
Clean tree except untracked `research*/` folders. No build step — plain ES
modules served statically.

## 1. Recent history (`git log -n 15`)

```
9c6cb17 fix(rhythm-strip): restore rounded note corners & raise collapse handle above row 2
2475b85 fix(strip): expanded row-2 occlusion — paint over pad, ⌃ on row-2 edge, capsule dock
3cda915 feat(jam): inline inst-ctl sliders, snap-grid picks, S/M exclusivity, strip polish
96201db feat(ui): compact tempo/scale bar, 5-chip instruments, opaque full-area SMP & topbar polish
6c500c6 fix(jam,strip,fx,kalimba): direct #jam entry, shared-strip sync, FX modes, chord overload
d6f7b6c feat(strip): docked 1D rhythm strip replaces nudge capsule + bar readout
31a3559 perf(audio): dual-bank locked-roll stutter + ultra-low-latency FX/net path
ad73e96 fix(drums): hydrate-before-audio pitch loss + sparse-grid codec corruption
696a757 fix(persistence): harden share links, jam storage recovery, LAN download & 3A hydrate
ff8b21e fix(touch,persistence): fix mobile Load file picker and first-tap responsiveness on Rec and instrument cards
2b2d9e0 feat(cue): guest private-practice headphone mode — local synth, silent wire
8e4635f feat(persistence): serverless session save/share — codec, autosave, My Jams, #jam= links, .doggo.json
8a13c28 feat(tempo): add 40-200 BPM pill, Tempo Sheet, two-phase sync, and per-mode pad hints
ad1cc1e feat(timing): add 0.35 anticipation capture window and on-pad nudge/snap capsule
ec06fcd feat(pad): add scale labels on XY pad, auto-hide pad hint, and Touch pad help
```

## 2. Tree & sizes (lines / bytes)

```
index.html              856  /  54,634
style.css              5535  / 118,019   (incl. Cyrillic comments)
manifest.json            15  /     558   PWA
sw.js                     7  /     460   empty fetch handler (installable only)
server/server.js        280            Express + Socket.io, whitelist statics
src/main.js             533            role router, lazy view/Tone loading
src/audio/
  auto-bass.js         1029            harmony detect + groove-locked generator
  cue-synth.js          433            guest practice synth (no Tone)
  drums.js              783            kit voices/presets/sample loader
  effects.js           1123            FX specs, buses, LITE flags, master FX
  engine.js             394            context build, lite ladder, soft-clip bus
  export-loop.js        494            MIDI/WAV/MP3 export
  export-worker.js       90            MP3 encode worker
  sampler.js            852            meme-pad sampler
  synth.js             2917            voices, scales, resolveGesture, recorder
src/network/
  control-slot.js        68            continuous-control coalescing
  load-script.js         36
  socket.js             391            connect, throttle, snapshot merge
src/state/
  jam-storage.js        301            IndexedDB autosave/My Jams
  session-codec.js      627            v1 codec, caps, #jam= URLs
src/ui/
  clear-popover.js      186   drum-grid.js     410   help.js          100
  icons.js              224   install-share.js 109   note-roll.js   1173
  quiet-touch.js        436   rhythm-strip.js  800   sample-grid.js  633
  scroll-edges.js        42   tap-tempo.js     120   touch-pad.js    861
src/views/
  controller.js        2747            guest view
  host.js              5615            host view
samples/              ~2.09 MB (11 meme files)
icons/                  24.7 KB (4 PNGs)
```

First-party payload ≈ **938 KB uncompressed** (HTML+CSS+all JS+server).
Runtime CDN deps: Tone.js 15.0.4 ~1.5 MB (host only, lazy), socket.io
4.7.5 client, QRCode.js — all jsDelivr/official, all MIT.

## 3. Design tokens (`style.css :root`)

Evening-forest theme, `color-scheme: dark`:

```css
--ink:#d6cdb0  --bg:#141a10  --bg-elevated:#222b1a  --bg-panel:#29321c
--line:#a79e82 --text:#d6cdb0 --text-dim:#978d6d
--accent:#d9a83f (--sun)  --accent-dim:#a5822f  --plant:#5a9668
--warn:#c97a44   --danger:#b2543f
--on-accent:#1c140c  --text-on-color:#f2ead4  --sampler-hit:#574a78
--radius:16px  --tap:52px
```

Per-instrument hue via `--inst`/`--chip` (bass = warm red/orange, pad =
plant green, organ = blue, kalimba = amber, synth = brown); selected
inst-card fills at 30% `--inst`.

## 4. Breakpoints (all `@media`)

- `max-width: 480px` — small-phone squeezes
- `max-width: 899px` — stacked/narrow host rail
- `max-width: 560px` — phone portrait
- `min-width: 1024px and min-height: 640px` — desktop layout (side rail)
- `(orientation: landscape) and (max-height: 560px)` — generic landscape
- `(orientation: landscape) and (max-height: 560px) and (pointer: coarse)`
  @ line ~5008 — **the phone-landscape layout**: host-app grids to 7fr pad
  + ≥240 px right rail; topbar hidden (Play/Back move into play-bar),
  `.inst-ctl` hidden (More button path), icon-only chips; stage sheets go
  2-col (editor left, ≥196 px/30% controls rail right; drums grid rows
  `repeat(5, min-content) minmax(0,1fr)`).

## 5. Measured UI budget (Puppeteer probe, CSS px)

Rects captured this session on the 4 required viewports (audio running,
Bass selected):

**Host 1366×800** (desktop): topbar 1366×133 · play-bar 1366×56 ·
pad 766×496 @ y=237 (left column ~56% width) · inst-card 579×308 @
(777,392) · drums section 599×251 @ (767,711) · Master FX button 599×52.
No scroll (`scrollH = 800`).

**Host 390×844** (portrait): topbar 390×73 · play-bar 56 · pad-stage
390×540 · inst-card 370×308 @ y=872 · drums 390×251 @ y=1190 ·
`scrollH = 1493` → instrument cards and drums are **below the fold**; pad +
transport own the first screen.

**Host 844×390 coarse landscape**: topbar hidden · play-bar 591×52 ·
pad 591×245 · right rail 236 wide: inst-card 216×116 (chips only, `.inst-ctl`
hidden, More+Auto side-by-side 94×52), drums section 236×372, Master FX
236×52. Everything fits without scroll (`scrollH = 390`).

**Guest 390×844 (Cue on)**: cue-segment 140×48 top-right · cue-bar 390×63
@ y=224 · pad 366×347 @ y=335 · inst-card 366×220 @ y=919 · guest-drums
366×255 @ y=1149 · `scrollH = 1468`.

**Role 390×844**: brand 350×153 · role cards 350×326 (Host) + 350×315
(Controller) · `Open host` 296×52 · join input 296×52 · share block
350×302 + QR 154² · `scrollH = 1372` (Controller card + share below fold).

## 6. Conventions a redesign must follow

- `--tap: 52px` is the touch floor — chips/buttons all measure 52 px tall
  (observed: Open host 296×52, seq rows 48+gap, S/M cells).
- `quiet-touch.js`: controls are `div[role=button]` (`pressable()`), real
  `<button>` vibrates iOS; `bindHoldTap` = tap/hold two-gesture contract
  (arm class preview, 600 ms default, slide-off aborts); every hold
  control is also double-tap-confirmable.
- Sheets: `.fx-sheet` overlays (`.fx-sheet--stage` = full-stage with
  2-col coarse-landscape variant); open sheets never stack.
- Documented code comments are **explanatory, not stylistic** — the repo
  comments *why*, aggressively (see every file header).
- iOS discipline: `audioSession` before context, gesture-gated resume,
  `touchmove` multi-finger preventDefault outside role screen,
  `-webkit-text-size-adjust:100%`, pinch-zoom off.
- README is a contract: "If text diverges from code — code is right;
  update README in the same edit."
