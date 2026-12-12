# DoggoJam — Architecture Research Package, Part 0: Overview


> You are analyzing the architecture of **DoggoJam**, a real-time collaborative
> music web app. This document is part 0 of a 10-part package
> (`research/00-overview.md` … `research/09-network-server-testing.md`).
> Each part embeds the full source of the files it covers — the package is
> self-contained, no repository access is required. When parts disagree,
> embedded source wins over narrative.

## What the app is

Phones of several players become XY touch controllers ("guests" /
"controllers"); one machine — the **host** — renders all audio in the browser
via Tone.js and also plays on the same XY pad. A Socket.io server relays
touches and control edits; it stores no audio state — the host is the single
source of truth for loops, harmony, levels and transport.

- Guests send normalized coordinates `x, y ∈ [0,1]` + touch type
  (down/move/up), plus discrete and continuous control edits.
- The host voices every touch — its own and guests' — into a shared loop
  recorder (16/32/64 sixteenth-note bars), drums, sampler pads and five
  melodic instruments (pad, bass, organ, kalimba, synth).
- Loop contents are broadcast to guests (`host:state` patches + snapshot on
  join); the Notes editor everywhere shows the same shared session.
- A **Lite mode** targets weak hosts: 24 kHz AudioContext, reduced polyphony,
  no convolver/delay/chorus FX, cheaper pad rendering — flags live in
  `effects.js` (`LITE`) and `engine.js`.

## Module map

| Layer | Files | Owns |
|---|---|---|
| Role router / boot | `src/main.js`, `index.html` | Splash, role select, lazy Tone.js load, lazy view imports |
| Host view | `src/views/host.js` (~3.7k lines) | The whole host screen: pad, sheets, recorder UI, guest intake, export |
| Controller view | `src/views/controller.js` | Guest pad, mirrored sheets, control emit |
| Audio engine | `src/audio/engine.js` | AudioContext (incl. lite 24 kHz swap), master bus, transport BPM |
| Voices | `src/audio/synth.js` (~2.4k) | Instrument voices, scales/chords, `resolveGesture`, `PerformanceRecorder` |
| FX / mix | `src/audio/effects.js` | Per-instrument buses, effect slots, master FX, level defaults |
| Rhythm | `src/audio/drums.js` | TR-808 sample kit, pattern grid, drum bus |
| Sampler | `src/audio/sampler.js` | One-shot/gate/sample-lock pads, pitch/stretch/volume edits |
| Composition | `src/audio/auto-bass.js` | Chord-span detection + deterministic bass-line generation |
| Export | `src/audio/export-loop.js` | Offline-render the loop to a downloadable file |
| UI widgets | `src/ui/*.js` | TouchPad canvas, note-roll editor, drum/sample grids, sheets |
| Network | `src/network/socket.js`, `server/server.js` | Protocol, rooms, capacity gate, static whitelist |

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
`scripts/perf-probe.mjs` harness described in part 9), risks/trade-offs.



## `package.json` — 20 lines

```json
{
  "name": "doggojam",
  "version": "0.1.0",
  "private": true,
  "description": "Real-time web jam tool: phones become XY touch controllers, the host machine renders the audio with Tone.js",
  "type": "module",
  "license": "MIT",
  "scripts": {
    "dev": "node server/server.js",
    "start": "node server/server.js"
  },
  "dependencies": {
    "compression": "^1.8.2",
    "express": "^4.19.2",
    "socket.io": "^4.7.5"
  },
  "devDependencies": {
    "puppeteer-core": "^23.11.1"
  }
}
```


## `index.html` — 678 lines

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
    <meta name="theme-color" content="#141a10" />
    <meta name="mobile-web-app-capable" content="yes" />
    <title>DoggoJam</title>
    <link
      rel="icon"
      href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect x='1.5' y='1.5' width='29' height='29' rx='7' fill='%23f6e6c8' stroke='%231c140c' stroke-width='3'/%3E%3Ccircle cx='15' cy='16' r='6' fill='%23f2c14b' stroke='%231c140c' stroke-width='2'/%3E%3Ccircle cx='24' cy='9' r='2.7' fill='%232f8f55' stroke='%231c140c' stroke-width='1.4'/%3E%3Ccircle cx='23.5' cy='23.5' r='2.4' fill='%231c140c'/%3E%3C/svg%3E"
    />
    <link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />
    <link rel="manifest" href="./manifest.json" />
    <link rel="stylesheet" href="./style.css" />
    <!-- Tone.js is not here: guests never need it, so main.js injects it on host entry. -->
    <link rel="preconnect" href="https://cdn.jsdelivr.net" />
    <link rel="preconnect" href="https://cdn.socket.io" />
    <script src="https://cdn.socket.io/4.7.5/socket.io.min.js"></script>
  </head>
  <body data-view="role">
    <!-- Role picker -->
    <section id="role-screen" class="screen screen--center" data-screen="role">
      <div class="brand">
        <span class="brand__dot" aria-hidden="true"></span>
        <h1 class="brand__title">DoggoJam</h1>
        <p class="brand__subtitle">
          The host holds the sound. Guests play with a finger on the phone XY pad. Scan the QR, no app to install.
        </p>
      </div>

      <div class="role-grid">
        <article class="role-card">
          <h2>Join as Host</h2>
          <p>Laptop or tablet with speakers: drum machine, synth, effects, and guest touches.</p>
          <button id="btn-role-host" class="btn btn--primary btn--xl" type="button">Open host</button>
          <label class="adv-check role-lite">
            <input id="role-lite" type="checkbox" />
            <span>Lite mode — lighter audio, leaner effects, fewer voices for a weak device (auto-checked when the hardware looks small)</span>
          </label>
        </article>

        <article class="role-card">
          <h2>Join as Controller</h2>
          <p>Guest phone: Dynamic XY touch pad. The page scrolls down. Pinch-zoom is off.</p>
          <form id="join-form" class="join-form" autocomplete="off">
            <label class="join-form__label" for="join-code">Session code</label>
            <input
              id="join-code"
              name="code"
              class="join-form__input"
              inputmode="latin"
              maxlength="4"
              placeholder="XXXX"
              aria-describedby="join-error"
            />
            <button class="btn btn--ghost btn--xl" type="submit">Join</button>
            <p id="join-error" class="join-form__error" role="alert" hidden></p>
          </form>
        </article>
      </div>

      <div class="share-block">
        <button id="btn-install" class="btn btn--primary btn--xl share-block__install" type="button">
          📱 Install App to Home Screen
        </button>
        <p id="install-hint" class="share-block__hint" hidden></p>
        <p class="share-block__text">Liked this application? Share the link with others via QR 😉</p>
        <div id="role-qr" class="share-block__qr" role="img" aria-label="QR code: link to this page"></div>
      </div>

      <button id="btn-ai-disclosure" class="btn btn--ghost role-disclosure" type="button">AI use disclosure</button>

      <p class="role-footnote">
        Tone.js, Socket.io, and QRCode.js load from their official CDNs (MIT). The instrument itself is written from scratch.
      </p>

      <div id="ai-disclosure" class="fx-sheet" hidden>
        <div class="fx-sheet__card disclosure-card">
          <h2>AI use disclosure</h2>
          <p>The app was created using AI, but has no connection to AI-generated music.</p>
          <p>
            The app's creator condemns the unethical use of AI, such as causing psychological and material harm to
            various communities and individuals, and the exploitation of intellectual property without respecting the
            will of their creators. The creator also acknowledges that the use of AI in the app's development may have
            indirectly contributed to the aforementioned problems.
          </p>
          <p>The app's concept was created by humans, but some ideas for its elements were suggested by AI.</p>
          <p>
            The following apps were used during development: Devin (including grok 4.7 and claud opus 5), Cursor
            (SWE-2 high), and the Google Search AI chatbot.
          </p>
          <button id="ai-disclosure-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>
    </section>

    <!-- Host -->
    <section id="host-screen" class="screen screen--host" data-screen="host" hidden>
      <div class="host-app">
        <header class="topbar">
          <button class="btn btn--icon" type="button" data-action="back" title="Hold to leave the session — or tap twice" aria-label="Leave the session (hold or tap twice)">←</button>
          <div
            class="qr-card"
            role="button"
            tabindex="0"
            aria-label="Show the guest QR code"
            title="Tap to enlarge the QR guests scan"
          >
            <div class="qr-card__stamp">
              <div id="host-qr" class="qr-loading" role="img" aria-label="QR code: open the guest controller">QR</div>
              <span class="qr-card__zoom" aria-hidden="true">⤢</span>
            </div>
            <div class="qr-card__meta">
              <p class="topbar__eyebrow">Session · scan the QR</p>
              <p class="topbar__code is-pending" id="host-code">····</p>
              <p class="topbar__link is-pending" id="host-join-url">—</p>
              <span class="qr-card__invite">Invite</span>
              <div class="topbar__status">
                <span class="pill" id="host-socket-status" data-state="offline">socket: offline</span>
                <span class="pill" id="host-audio-status" data-state="offline">audio: off</span>
                <span class="pill" id="host-peers">guests: 0</span>
                <span class="pill" id="drum-source">drums: …</span>
                <span class="pill" id="host-lite-pill" hidden>lite</span>
              </div>
            </div>
          </div>
          <div class="topbar__actions">
            <button class="btn btn--icon" type="button" data-action="help" title="Gestures and help" aria-label="Gestures and help">?</button>
            <button id="btn-export" class="btn btn--ghost" type="button">Export</button>
            <button id="btn-transport" class="btn btn--primary" type="button" disabled>Play</button>
          </div>
        </header>

        <div class="play-bar" id="play-bar">
          <div class="play-bar__modes" id="mode-row">
            <button class="chip" type="button" data-mode="single">Notes</button>
            <button class="chip is-on" type="button" data-mode="chords">Chords</button>
          </div>
          <button id="btn-loop" class="btn btn--ghost" type="button" aria-pressed="false" disabled>Rec</button>
          <button id="host-sample-edit" class="btn btn--ghost" type="button" aria-pressed="false" hidden>Edit</button>
          <button id="btn-loop-undo" class="btn btn--ghost btn--icon" type="button" aria-label="Undo your last change" disabled></button>
          <button id="btn-loop-redo" class="btn btn--ghost btn--icon" type="button" aria-label="Redo" disabled></button>
          <button id="btn-loop-clear" class="btn btn--ghost btn--icon" type="button" aria-label="Clear your loop — hold to clear all loops" title="Tap clears your loop. Hold clears all loops." disabled></button>
        </div>

        <div class="pad-stage">
          <div id="host-pad" class="pad host-pad is-locked">
            <canvas id="host-pad-canvas" class="pad__canvas"></canvas>
            <div class="pad__pulse" aria-hidden="true"></div>
            <div class="bar-readout">
              <p id="bar-label" class="bar-label">Bar —</p>
              <div id="beat-dots" class="beat-dots" aria-hidden="true">
                <span class="beat-dot"></span>
                <span class="beat-dot"></span>
                <span class="beat-dot"></span>
                <span class="beat-dot"></span>
              </div>
            </div>
            <p id="harmony-label" class="harmony-label" aria-live="polite">—</p>
            <div id="host-sampler" hidden></div>
            <div id="host-y-zones" class="y-zones" hidden>
              <span>9</span>
              <span>7</span>
              <span>sus</span>
              <span>triad</span>
            </div>
            <p class="pad__hint" id="host-pad-hint">Slide on Pad or Bass to move the note.</p>
          </div>
          <div class="pad-mode" id="host-pad-mode">
            <div class="pad-mode__chips" role="group" aria-label="Pad mode">
              <button class="chip is-on" type="button" data-padmode="notes">Keys</button>
              <button class="chip" type="button" data-padmode="sampler">SMP</button>
              <button class="chip" type="button" data-padmode="fx">FX</button>
            </div>
          </div>
        </div>

        <div class="host-tools">
          <div class="tempo-panel">
            <button
              id="btn-bars"
              class="btn btn--ghost tempo-panel__bars"
              type="button"
              title="Tap resizes the loop — hold to copy the current bars into the new ones"
              aria-label="Loop length — tap cycles 1, 2, 4 bars; holding a longer size copies the bars in play"
            >
              2 bars
            </button>
            <div class="tool-row tempo-panel__bpm" id="bpm-presets" data-group="bpm">
              <span class="tool-row__label">BPM</span>
              <button class="chip" type="button" data-bpm="80">80</button>
              <button class="chip" type="button" data-bpm="96">96</button>
              <button class="chip is-picked" type="button" data-bpm="120">120</button>
              <button class="chip" type="button" data-bpm="140">140</button>
            </div>
          </div>

          <section class="tool-sec" id="sec-harmony">
            <div class="tool-sec__head" tabindex="0" aria-expanded="false">
              <span class="tool-sec__title">Key &amp; scale</span>
              <span class="tool-sec__value" id="sec-harmony-value">C · Major</span>
              <span class="tool-sec__chev" aria-hidden="true"></span>
            </div>
            <div class="tool-sec__body">
              <div class="tool-row" id="harmony-row">
                <button class="chip is-picked" type="button" data-scale="major">Major</button>
                <button class="chip" type="button" data-scale="minor">Minor</button>
                <button class="chip" type="button" data-scale="pentatonic">Pentatonic</button>
              </div>
              <div class="root-picker" id="root-picker">
                <button id="root-prev" class="chip" type="button" aria-label="Key down">◀</button>
                <span id="root-name">C</span>
                <button id="root-next" class="chip" type="button" aria-label="Key up">▶</button>
              </div>
              <div class="chips chips--roots" data-group="root" id="root-chips"></div>
            </div>
          </section>

          <section class="tool-sec is-open" id="sec-instruments">
            <div class="tool-sec__head" tabindex="0" aria-expanded="true">
              <span class="tool-sec__title">Instrument</span>
              <span class="tool-sec__value" id="sec-inst-value">Pad</span>
              <button id="btn-notes" class="btn btn--ghost tool-sec__edit" type="button" disabled>Edit notes</button>
              <span class="tool-sec__chev" aria-hidden="true"></span>
            </div>
            <div class="tool-sec__mini inst-carousel" role="group" aria-label="Instrument">
              <button class="btn btn--ghost inst-carousel__arrow" type="button" data-inst-cycle="-1" aria-label="Previous instrument"></button>
              <div class="inst-carousel__name chip has-swatch" data-inst-name aria-live="polite"></div>
              <button class="btn btn--ghost inst-carousel__arrow" type="button" data-inst-cycle="1" aria-label="Next instrument"></button>
            </div>
            <div class="tool-sec__body">
              <div class="inst-list" id="instrument-row">
                <div class="inst-card" data-card="pad">
                  <button class="chip is-on has-swatch inst-card__pick" type="button" data-instrument="pad">Pad</button>

                  <div class="mix-flags inst-card__mix">
                    <button class="mix-flag" type="button" data-mix="solo" data-voice="pad" aria-pressed="false">S</button>
                    <button class="mix-flag" type="button" data-mix="mute" data-voice="pad" aria-pressed="false">M</button>
                  </div>
                  <button class="btn btn--ghost inst-card__more" type="button" data-more="pad">More</button>
                </div>
                <div class="inst-card" data-card="bass">
                  <button class="chip has-swatch inst-card__pick" type="button" data-instrument="bass">Bass</button>

                  <div class="mix-flags inst-card__mix">
                    <button class="mix-flag" type="button" data-mix="solo" data-voice="bass" aria-pressed="false">S</button>
                    <button class="mix-flag" type="button" data-mix="mute" data-voice="bass" aria-pressed="false">M</button>
                  </div>
                  <button class="btn btn--ghost inst-card__more" type="button" data-more="bass">More</button>
                  <button id="btn-auto-bass" class="btn btn--ghost inst-card__auto" type="button" disabled title="Roll a bass line into the loop from the chords everyone plays — tap again to re-roll">Auto</button>
                </div>
                <div class="inst-card" data-card="organ">
                  <button class="chip has-swatch inst-card__pick" type="button" data-instrument="organ">Organ</button>

                  <div class="mix-flags inst-card__mix">
                    <button class="mix-flag" type="button" data-mix="solo" data-voice="organ" aria-pressed="false">S</button>
                    <button class="mix-flag" type="button" data-mix="mute" data-voice="organ" aria-pressed="false">M</button>
                  </div>
                  <button class="btn btn--ghost inst-card__more" type="button" data-more="organ">More</button>
                </div>
                <div class="inst-card" data-card="kalimba">
                  <button class="chip has-swatch inst-card__pick" type="button" data-instrument="kalimba">Kalimba</button>

                  <div class="mix-flags inst-card__mix">
                    <button class="mix-flag" type="button" data-mix="solo" data-voice="kalimba" aria-pressed="false">S</button>
                    <button class="mix-flag" type="button" data-mix="mute" data-voice="kalimba" aria-pressed="false">M</button>
                  </div>
                  <button class="btn btn--ghost inst-card__more" type="button" data-more="kalimba">More</button>
                </div>
                <div class="inst-card" data-card="synth">
                  <button class="chip has-swatch inst-card__pick" type="button" data-instrument="synth">Synth</button>

                  <div class="mix-flags inst-card__mix">
                    <button class="mix-flag" type="button" data-mix="solo" data-voice="synth" aria-pressed="false">S</button>
                    <button class="mix-flag" type="button" data-mix="mute" data-voice="synth" aria-pressed="false">M</button>
                  </div>
                  <button class="btn btn--ghost inst-card__more" type="button" data-more="synth">More</button>
                </div>
              </div>
            </div>
          </section>

          <section class="tool-sec is-open" id="sec-drums">
            <div class="tool-sec__head" tabindex="0" aria-expanded="true">
              <span class="tool-sec__title">Drums</span>
              <span class="tool-sec__value" id="sec-drums-value">Break</span>
              <span class="tool-sec__chev" aria-hidden="true"></span>
            </div>
            <div class="tool-sec__body">
              <div class="tool-row drum-presets" id="host-drum-presets" role="group" aria-label="Drum patterns"></div>
              <div class="drum-sec__row">
                <div class="mix-flags drum-sec__mix">
                  <button class="mix-flag" type="button" data-mix="solo" data-voice="drums" aria-pressed="false">S</button>
                  <button class="mix-flag" type="button" data-mix="mute" data-voice="drums" aria-pressed="false">M</button>
                </div>
                <button id="btn-drums" class="btn btn--ghost drum-sec__open" type="button">Edit drums</button>
              </div>
            </div>
          </section>

          <button id="btn-master" class="btn btn--ghost btn--xl" type="button">Master Effects</button>

          <ul class="event-log" id="host-log" aria-live="polite"></ul>
        </div>
      </div>

      <div id="host-drums-sheet" class="fx-sheet fx-sheet--stage" hidden>
        <div class="fx-sheet__card">
          <div class="stage-head">
            <h2>Drums</h2>
            <div class="mix-flags">
              <button class="mix-flag" type="button" data-mix="solo" data-voice="drums" aria-pressed="false">S</button>
              <button class="mix-flag" type="button" data-mix="mute" data-voice="drums" aria-pressed="false">M</button>
            </div>
            <button id="host-drums-transport" class="btn btn--ghost" type="button" disabled>Play</button>
            <button id="host-drums-close" class="btn btn--primary" type="button">Done</button>
          </div>
          <div class="tool-row" id="drum-presets"></div>
          <div class="tool-row" data-group="bpm">
            <span class="tool-row__label">BPM</span>
            <button class="chip" type="button" data-bpm="80">80</button>
            <button class="chip" type="button" data-bpm="96">96</button>
            <button class="chip is-picked" type="button" data-bpm="120">120</button>
            <button class="chip" type="button" data-bpm="140">140</button>
          </div>
          <label class="adv-check" for="host-drum-adv-check">
            <input id="host-drum-adv-check" type="checkbox" />
            <span>Advanced</span>
          </label>
          <div id="host-drum-adv" class="drum-adv" hidden>
            <div class="tool-row" id="host-drum-length">
              <span class="tool-row__label">Loop</span>
              <button class="chip" type="button" data-steps="16" title="Tap resizes — hold a longer size to copy the bars">1 bar</button>
              <button class="chip is-picked" type="button" data-steps="32" title="Tap resizes — hold a longer size to copy the bars">2 bars</button>
              <button class="chip" type="button" data-steps="64" title="Tap resizes — hold a longer size to copy the bars">4 bars</button>
            </div>
            <div class="tool-row" id="host-drum-write">
              <span class="tool-row__label">Add</span>
              <button class="chip is-picked" type="button" data-write="single">Single</button>
              <button class="chip" type="button" data-write="triplet" title="Each cell plays 3 hits">Triplet</button>
            </div>
            <div class="tool-row" id="host-drum-repeat">
              <span class="tool-row__label">Repeat</span>
              <button class="chip" type="button" data-repeat-bars="off">Off</button>
              <button class="chip is-picked" type="button" data-repeat-bars="1" title="Bar 1 is copied to every bar">1 bar</button>
              <button class="chip" type="button" data-repeat-bars="2" title="Bars 1–2 are copied to bars 3–4">2 bars</button>
            </div>
            <label class="fx-slider drum-pitch" for="host-drum-pitch">
              <span id="host-drum-pitch-label">Drum pitch · 0 st</span>
              <input id="host-drum-pitch" type="range" min="-12" max="12" step="1" value="0" aria-label="Drum pitch" />
            </label>
            <div id="host-drum-fx" class="fx-sliders"></div>
            <p class="seq-hint">Repeat copies the first bars into the rest — switch it off to make bars differ. Pitch retunes every drum voice.</p>
          </div>
          <p class="seq-hint">Tap a cell to write. Drag to move around, pinch or Ctrl+scroll to zoom.</p>
          <div class="sequencer" id="sequencer"></div>
        </div>
      </div>

      <div id="host-notes-sheet" class="fx-sheet fx-sheet--stage" hidden>
        <div class="fx-sheet__card">
          <div class="inst-carousel" role="group" aria-label="Instrument">
            <button id="host-inst-prev" class="btn btn--ghost inst-carousel__arrow" type="button" aria-label="Previous instrument"></button>
            <div id="host-inst-name" class="inst-carousel__name chip has-swatch" aria-live="polite"></div>
            <button id="host-inst-next" class="btn btn--ghost inst-carousel__arrow" type="button" aria-label="Next instrument"></button>
          </div>
          <div id="host-note-tape" class="roll" aria-label="Notes"></div>
          <div class="stage-bar">
            <button id="host-select-move" class="btn btn--ghost select-move" type="button" aria-pressed="false">select and move</button>
            <button id="host-note-duplicate" class="btn btn--ghost" type="button" aria-label="Duplicate the selected notes" disabled>duplicate</button>
            <button id="host-undo" class="btn btn--ghost" type="button" disabled>Undo</button>
            <button id="host-undo-all" class="btn btn--ghost" type="button" disabled>Undo all</button>
            <button id="host-redo" class="btn btn--ghost" type="button" disabled>Redo</button>
            <button id="host-note-clear" class="btn btn--ghost" type="button" aria-label="Clear the current instrument in every loop">clear inst</button>
            <button id="host-notes-close" class="btn btn--primary" type="button">Done</button>
          </div>
        </div>
      </div>

      <div id="host-master-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card">
          <h2>Master</h2>
          <p class="seq-hint">Stutter and cutoff live on the main pad — switch it to FX.</p>
          <div id="host-master-sliders" class="fx-sliders"></div>
          <button id="host-master-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>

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

      <div id="host-fx-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card">
          <h2 id="host-fx-title">Effect detail</h2>
          <div id="host-fx-sliders" class="fx-sliders"></div>
          <button id="host-fx-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>

      <div id="host-share-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card share-sheet">
          <h2>Invite guests</h2>
          <p class="seq-hint">Guests scan the code or open the link — no app to install.</p>
          <div id="host-qr-big" class="share-qr qr-loading" role="img" aria-label="QR code: open the guest controller">QR</div>
          <p class="share-sheet__code is-pending" id="host-code-big">····</p>
          <p class="share-sheet__link is-pending" id="host-join-url-big">—</p>
          <button id="host-share-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>

      <div id="audio-splash" class="splash" data-phase="idle">
        <div class="splash__card">
          <div id="splash-spinner" class="splash__spinner" hidden></div>
          <h2 id="splash-title">Sound is off</h2>
          <p id="splash-detail">Tap to warm up Tone.js and the drum samples. The pad stays quiet until the engine is ready.</p>
          <p id="splash-error" class="splash__error" role="alert" hidden></p>
          <button id="splash-start" class="btn btn--primary btn--xl" type="button">Start sound</button>
          <button id="splash-continue" class="btn btn--primary btn--xl" type="button" hidden>Play anyway</button>
        </div>
      </div>
    </section>

    <!-- Guest controller -->
    <section id="controller-screen" class="screen screen--controller" data-screen="controller" hidden>
      <header class="controller-bar">
        <button class="btn btn--icon" type="button" data-action="back" title="Hold to leave the session — or tap twice" aria-label="Leave the session (hold or tap twice)">←</button>
        <span class="pill" id="controller-status" data-state="offline">not connected</span>
        <span class="pill" id="controller-key">C · Major</span>
        <button id="controller-transport" class="btn btn--icon" type="button" disabled aria-label="Play / stop" aria-pressed="false"></button>
        <button class="btn btn--icon" type="button" data-action="help" title="Gestures and help" aria-label="Gestures and help">?</button>
      </header>

      <div class="play-bar" id="controller-play-bar">
        <div class="play-bar__modes" data-group="mode">
          <button class="chip" type="button" data-mode="single">Notes</button>
          <button class="chip is-on" type="button" data-mode="chords">Chords</button>
        </div>
        <button id="controller-loop" class="btn btn--ghost" type="button" aria-pressed="false" disabled>Rec</button>
        <button id="controller-sample-edit" class="btn btn--ghost" type="button" aria-pressed="false" hidden>Edit</button>
        <button id="controller-loop-undo" class="btn btn--ghost btn--icon" type="button" aria-label="Undo your last change" disabled></button>
        <button id="controller-loop-redo" class="btn btn--ghost btn--icon" type="button" aria-label="Redo" disabled></button>
        <button id="controller-loop-clear" class="btn btn--ghost btn--icon" type="button" aria-label="Clear your loop — hold to clear all loops" title="Tap clears your loop. Hold clears all loops." disabled></button>
      </div>

      <main class="pad-wrap">
        <div id="pad" class="pad is-locked">
          <canvas id="pad-canvas" class="pad__canvas"></canvas>
          <div class="pad__pulse" aria-hidden="true"></div>
          <div class="bar-readout">
            <p id="controller-bar-label" class="bar-label">Bar —</p>
            <div id="controller-beat-dots" class="beat-dots" aria-hidden="true">
              <span class="beat-dot"></span>
              <span class="beat-dot"></span>
              <span class="beat-dot"></span>
              <span class="beat-dot"></span>
            </div>
          </div>
          <p id="controller-harmony-label" class="harmony-label" aria-live="polite">—</p>
          <div id="controller-sampler" hidden></div>
          <div id="controller-y-zones" class="y-zones" hidden>
            <span>9</span>
            <span>7</span>
            <span>sus</span>
            <span>triad</span>
          </div>
          <p class="pad__hint" id="pad-hint">X is one note in the host key.</p>
        </div>
        <div class="pad-mode" id="controller-pad-mode">
          <div class="pad-mode__chips" role="group" aria-label="Pad mode">
            <button class="chip is-on" type="button" data-padmode="notes">Keys</button>
            <button class="chip" type="button" data-padmode="sampler">SMP</button>
            <button class="chip" type="button" data-padmode="fx">FX</button>
          </div>
        </div>
      </main>

      <footer class="controller-foot">
        <section class="tool-sec is-open" id="sec-guest-instruments">
          <div class="tool-sec__head" tabindex="0" aria-expanded="true">
            <span class="tool-sec__title">Instrument</span>
            <span class="tool-sec__value" id="sec-guest-inst-value">Pad</span>
            <button id="controller-notes" class="btn btn--ghost tool-sec__edit" type="button" disabled>Edit notes</button>
            <span class="tool-sec__chev" aria-hidden="true"></span>
          </div>
          <div class="tool-sec__mini inst-carousel" role="group" aria-label="Instrument">
            <button class="btn btn--ghost inst-carousel__arrow" type="button" data-inst-cycle="-1" aria-label="Previous instrument"></button>
            <div class="inst-carousel__name chip has-swatch" data-inst-name aria-live="polite"></div>
            <button class="btn btn--ghost inst-carousel__arrow" type="button" data-inst-cycle="1" aria-label="Next instrument"></button>
          </div>
          <div class="tool-sec__body">
            <div class="inst-list" id="controller-instruments">
              <div class="inst-card" data-card="pad">
                <button class="chip is-on has-swatch inst-card__pick" type="button" data-instrument="pad">Pad</button>

                <button class="btn btn--ghost inst-card__more" type="button" data-more="pad">More</button>
              </div>
              <div class="inst-card" data-card="bass">
                <button class="chip has-swatch inst-card__pick" type="button" data-instrument="bass">Bass</button>

                <button class="btn btn--ghost inst-card__more" type="button" data-more="bass">More</button>
              </div>
              <div class="inst-card" data-card="organ">
                <button class="chip has-swatch inst-card__pick" type="button" data-instrument="organ">Organ</button>

                <button class="btn btn--ghost inst-card__more" type="button" data-more="organ">More</button>
              </div>
              <div class="inst-card" data-card="kalimba">
                <button class="chip has-swatch inst-card__pick" type="button" data-instrument="kalimba">Kalimba</button>

                <button class="btn btn--ghost inst-card__more" type="button" data-more="kalimba">More</button>
              </div>
              <div class="inst-card" data-card="synth">
                <button class="chip has-swatch inst-card__pick" type="button" data-instrument="synth">Synth</button>

                <button class="btn btn--ghost inst-card__more" type="button" data-more="synth">More</button>
              </div>
            </div>
          </div>
        </section>

        <section class="tool-sec is-open" id="sec-guest-drums">
          <div class="tool-sec__head" tabindex="0" aria-expanded="true">
            <span class="tool-sec__title">Drums</span>
            <span class="tool-sec__value" id="sec-guest-drums-value">Break</span>
            <span class="tool-sec__chev" aria-hidden="true"></span>
          </div>
          <div class="tool-sec__body">
            <div class="tool-row drum-presets" id="controller-drum-presets-main" role="group" aria-label="Drum patterns"></div>
            <button id="controller-drums" class="btn btn--ghost btn--xl" type="button">Edit drums</button>
          </div>
        </section>

        <button id="controller-master" class="btn btn--ghost btn--xl" type="button">Master Effects</button>
      </footer>

      <div id="controller-notes-sheet" class="fx-sheet fx-sheet--stage" hidden>
        <div class="fx-sheet__card">
          <div class="inst-carousel" role="group" aria-label="Instrument">
            <button id="controller-inst-prev" class="btn btn--ghost inst-carousel__arrow" type="button" aria-label="Previous instrument"></button>
            <div id="controller-inst-name" class="inst-carousel__name chip has-swatch" aria-live="polite"></div>
            <button id="controller-inst-next" class="btn btn--ghost inst-carousel__arrow" type="button" aria-label="Next instrument"></button>
          </div>
          <div id="controller-note-tape" class="roll" aria-label="Notes"></div>
          <div class="stage-bar">
            <button id="controller-select-move" class="btn btn--ghost select-move" type="button" aria-pressed="false">select and move</button>
            <button id="controller-note-duplicate" class="btn btn--ghost" type="button" aria-label="Duplicate the selected notes" disabled>duplicate</button>
            <button id="controller-undo" class="btn btn--ghost" type="button" disabled>Undo</button>
            <button id="controller-undo-all" class="btn btn--ghost" type="button" disabled>Undo all</button>
            <button id="controller-redo" class="btn btn--ghost" type="button" disabled>Redo</button>
            <button id="controller-note-clear" class="btn btn--ghost" type="button" aria-label="Clear the current instrument in every loop">clear inst</button>
            <button id="controller-notes-close" class="btn btn--primary" type="button">Done</button>
          </div>
        </div>
      </div>

      <div id="controller-drums-sheet" class="fx-sheet fx-sheet--stage" hidden>
        <div class="fx-sheet__card">
          <div class="stage-head">
            <h2>Drums</h2>
            <button id="controller-drums-transport" class="btn btn--ghost" type="button">Play</button>
            <button id="controller-drums-close" class="btn btn--primary" type="button">Done</button>
          </div>
          <div class="tool-row" id="controller-drum-presets"></div>
          <div class="tool-row" data-group="bpm">
            <span class="tool-row__label">BPM</span>
            <button class="chip" type="button" data-bpm="80">80</button>
            <button class="chip" type="button" data-bpm="96">96</button>
            <button class="chip" type="button" data-bpm="120">120</button>
            <button class="chip" type="button" data-bpm="140">140</button>
          </div>
          <label class="adv-check" for="controller-drum-adv-check">
            <input id="controller-drum-adv-check" type="checkbox" />
            <span>Advanced</span>
          </label>
          <div id="controller-drum-adv" class="drum-adv" hidden>
            <div class="tool-row" id="controller-drum-length">
              <span class="tool-row__label">Loop</span>
              <button class="chip" type="button" data-steps="16" title="Tap resizes — hold a longer size to copy the bars">1 bar</button>
              <button class="chip is-picked" type="button" data-steps="32" title="Tap resizes — hold a longer size to copy the bars">2 bars</button>
              <button class="chip" type="button" data-steps="64" title="Tap resizes — hold a longer size to copy the bars">4 bars</button>
            </div>
            <div class="tool-row" id="controller-drum-write">
              <span class="tool-row__label">Add</span>
              <button class="chip is-picked" type="button" data-write="single">Single</button>
              <button class="chip" type="button" data-write="triplet" title="Each cell plays 3 hits">Triplet</button>
            </div>
            <div class="tool-row" id="controller-drum-repeat">
              <span class="tool-row__label">Repeat</span>
              <button class="chip" type="button" data-repeat-bars="off">Off</button>
              <button class="chip is-picked" type="button" data-repeat-bars="1" title="Bar 1 is copied to every bar">1 bar</button>
              <button class="chip" type="button" data-repeat-bars="2" title="Bars 1–2 are copied to bars 3–4">2 bars</button>
            </div>
            <label class="fx-slider drum-pitch" for="controller-drum-pitch">
              <span id="controller-drum-pitch-label">Drum pitch · 0 st</span>
              <input id="controller-drum-pitch" type="range" min="-12" max="12" step="1" value="0" aria-label="Drum pitch" />
            </label>
            <p class="seq-hint">Repeat copies the first bars into the rest — switch it off to make bars differ. Pitch retunes every drum voice.</p>
          </div>
          <p class="seq-hint">Tap a cell to write. Drag to move around, pinch or Ctrl+scroll to zoom.</p>
          <div class="sequencer" id="controller-sequencer"></div>
        </div>
      </div>

      <div id="controller-master-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card">
          <h2>Master</h2>
          <p class="seq-hint">Stutter and cutoff live on the main pad — switch it to FX.</p>
          <div id="controller-master-sliders" class="fx-sliders"></div>
          <button id="controller-master-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>

      <div id="controller-fx-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card">
          <h2 id="controller-fx-title">Effect detail</h2>
          <div id="controller-fx-sliders" class="fx-sliders"></div>
          <button id="controller-fx-close" class="btn btn--primary btn--xl" type="button">Done</button>
        </div>
      </div>

      <div id="controller-splash" class="splash splash--guest" data-phase="waiting">
        <div class="splash__card">
          <div class="splash__spinner"></div>
          <h2>Host is warming up the sound</h2>
          <p id="controller-splash-detail">Touches turn on when Tone.js and the samples are ready on the host.</p>
          <p id="controller-splash-error" class="splash__error" role="alert" hidden></p>
        </div>
      </div>
    </section>

    <!-- Capacity gate: socket.js reveals it when the backend reports "Server is full" -->
    <div id="server-full" class="splash splash--full" role="alertdialog" aria-live="assertive" hidden>
      <div class="splash__card">
        <div class="splash__spinner"></div>
        <h2>Server is full</h2>
        <p id="server-full-detail">
          Too many players are connected right now. Please wait — this page retries automatically until a slot frees up.
        </p>
        <button id="server-full-retry" class="btn btn--primary btn--xl" type="button">Try again now</button>
      </div>
    </div>

    <!-- One sheet for both roles: it sits outside the screens so a view reset never detaches it. -->
    <div id="help-sheet" class="fx-sheet" hidden>
      <div class="fx-sheet__card help-card">
        <div class="stage-head">
          <h2>Hints</h2>
          <button id="help-close" class="btn btn--primary" type="button">Done</button>
        </div>
        <div id="help-body" class="help-body"></div>
      </div>
    </div>

    <script type="module" src="./src/main.js"></script>
  </body>
</html>
```


## `src/main.js` — 295 lines

```js
/**
 * Entry point: role picker → HOST view or CONTROLLER view.
 * The heavy modules are imported lazily so a guest phone never downloads the
 * host-only audio code.
 */

import { markPageEdges } from './ui/scroll-edges.js';
import { installQuietTouch } from './ui/quiet-touch.js';
import { initRoleExtras } from './ui/install-share.js';
import { renderHelp } from './ui/help.js';
import { loadScript } from './network/load-script.js';
import { socketServerUrl } from './network/socket.js';
import { LITE } from './audio/effects.js';

/** Tone.js is ~1.5 MB of UMD and only the host evaluates it — fetch on demand, not for guest phones. */
const TONE_SRC = 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js';

/**
 * index.html loads the Socket.io client in <head>, but on the public page
 * that tag can 404 before the view code ever runs — the hosted backend
 * serves the same bundle, so fetch it from there as a fallback.
 */
function ensureSocketIo() {
  if (globalThis.io) return Promise.resolve();
  return loadScript(new URL('/socket.io/socket.io.js', socketServerUrl()).href, 30000);
}

installQuietTouch(document.getElementById('host-screen'), document.getElementById('controller-screen'));
initRoleExtras();

const aiSheet = document.getElementById('ai-disclosure');
document.getElementById('btn-ai-disclosure')?.addEventListener('click', () => {
  aiSheet.hidden = false;
});
document.getElementById('ai-disclosure-close')?.addEventListener('click', () => {
  aiSheet.hidden = true;
});

/* The '?' buttons live inside the cloned screens, so the open is delegated
   like the back button; the sheet itself sits outside them and stays put. */
const helpSheet = document.getElementById('help-sheet');
renderHelp(document.getElementById('help-body'));
document.addEventListener('click', (event) => {
  if (event.target.closest('[data-action="help"]')) helpSheet.hidden = false;
});
document.getElementById('help-close')?.addEventListener('click', () => {
  helpSheet.hidden = true;
});
helpSheet?.addEventListener('click', (event) => {
  if (event.target === helpSheet) helpSheet.hidden = true;
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !helpSheet?.hidden) helpSheet.hidden = true;
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const screens = {
  role: document.getElementById('role-screen'),
  host: document.getElementById('host-screen'),
  controller: document.getElementById('controller-screen'),
};

/**
 * Pristine copies of the two app screens, taken before any view attaches
 * listeners or fills them in. Re-entering a role starts from this DOM — the
 * same state a fresh page load would have — so leftover listeners from a
 * destroyed view cannot fire twice (or fight the new view's state).
 */
const pristineScreens = {
  host: screens.host.cloneNode(true),
  controller: screens.controller.cloneNode(true),
};

function resetScreen(name) {
  const fresh = pristineScreens[name].cloneNode(true);
  screens[name].replaceWith(fresh);
  screens[name] = fresh;
}

let activeView = null;
/** Bumped by every entry attempt — a stale async result may not touch the screen. */
let entryToken = 0;

function showScreen(name) {
  for (const [key, element] of Object.entries(screens)) element.hidden = key !== name;
  document.body.dataset.view = name;
  markPageEdges();
}

const hostButton = document.getElementById('btn-role-host');
const liteCheck = document.getElementById('role-lite');

function hostButtonLabel() {
  return liteCheck?.checked ? 'Open host — Lite' : 'Open host';
}

function setHostLoading(loading) {
  hostButton.disabled = loading;
  hostButton.classList.toggle('is-loading', loading);
  hostButton.textContent = loading ? 'Loading sound…' : hostButtonLabel();
}

async function enterHost(lite = false) {
  // Tone installs itself as a global, so it must finish before host.js runs.
  // Warming it at role entry hides the CDN delay behind the "Start sound" tap.
  const token = ++entryToken;
  setHostLoading(true);
  try {
    await Promise.all([loadScript(TONE_SRC, 30000), ensureSocketIo()]);
    const { createHostView } = await import('./views/host.js');
    activeView?.destroy?.();
    resetScreen('host');
    showScreen('host');
    const view = await createHostView({ lite: lite ? LITE : null });
    // While the session was opening the user may have backed out or a newer
    // attempt may have started — a late result must not adopt a screen it no
    // longer owns, or it would leave a live room behind a hidden screen.
    if (token !== entryToken || document.body.dataset.view !== 'host') {
      view.destroy?.();
      return;
    }
    activeView = view;
  } catch (error) {
    // A stale failure must not reset a screen owned by a newer attempt —
    // otherwise one slow host open can kick the user back after a retry won.
    if (token !== entryToken) return;
    hostOpenFailed(error);
  } finally {
    if (token === entryToken) setHostLoading(false);
  }
}

async function enterController(code) {
  const token = ++entryToken;
  try {
    await ensureSocketIo();
    const { createControllerView } = await import('./views/controller.js');
    activeView?.destroy?.();
    resetScreen('controller');
    showScreen('controller');
    const view = await createControllerView({ code });
    if (token !== entryToken || document.body.dataset.view !== 'controller') {
      view.destroy?.();
      return;
    }
    activeView = view;
  } catch (error) {
    if (token === entryToken) throw error;
  }
}

function backToRolePicker() {
  activeView?.destroy?.();
  activeView = null;
  showScreen('role');
  history.replaceState(null, '', location.pathname);
}

const joinForm = document.getElementById('join-form');
const joinError = document.getElementById('join-error');

function hostOpenFailed(error) {
  console.error('[host]', error);
  activeView?.destroy?.();
  activeView = null;
  showScreen('role');
  joinError.textContent = `Could not open the host: ${error.message}`;
  joinError.hidden = false;
}

document.getElementById('btn-role-host').addEventListener('click', () => {
  enterHost(liteCheck?.checked);
});

joinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = String(new FormData(joinForm).get('code') || '').trim().toUpperCase();
  joinError.hidden = true;
  if (code.length !== 4) {
    joinError.textContent = 'The session code is 4 characters. Read it on the host screen.';
    joinError.hidden = false;
    return;
  }
  try {
    await enterController(code);
  } catch (error) {
    showScreen('role');
    joinError.textContent =
      error?.message === 'SESSION_NOT_FOUND'
        ? 'No session with that code. Check the host screen.'
        : `Could not connect: ${error.message}`;
    joinError.hidden = false;
  }
});

// Delegated: the back buttons live inside screens that resetScreen replaces.
// Leaving kills the host's room (or drops the guest), so a bare tap can't do
// it — hold the button (same 'is-arming' fill as clear-all) or tap it twice.
let backHold = null;
let backTarget = null;
let backArmTimer = 0;
let backArmedButton = null;

function disarmBackHold() {
  if (backHold) {
    clearTimeout(backHold);
    backHold = null;
  }
  // The click-armed highlight is a separate state — only the hold's own
  // target gets cleared here.
  if (backTarget && backTarget !== backArmedButton) backTarget.classList.remove('is-arming');
  backTarget = null;
}

document.addEventListener('pointerdown', (event) => {
  const button = event.target.closest('[data-action="back"]');
  if (!button || backHold) return;
  backTarget = button;
  button.classList.add('is-arming');
  backHold = setTimeout(() => {
    backHold = null;
    disarmBackHold();
    backToRolePicker();
  }, 700);
});
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, disarmBackHold);
// Sliding the finger off the button aborts the hold, like the clear button.
document.addEventListener('pointerout', (event) => {
  if (backTarget && event.target === backTarget) disarmBackHold();
});
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action="back"]');
  if (!button) return;
  // A tap while the button is still lit confirms the leave — covers taps,
  // quiet-touch synthesized clicks and keyboard presses alike.
  if (backArmedButton === button) {
    clearTimeout(backArmTimer);
    backArmedButton = null;
    button.classList.remove('is-arming');
    backToRolePicker();
    return;
  }
  backArmedButton?.classList.remove('is-arming');
  backArmedButton = button;
  button.classList.add('is-arming');
  clearTimeout(backArmTimer);
  backArmTimer = setTimeout(() => {
    if (backArmedButton === button) backArmedButton = null;
    button.classList.remove('is-arming');
  }, 1800);
});

document.addEventListener('gesturestart', (event) => event.preventDefault());
document.addEventListener(
  'touchmove',
  (event) => {
    if (document.body.dataset.view === 'role') return;
    if (event.touches.length > 1) event.preventDefault();
  },
  { passive: false },
);

const params = new URLSearchParams(location.search);

/** Weak-device heuristic for the lite default; ?lite=1|0 overrides it. */
function detectLiteHost() {
  const cores = Number(navigator.hardwareConcurrency) || 8;
  const memory = Number(navigator.deviceMemory) || 8;
  return cores <= 4 || memory <= 4;
}

if (liteCheck) {
  const liteParam = params.get('lite');
  liteCheck.checked = liteParam == null ? detectLiteHost() : ['1', 'true'].includes(liteParam);
  liteCheck.addEventListener('change', () => {
    hostButton.textContent = hostButtonLabel();
  });
  hostButton.textContent = hostButtonLabel();
}

if (params.get('role') === 'host') {
  enterHost(liteCheck?.checked);
} else if (params.get('role') === 'controller' && params.get('code')) {
  document.getElementById('join-code').value = params.get('code').toUpperCase();
  enterController(params.get('code').toUpperCase()).catch((error) => {
    showScreen('role');
    joinError.textContent = `Could not connect: ${error.message}`;
    joinError.hidden = false;
  });
}

markPageEdges();
```


## `src/network/load-script.js` — 36 lines

```js
/**
 * Shared CDN script loader. Injects one <script> tag per URL and caches the
 * promise, so every caller shares a single download and re-entry is a no-op.
 * A failed URL is evicted from the cache so the next call can retry.
 */

const requests = new Map();

/**
 * Resolves once the script at `src` has loaded and executed. With
 * `timeoutMs`, a stalled download is evicted and rejected so the caller can
 * show a retryable error instead of spinning forever.
 */
export function loadScript(src, timeoutMs = 0) {
  if (!requests.has(src)) {
    requests.set(
      src,
      new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        let timer = 0;
        const fail = (reason) => {
          requests.delete(src);
          script.remove();
          reject(new Error(`${reason}: ${src}`));
        };
        if (timeoutMs > 0) timer = setTimeout(() => fail('Script timed out'), timeoutMs);
        script.onload = () => { clearTimeout(timer); resolve(); };
        script.onerror = () => { clearTimeout(timer); fail('Script failed to load'); };
        document.head.append(script);
      }),
    );
  }
  return requests.get(src);
}
```


## `README.md` — 176 lines

```md
# DoggoJam

Веб-инструмент для совместного музыкального творчества в реальном времени: **телефоны гостей превращаются в XY-тач-контроллеры**, а весь звук считает одна машина-**хост** (ноутбук, планшет или телефон). Никаких приложений — только браузер и общая сеть.

> Этот файл — снимок ТЕКУЩЕГО состояния кода. Если текст расходится с кодом — верен код; обновляй README в той же правке.

Полное техническое описание проекта лежит в [`PROMPT_CONTEXT.md`](./PROMPT_CONTEXT.md).

## Как это устроено

- **Хост** — держит весь аудио-граф и сам играет на том же XY-паде, что и гости: драм-машина на сетке 16/32/64 шага (пресеты бита — крупными кнопками прямо на экране, смена в один тап), пять инструментов (Pad, Bass, Organ, Kalimba, Synth). У каждого инструмента свои два эффекта, у драм-машины — отдельная шина (Cut/Room), поверх всего — мастер-эффекты (Stutter, Cutoff, 8-bit, Wah) и компрессор с лимитером. У пада три режима — **Notes**, **SMP** и **FX**: в SMP место пада занимает сетка семплера (12 ячеек: восемь one-shot — BRUH, FAH, BOOM, WOW, MEOW, BARK, BONK, PEANUT — каждый звучит один раз до конца и повторный тап обрывает свой предыдущий голос; три gate — OMG и два темполоченных: SCR 105 (скрэтч с Pixabay) и **BEAT** (бум-бэп-луп 90 BPM в 4 такта с looperman — у темполоченных стретч прибит к BPM сессии и не тюнится, а BEAT ещё и привязан к лупу по фазе: тап посреди бара продолжает бит с текущей доли такта, а не с начала файла, и он проигрывает ровно столько своих тактов, сколько стоит в общих настройках лупа — 1, 2 или 4) — звучат, пока палец на пэде; у гейтов в луп пишется реальная длительность удержания — квантизируется только начало; и пэд SOLO — зажатый SOLO мьютит всё, кроме семплера, и не пишется в луп; удары семплера записываются в общий луп и видны в редакторе Notes на отдельных лейнах без питч-сетки; кнопка **✎ Edit** включает слой редактирования: тап по пэду выбирает сэмпл и сразу его проигрывает, а рядом с сеткой открывается панель со слайдерами — питч (±12 полутонов), стретч без изменения питча (×0.5–×2, у SCR 105 залочен на BPM сессии) и громкость (0–200%); выбор сэмпла дублируется каруселью ◀ ▶ в самой панели, кнопка Reset возвращает нейтральные значения; красный ✕ в углу пэда (появляется только если у сэмпла есть записанные хиты) стирает их из лупов; пока слой активен, Rec приглушён — пэды не пишутся); в FX палец держит статтер на делении своей зоны (пять колонок: левая — только фильтр без статтера, дальше 1/4 → 1/32, линии уплотняются вправо), а по Y работает биполярный фильтр — выше середины срезает низ, ниже срезает верх, сама середина оставляет сигнал открытым. В FX-режиме верхняя строка (Notes/Chords и кнопки лупа) убирается — пад получает больше места; при выбранном басе селектор Notes/Chords тоже прячется, т.к. бас не играет аккорды. В шите **Master Effects** — 8-bit, Wah и громкость мастера. Аудио-контекст стартует только по кнопке **Start sound**.
- **Гость** (телефон) — тач-панель без зума. Ось X выбирает ступень тональности хоста; активная колонка и зоны аккордов подсвечиваются прямо на паде. В режиме Chords ось Y выбирает диатоническое расширение (triad, sus2/sus4, септ, нона); лейбл аккорда считает та же функция `resolveGesture`, что и звук на хосте. Бас всегда одна нота и по умолчанию звучит на две октавы ниже остальных инструментов (октава крутится в шите инструмента). На переднем плане — пад, Notes/Chords, инструменты, пресеты барабанов и Rec; у пада тот же переключатель Notes/SMP/FX, что у хоста (пэды семплера, SOLO и правки хитов летят контролами на хост, который их озвучивает). Эффекты инструмента, детали («More») и мастер-эффекты (8-bit/Wah/громкость) спрятаны за шитом **Advanced**. Тональность гость не выбирает — она задаётся хостом и показывается в шапке.
- **Сеть** — Socket.io: гость шлёт нормализованные координаты (`x`, `y` ∈ [0,1]) и контролы, хост озвучивает их вместе со своими касаниями. Сессии разделяются 4-символьным кодом; QR на экране хоста открывает контроллер сразу — код руками вводить не нужно. Лупы общие: хост рассылает ноты всех игроков в `host:state`, редактор **Notes** у всех показывает одну партию — чужие ноты помечены пунктиром, но редактируются так же (правки идут контролами на хост, который пишет их в луп владельца). `host:state` уходит патчами: хост мержит каждое изменение в накопленное состояние, но шлёт только сам патч (зеркала непрерывных контролов — FX-пад, уровни, эффекты, октавы — с дебаунсом ~90 мс), а полный снапшот — при входе нового гостя. Непрерывные контролы гостя (`masterFx`/`effect`/`level`/`octave`/`drumPitch`) идут через `sendControlThrottled`: коалесц по цели контрола, не чаще ~50 мс, volatile-emit (потеря кадра допустима), последнее значение всегда уходит; дискретные контролы (drumSet, loop, history, transport, пресеты, `masterHold`) остаются надёжными. Гость отвечает на `host:state` дёшево: FX-чипы перерисовываются только при реальном изменении `effects` или открытом шите, сетка драмов — только при изменённом payload, а `loopNotes` несёт счётчик версии `v`, поэтому повторные эхо-снапшоты не перестраивают ноты на паде и в редакторе.

- **Режим Lite для слабого хоста** — на экране ролей под «Open host» стоит галочка **Lite mode**: галочка ставится автоматически, если устройство выглядит слабым (≤4 ядер или ≤4 ГБ RAM по `navigator.hardwareConcurrency`/`deviceMemory`), и переключается вручную; `?lite=1`/`?lite=0` в URL задаёт режим явно. В lite аудио-граф строится урезанным по флагам `LITE` (`src/audio/effects.js`): контекст AudioContext работает на **24 кГц** (почти вдвое меньше стоимость каждого узла — осцилляторов, фильтров, конволвера, дилэев), `lookAhead` 0.05 с вместо 0.02 (реже пробуждения планировщика, больше запас на джиттер), полифония pad 8 / organ 8 / kalimba 5 / synth 6 голосов, у пада и баса один осциллятор на ноту вместо fat-стека, release пада 1.4 с вместо 2.2 (отпущенные голоса затихают раньше), **инструменты идут в сухую** — ни одного конвольвера, дилея или хоруса не строится (выживает только lowpass-фильтр баса), FX-чипов и слайдеров нет ни у хоста, ни у гостей. **Драм-шина облегчена ещё сильнее**: Distortion убран из обоих режимов (waveshaper — дорогой узел, а сэмплы и open hat на него не завязаны) — яркость и громкость заменяют фиксированный highshelf +1.5 дБ @ 3 кГц и makeup-гейн с запечённым drive-wet, подобранные замером `scripts/balance/drum-lite-check.mjs`; в lite дополнительно не строится room-конвольвер. WAV-сэмплы TR-808 грузятся все, как в full, — барабаны звучат тем же набором. **Мастер-шина** — без 8-bit и Wah: в шите остаётся только громкость (статтер и биполярный фильтр FX-пада не тронуты). Канвас тач-пада капается до 1.5× devicePixelRatio — на 3×-телефоне ~4× меньше пикселей на кадр, — а движения по паду хоста троттлятся до ~21 Гц. Рисунок пада тоже облегчён (`cheapViz`): точки записанных нот запекаются в offscreen-слой (в кадре один blit вместо круга на ноту), палец — плоская точка вместо градиентного спрайта, репейнты ограничены ~30 fps; то же у гостя на lite-хосте. Чипы эффектов, которых в lite нет, не показываются — у хоста и у гостей (хост шлёт `lite: true` в `host:state`). Луп и редактор Notes в lite не урезаны — они едят main-thread, а не аудио-поток. На хост-экране lite отмечен пилюлей `lite` в шапке.

Библиотеки с официальных CDN, все под MIT: [Tone.js](https://tonejs.github.io/) 15.0.4, [Socket.io](https://socket.io/) 4.7.5 и [QRCode.js](https://github.com/davidshimjs/qrcodejs) с jsDelivr. В `<head>` стоит только Socket.io — он нужен обеим ролям. Tone.js (~1.5 МБ) грузится лениво: `src/main.js` подтягивает его через общий `loadScript` при входе в хост (кнопка «Open host» показывает спиннер, ошибка падает в `join-error`) до импорта `host.js`, поэтому «Start sound» не ждёт сеть; гость Tone не скачивает вовсе. В `<head>` добавлены `preconnect` к `cdn.jsdelivr.net` и `cdn.socket.io`. Весь код инструмента написан с нуля на стандартах W3C (Pointer Events, Web Audio, ES-модули). Сэмплы барабанов — отдельный бесплатный набор, не MIT: см. ниже.

## Локальный запуск

Нужен Node.js 18+.

```bash
npm install
npm run dev
```

Сервер поднимется на [http://127.0.0.1:43117](http://127.0.0.1:43117) (порт меняется переменной `PORT`, лимит подключений — `MAX_CONNECTIONS`, по умолчанию 10).

1. На хост-машине открой корневую страницу и нажми **«Join as Host»**, затем **Start sound**.
2. В шапке — 4-символьный код и компактный QR. Тап по QR-карточке открывает шит **Invite**: крупный сканируемый QR на белом фоне, код и текстовая ссылка — удобно, когда хост сам телефон. Ссылка внутри QR имеет вид `http://<ip-хоста>:43117/?role=controller&code=XXXX`: открытие сразу сажает гостя в контроллер. Для localhost сервер отдаёт LAN-IP через `/api/lan`.
3. Хост играет на своём XY-паде параллельно с драм-машиной, эффектами и входящими тачами.

Быстрые ссылки: `/?role=host` открывает экран хоста сразу, `/?role=host&lite=1` — хост в режиме Lite, `/?role=controller&code=XXXX` — экран гостя.

## Публичная версия

Статика раздаётся с GitHub Pages; у такой страницы нет своего бэкенда, поэтому Socket.io-клиент переключается на сервер на Render — `PUBLIC_BACKEND_URL` в `src/network/socket.js` (`https://web-jam-tool.onrender.com`, держать в синхроне с именем сервиса). Локальные и LAN-адреса (`localhost`, `127.0.0.1`, `192.168.*`, `10.*`) по-прежнему ходят на тот же origin, что и страница.

Если сервер полон (`MAX_CONNECTIONS`), клиент показывает оверлей «Server is full» и сам ретраит, пока место не освободится.

## PWA

`manifest.json` + `sw.js` делают страницу устанавливаемой: на экране ролей есть кнопка «Install App to Home Screen» и QR со ссылкой на эту страницу. Service worker ничего не кэширует и не проксирует — его fetch-обработчик пуст (нужен только для критерия installable), джему всё равно нужен живой бэкенд.

Статика раздаётся whitelist'ом: `/`, `index.html`, `style.css`, `manifest.json`, `sw.js`, `/src/*`, `/icons/*`, `/samples/*` — всё остальное (`node_modules`, `scripts`, `*.md`) отвечает 404. Ответы жмутся через `compression` (gzip/br).

## Структура

```
index.html            экран роли + разметка экранов HOST и CONTROLLER
style.css             тёмная тема, крупные touch-элементы, no-zoom
manifest.json, sw.js  PWA: установка на домашний экран
server/server.js      Express + Socket.io: gzip (compression), whitelist-статика (+/samples), /api/lan, сессии, гейт по числу игроков
samples/              mp3-файлы семплера — 11 пэдов; источники перечислены в § «Семплер: откуда сэмплы»
src/main.js           роутер ролей, ленивые импорты вью + ленивая загрузка Tone.js
src/views/host.js     аудио-граф хоста и весь его UI (пад, шиты, экспорт, приём гостей)
src/views/controller.js  экран гостя: тач-пад, переключатели, зеркала шитов
src/audio/engine.js   Tone.js контекст, мастер-шина (gain→compressor→masterFx→limiter, громкость из шита), BPM
src/audio/synth.js    голоса инструментов, лады, аккорды, resolveGesture, PerformanceRecorder
src/audio/drums.js    драм-машина TR-808: 8 дорожек, сэмплы + синтез-fallback, триоли, пресеты
src/audio/sampler.js  пэд-семплер хоста: SAMPLE_BANK (oneshot/gate), пулы GrainPlayer, per-pad чок, pitch/stretch/volume
src/audio/effects.js  createInstrumentBus / createDrumBus / createMasterFx, профиль LITE и lite-наборы FX-чипов
src/audio/export-loop.js  экспорт лупа: MIDI (SMF, без семплера) и WAV/MP3 (Tone.Offline, семплер рендерится; MP3 — lamejs с CDN)
src/ui/touch-pad.js   Pointer Events → нормализованные координаты, канвас-рендер
src/ui/sample-grid.js общая сетка семплера: мультитач-пэды, SOLO-гейт, edit-слой (панель со слайдерами pitch/stretch/volume + каруселью, ✕ на пэдах с хитами)
src/ui/note-roll.js   общий редактор нот (вставка/удаление/перенос/resize/выделение, лейн-режим семплера)
src/ui/drum-grid.js   общая сетка секвенсора для хоста и гостя
src/ui/quiet-touch.js button → div[role=button] против вибрации iOS
src/ui/scroll-edges.js  метки «есть ещё контент» у скроллеров
src/ui/install-share.js  установка PWA и QR на экране ролей
src/ui/icons.js       SVG-иконки кнопок
src/network/socket.js JamSocket: выбор backend, события, volatile-move, sendControlThrottled, гейт «full»
src/network/load-script.js  единый ленивый загрузчик CDN-скриптов (Tone.js у хоста, QRCode)
scripts/              стенды и пробы: perf-probe, cpu-sampler, verify-*, screenshot-ui и др.
```

## Драм-машина: сэмплы TR-808

Семь голосов грузятся с jsDelivr (GitHub-CDN, без `@` в URL — scoped npm-адрес отвечает 400):

| Голос | Файл |
| --- | --- |
| Kick | `BD/BD0025.WAV` |
| Snare | `SD/SD2575.WAV` |
| Hi-Hat | `CH/CH.WAV` |
| Clap | `CP/CP.WAV` |
| Open Hat | `OH/OH75.WAV` |
| Tom | `MT/MT25.WAV` |
| Cowbell | `CB/CB.WAV` |
| Rimshot | `RS/RS.WAV` |

Базовый URL: `https://cdn.jsdelivr.net/gh/fluid-music/open-drums/tr-808/TR808WAV/`.

Источник — набор **Roland TR-808 sample set 1.0.0** (Michael Fischer / Technopolis, 1994), названный в `TR808.TXT` **ABSOLUTELY FREE**; пакет [`@fluid-music/tr-808`](https://www.npmjs.com/package/@fluid-music/tr-808) пишет «no licensing restrictions». Это не лицензия MIT — MIT относится к коду инструмента.

Если голос не загрузился за 4 секунды, он остаётся на синтезе (Membrane / Noise / Metal), а пилюля на экране хоста говорит, какие голоса на сэмплах, какие — на fallback. У clap начало файла подрезается до пика, чтобы удар сидел в сетке. Уровни голосов отбалансированы по измеренным peak/RMS, и синтез-fallback подобран под громкость своего сэмпла — замеры лежат в `scripts/balance/`. Open hat дополнительно приглушён относительно остальных голосов — на полной громкости он резал микс.

## Семплер: откуда сэмплы

Все mp3 лежат в `samples/` и отдаются whitelist-маршрутом `/samples`. Ниже — первоисточник каждого файла (источник, автор, год), чтобы оригинал можно было найти. По лицензиям: `scratch-105.mp3`, `cat-meow.mp3`, `dog-bark.mp3`, `bonk.mp3` — Pixabay Content License; остальные файлы — пользовательские загрузки, права на первоисточники не очищены, поэтому они не для коммерческого использования — в UI семплера стоит красная пометка, а в аудио-экспорте они по умолчанию выключены (см. § «Экспорт»).

| Файл | Пэд | Режим | Источник |
| --- | --- | --- | --- |
| `bruh.mp3` | BRUH | one-shot | «Bruh» — Vine пользователя CallMeLyod (1 мая 2014): баскетболист Тони Фармер падает на колени после приговора в суде, оператор комментирует вздохом «bruh». |
| `fah.mp3` | FAH | one-shot | «Fahhh» — выкрик стримера Taileon (2024). |
| `scratch-105.mp3` | SCR 105 | gate, bpm | «Scratch 105 bpm» от freesound_community — Pixabay (Pixabay Content License). |
| `boom-bap-90bpm.wav` | BEAT | gate, bpm, loop-sync | «Bassy 90s Old School Boom Bap Drum Beat 90 BPM» — Alabafruit, looperman.com (загружен 16 авг 2020; бесплатный луп для коммерческого и некоммерческого использования по условиям сайта, см. раздел Loops в справке Looperman). 4 такта, оставлен в WAV — обрезка/паддинг mp3 сбивали бы попадание в сетку. |
| `vine-boom.mp3` | BOOM | one-shot | Драматический бас-бум из библиотеки звуковых эффектов приложения Vine (~2014–2015). |
| `anime-wow.mp3` | WOW | one-shot | Возглас «Wow!» из аркадной игры Parodius! (Konami, 1990); использовался как стоковый эффект в аниме (Fairy Tail) и у PewDiePie. Файл укорочен до 2.35 с с затуханием — исходник звучит ~4 с. |
| `omg-hell-nah.mp3` | OMG | gate | «Oh my god bro, oh hell nah man» — реакция-нарезка TikTok, пользователь osofaneto (~2019–2020). |
| `cat-meow.mp3` | MEOW | one-shot | «Funny Cat Meow» — Pixabay (Pixabay Content License). |
| `dog-bark.mp3` | BARK | one-shot | «Dog Bark» от DRAGON-STUDIO — Pixabay (Pixabay Content License). |
| `bonk.mp3` | BONK | one-shot | «Bonk Sound effect» от thecoolcookie17 — Pixabay (Pixabay Content License). |
| `peanut-butter.mp3` | PEANUT | one-shot | Ребёнок пишет «Nutella», а произносит «peanut butter» — оригинал: https://youtube.com/shorts/654nhKfz5Vs |

## Луп, редактор Notes и Reverse

Луп квантуется к сетке 1/16 `Tone.Transport` — один тик `scheduleRepeat('16n')` на рекордер играет шаг из индекса `#byStep` — и хранит ноты и хиты семплера (событие с `instrument: 'sampler'` и полем `sample`; SOLO не пишется); длина — 1, 2 или 4 бара (кнопка циклит 2 → 4 → 1). Эффекты в запись не попадают: луп слышен через текущие ручки. Аккорды сохраняются группой степеней лада. Сокращение длины не теряет события: отрезанные хвосты складируются в стэш и возвращаются при регроу (2→4→2 возвращает ровно исходный луп; голос воскресает только целиком), а удалённые вручную ноты из стэша вычищаются и не воскресают.

Редактор **Notes** — общий у хоста и гостей: шит всегда открывается на выбранном инструменте, а при открытом SMP-паде — сразу на лейнах семплов (питч-сетка исчезает, тап по имени лейна — прослушка, хит двигается по времени и вертикально — драг между лейнами переносит его на другой пэд; у gate-сэмплов длительность тянется правым краем, как у ноты). Для обычных инструментов: тап по пустой клетке внутри лада ставит ноту, тап по ноте удаляет, драг двигает (нота может частично свисать за край лупа — смещение отбраковывается, только если полоска целиком уходит за сетку), правый край меняет длительность. Режим «select and move» — выделение и перенос группы; при выделенной группе та же resize-ручка тянет все выбранные ноты разом, а кнопка **duplicate** копирует их сдвигом на занятую ширину — ноты одного такта дублируются в следующий такт на те же позиции, фраза в два такта — на следующие два (если влезает), а иначе вплотную за оригиналом — и после дублирования выделяются именно копии, а не исходники; режим сам выключается при смене инструмента и при новом входе в шит. Рамка выделения тянется с пустого места и на тачах тем же одним жестом, что мышью, а любой драг (нота, группа, ресайз, рамка) у края поля прокручивает ролл, показывая, куда летит переносимое. Полоски того же шага складываются короткая-поверх-длинной, при равной длине — текущий инструмент сверху; полоски не залезают на линейку тактов, а ряды вне лада отчётливо затемнены штриховкой. Undo / Undo all / Redo работают и в шите, и стрелками в плей-баре — личные, откатывают только собственные правки игрока: каждый записанный жест (палец вниз→вверх, включая слайды и смену аккорда на лету) — отдельная запись истории, поэтому undo снимает ровно один жест, а не всю сессию записи; отмена применяется точечно — звучащие в этот момент ноты, которых правка не касается, продолжают играть. «Undo all» снимает последнюю правку на листе вообще. Redo тоже личный — накатывает только свои отмены. Удержание кнопки ⟲/⟳/Undo all подсвечивает, какие ноты затронет отмена — на паде кольцом и в ленте рамкой. Очистка: тап по `clr` (корзина) чистит только свой луп, **удержание** — все лупы (само удержание и есть подтверждение); `clear inst` в шите убирает текущий инструмент только из своего лупа. Подсветка хитов на пэдах семплера (✕ в edit-слое) пересчитывается на каждое изменение лупов и смену числа тактов — не только при открытом слое редактирования.

Reverse стоит у калимбы: `ScriptProcessor` пишет хвост и играет его задом наперёд. На `http://` в LAN AudioWorklet недоступен, поэтому его в живом тракте нет.

В клетке драм-машины три состояния: пусто → удар → триоль внутри этой доли (цифра 3) → пусто. Repeat Off/1/2 бара зеркалит первые бары на остальные шаги. Луп по умолчанию 32 шага (два такта). Сложное редактирование — repeat-зеркала, длина 16/32/64, триплеты и pitch барабанов (±12 полутонов) — открывается галочкой **Advanced** в драм-шите; без неё остаются пресеты, тап-набор и зум. Пресеты (Four, Break, Offbeat, Jersey — на кнопке короткое имя, полное «Jersey Club» в тултипе, — Trap и Empty) живут рядом крупных кнопок на главном экране хоста и в футере гостя — бит меняется в один тап; текущий подсвечен, ручная правка сетки снимает подсветку. У Trap два такта: первый — восьмые, второй — шестнадцатые с роллами закрытого хэта (клетки-триоли).

## Экспорт

Кнопка **Export** на хосте: луп ×N повторов (1–128).

- **MIDI** — SMF-файл (PPQ 480): ноты всех инструментов по каналам, барабаны на канале 10. Хиты семплера в MIDI не попадают — у них нет питча.
- **WAV / MP3** — офлайн-рендер (`Tone.Offline`, 44.1 кГц стерео) той же цепочки, что и живой тракт: инструменты, барабаны и семплер → master → compressor → masterFx → limiter. Формат выбирается каруселью ‹ WAV/MP3 › — средняя кнопка экспортирует выбранное. Учитываются mute/solo, уровни, текущие master-эффекты и тюнинг пэдов (pitch/stretch). MP3 кодируется lamejs (`@breezystack/lamejs`, лениво с jsDelivr, 192 kbps). Галочка **Keep meme samples out of the audio file** стоит по умолчанию — сэмплер тогда не рендерится вовсе (`PadSampler` даже не создаётся); снятая галочка записывает сэмплы, но такой файл не очищен для коммерческого использования (первоисточники — § «Семплер: откуда сэмплы»). На телефоне файл уходит через системный шит шаринга (`navigator.share`, там есть «Save to Files») — `<a download>` на мобильных браузерах игнорируется; если жест протух за рендер, кнопка встаёт в «Tap to save» — повторный тап сохраняет тот же файл. На десктопе — обычное скачивание.

## Производительность

Узкие места найдены замером и убраны (план — `OPTIMIZATION_PLAN.md`):

- **Сеть**: `host:state` рассылал ВЕСЬ накопленный state на каждый контрол — при 30 Гц FX-пада это был шторм полных снапшотов, а гость на каждый эхо-патч пересобирал DOM. Теперь — патчи + дебаунс зеркал (~90 мс) + `sendControlThrottled` (volatile, ~20 Гц) + версия `v` у `loopNotes`.
- **Аудио-граф хоста**: 5 конволверных ревербов считали свёртку всегда; статтер создавал и убивал `FeedbackDelay` на каждый захват. Теперь 2 общих send-конволвера + драм-рум (3 свёртки всего), у статтера один постоянный узел.
- **Хот-пасс записи**: линейные сканы `#events` и `localeCompare` на каждый move. Теперь индексы `#byStep`/`#byVoice`, кэш `notes()`, один тик `scheduleRepeat('16n')` на рекордер.
- **Загрузка**: Tone.js (~1.5 МБ) грузился синхронно всем — теперь только хосту, лениво; плюс gzip и whitelist-статика на сервере.

Замер `perf-probe` на одном сценарии (хост + гость, транспорт играет, у хоста открыт Notes-лист, у гостя Rec, слайды по паду, затем FX-пад; фазы по ~10 с): «до» — коммит до оптимизаций (`4742757`), «после» — текущий код, «lite» — тот же код с `?lite=1`. CPU — доля времени main-thread вкладки:

| Метрика | До | После | Lite |
| --- | --- | --- | --- |
| CPU хоста, idle | 2.8% | 3.3% | 2.9% |
| CPU хоста, Rec + слайды | 15.4% | 12.9% | 11.7% |
| CPU хоста, FX-пад | 9.9% | 8.1% | 7.7% |
| CPU гостя, FX-пад | 16.6% | 11.6% | 11.9% |
| `host:state` из хоста, FX-пад | 40/с | 20/с | 20/с |
| `host:state` в гостя, FX-пад | 40/с | 20/с | 20/с |
| DOM-ноды у гостя, FX-пад | 13 823 | 2 412 | 2 374 |
| Аудио-узлов создано за фазу FX-пад | 529 | 165 | 165 |

Пробник меряет main-thread вкладок; у lite основной выигрыш — в аудио-потоке (меньше голосов и свёрток): `scripts/balance/reverb-perf-check.mjs` даёт ~2.1 с против ~0.62 с офлайн-рендера на 4 с аудио (full vs lite — медианы на той же машине), плюс ещё ~45% за счёт частоты дискретизации контекста 24 кГц, которую офлайн-замер не видит. Баланс lite-драмов против полной шины проверяется `scripts/balance/drum-lite-check.mjs` (peak/RMS/air на одном паттерне).

Как мерить — стенд гоняет настоящий Chrome, открывает обе роли, включает звук и проигрывает сценарий фаз `idle` → `rec-drag` → `fxpad`:

```bash
npm install                 # puppeteer-core ставится как devDependency
npm run dev                 # в отдельном терминале
node scripts/perf-probe.mjs --url http://127.0.0.1:43117 --label after
# lite-режим хоста:
node scripts/perf-probe.mjs --url http://127.0.0.1:43117 --label lite --hostquery "?role=host&lite=1"
```

Отчёт попадает в `/tmp/perf-<label>.json` (на Windows — temp-директория ОС; `--out` задаёт файл явно): доля CPU (`cpuPercent`), частота кадров (`rafPerSecond`), частота сообщений в сокет (`wsSendPerSecond` / `wsRecvPerSecond`) и число созданных аудио-узлов (`audioNodesCreated`). Параллельно можно запустить `node scripts/cpu-sampler.mjs` — он снимает CPU процессов Chrome из `/proc`. Остальные скрипты в `scripts/` — сценарные пробы: `jam-scenario.mjs`, `verify-drums.mjs`, `verify-shared-notes.mjs`, `transport-sync-probe.mjs`, `screenshot-ui.mjs` и др. `stuck-note-probe.mjs` ловит зависшие голоса: голос считается зависшим только если его атака пережила целый цикл лупа без `triggerRelease` (легитная записанная нота в середине спана — не баг), а очистку лупа между сценариями проба делает реальными pointerdown/up на `btn-loop-clear` — `.click()` на нём не срабатывает, кнопка слушает только pointer-события (тап — свой луп, удержание — все).

Заметка для Windows: `>nul` в cmd создаёт в корне реальный файл `nul` (зарезервированное имя устройства — обычные `del`/`rm` его не берут, и в git он висит untracked-мусором; в `.gitignore` уже добавлен). Удалить: `python -c "import os; os.remove('//?/<абсолютный-путь>/nul')"` — прямые слеши переживают любой shell.

Ключевые правила производительности: панель перерисовывается только по событию (никаких холостых rAF-лупов), тачи уходят в сеть не чаще 30 Гц и только при реальном изменении координат, непрерывные контролы гостя коалесцируются и летят volatile не чаще ~20 Гц (`sendControlThrottled`), `host:state` рассылается патчами, а не полным состоянием, гость не перестраивает DOM на повторных эхо-патчах (diff по `effects`/`octaves`/`drums`, версия `v` у `loopNotes`), рекордер лупа ищет события по индексу `voiceId` вместо линейных сканов, кэширует `notes()` и играет луп одним тиком `scheduleRepeat('16n')` по индексу шага `#byStep` вместо расписания на каждое событие, рассылка `loopNotes` дебаунсится ~80 мс с немедленным flush на stop/clear/undo, открытый Notes-лист не пересобирается на каждую записанную ноту — `renderNoteRoll` при неизменной «рамке» (высоты, шаги, зум, инструмент, лад) точечно патчит полоски по ключу `voiceId@midi`, а во время записи хост и гость красят его по таймеру ~180 мс (стоп/undo/ручные правки — сразу), аудио-узлы создаются один раз при старте — на касание идут только триггеры и установка параметров (статтер крутит один постоянный FeedbackDelay: захват переписывает `delayTime`/`feedback`, узел не пересоздаётся), ревербы инструментов — два общих send-конволвера (room 1.8 с для organ/kalimba/synth, hall 5.5 с для пада) вместо отдельного конволвера на цепочку — в живом тракте три свёртки с учётом драм-рума, а не пять.

## Статус

Работает: выбор роли (с Lite-режимом хоста для слабых устройств), QR-вход, сессии, стрим координат, XY-пад хоста, драм-машина TR-808 (8 дорожек, синтез-fallback, свои Cut/Room, пресеты и триоли), инструменты Pad/Bass/Organ/Kalimba/Synth в тональности хоста с легато у пада и баса, семплер-режим пада (9 пэдов с per-pad чоком: четыре one-shot + пять gate — из них только SCR 105 жёстко синхронизирован с BPM сессии; SOLO-гейт, тюнинг питча/стретча жестами, запись хитов в луп (у гейтов квантизируется только начало — конец звучит столько, сколько держали), лейн-редактор) у хоста и гостей, эффекты гостя на живой шине, общие лупы с редактором Notes и общей историей, мастер-эффекты (Stutter/Cutoff на FX-режиме пада, 8-bit/Wah/громкость в шите), mute/solo по голосам, экспорт MIDI/WAV/MP3, PWA-установка, публичный бэкенд на Render с гейтом по числу игроков. Интерфейс — mobile-first: без зума, без мелких крутилок; кнопки несут SVG-иконки и короткие подписи (у FX-режима пада — ножницы, у очистки — корзина), полные имена эффектов живут в шитах деталей — на узких экранах и в landscape текст нигде не переполняется.
```


## `PROMPT_CONTEXT.md` — 133 lines

```md
# Контекст проекта: DoggoJam — Real-time Web Jam Tool (Clean Room Implementation)

> Этот файл — снимок ТЕКУЩЕГО состояния кода. Если текст расходится с кодом — верен код; обнови этот файл в той же правке. Удалённое из кода удаляй и отсюда. Исключение — секция «Убрано — не возвращать» в конце.

Веб-инструмент для совместного музыкального творчества: телефоны гостей — XY-тач-контроллеры, весь звук считает одна машина-хост. Ниже — описание фактической архитектуры кода, а не пожелания.

## 1. Стек технологий
- Frontend: HTML5, CSS3, Vanilla JS (ES-модули), Pointer Events. Никаких фреймворков и сборщика.
- Audio Engine: Tone.js 15.0.4 (`https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js`). Работает ТОЛЬКО на Хосте; на телефонах гостей аудио-код даже не импортируется (ленивые импорты в `src/main.js`). Сам скрипт не стоит в `<head>` — `enterHost()` грузит его через общий `loadScript` до `import('./views/host.js')` (host.js читает `globalThis.Tone`), кнопка «Open host» крутит спиннер (`is-loading`), ошибка → `join-error` на экране ролей. Прогрев идёт при входе в host-экран, а не по «Start sound» — скачивание не требует жеста, а тап не ждёт сеть. Гость Tone не грузит: `controller.js` и его импорты не трогают `globalThis.Tone` (константы из `audio/*` — без обращения к глобалу; `AudioEngine` читает его только в конструкторе).
- Real-time/Network: Socket.io 4.7.5 — клиент с CDN (`cdn.socket.io`, единственный синхронный `<script>` в `<head>` — нужен обеим ролям), сервер `socket.io` в `server/server.js`. В `<head>` — `preconnect` к `cdn.jsdelivr.net` и `cdn.socket.io`.
- Server: Node.js 18+, Express 4 + `compression` (gzip/br); статика — whitelist (`/`, `index.html`, `style.css`, `manifest.json`, `sw.js`, `/src`, `/icons`, `/samples`; всё остальное, включая `node_modules`/`scripts`/`*.md` — 404). Порт 43117 (env `PORT`), лимит подключений `MAX_CONNECTIONS` (по умолчанию 10) с экраном «Server is full» и авторетраем.
- QR: QRCode.js (davidshimjs) с jsDelivr, подгружается лениво через `loadScript`. После рендера канвас библиотеки синхронно заменяется на `<img>` из `toDataURL` — штатный async-свап qrcode.js (проба data-URI) может не сработать, тогда сырой canvas остаётся на своём нативном размере (168/512px), вылезает за карточку и QR не сканируется. В CSS `canvas` включён в те же селекторы размера, что и `img`/`table` — страховка, если свап не случится.
- PWA: `manifest.json` + `sw.js` (service worker-заглушка: fetch-обработчик пуст — нужен только для критерия installable, запросы идут в сеть напрямую), кнопка «Install App to Home Screen».
- Деплой: локально/LAN — Socket.io на той же машине, что и страница; публичная сборка (GitHub Pages) ходит в бэкенд на Render: `PUBLIC_BACKEND_URL = https://web-jam-tool.onrender.com` (`src/network/socket.js`).
- Target Devices: мобильные браузеры (Гости-контроллеры), десктоп/планшет/телефон (Хост).

## 2. Структура файлов проекта
- `/index.html` — экран выбора роли (галочка «Lite mode» в карточке хоста, кнопка «AI use disclosure» → шит `#ai-disclosure` с текстом об использовании ИИ при разработке) + разметка экранов HOST и CONTROLLER (все шиты, сплэши, оверлей «Server is full») + общий шит справки `#help-sheet` на уровне body (вне клонируемых экранов — переживает `resetScreen`): кнопки `?` (`data-action="help"`) в топбаре хоста и в баре гостя, ряды рендерит `src/ui/help.js`.
- `/style.css` — единая тёмная тема «вечерний лес»: глубокий зелёно-чёрный фон, моховые карточки, тёплый светлый ink для текста и границ, приглушённый янтарь как акцент (светлой темы нет). Семантические переменные: `--ink`/`--line` — текст и границы, `--on-accent` — тёмный текст на насыщенных заливках (янтарные чипы, solo), `--text-on-color` — светлый текст на цветах инструментов, `--ink-rgb`/`--shadow-rgb`/`--bg-rgb`/`--sun-rgb`/`--plant-rgb` — RGB-тройки для `rgb(var(--x) / α)`, `--row-blocked` — недиатонические ряды ролла, `--sampler-hit` — вспышка пэда сэмплера. Цвета инструментов/дорожек (--row, --inst, FX_COLORS, INSTRUMENT_COLORS) остаются насыщенными и общими для CSS и канваса; мягкие подложки шагов `--row-soft` считаются через `color-mix(--row 20%, --bg-elevated)`. Крупные touch-элементы, no-zoom; на контроллере страница скроллится вертикально, тач-пад — нет. Три раскладки главных экранов: **портрет телефона** — `.host-app`/`.screen--controller` flex-колонна, у хоста `.host-tools` стоит `display:contents`, чтобы `.tempo-panel` (порядок 2) всплывала между `topbar` и `play-bar`, а секции шли под падом; **десктоп** (`min-width:1024px and min-height:640px`) — CSS-grid: `topbar`+`play-bar` на всю ширину, слева `pad-stage` на остаток высоты, справа скроллящаяся колонка `.host-tools`/`.controller-foot`; **landscape телефона** (`orientation:landscape and max-height:560px and pointer:coarse` — десктопное окно сюда не попадает) — grid 7fr/3fr (пад занимает ~70% ширины): верхние бары (`.topbar` у хоста, `.controller-bar` у гостя) скрыты полностью — JS переносит Back и Play в `.play-bar` (между чипами Notes/Chords и Rec; Play/Rec/Notes/Chords/sampler-Edit — квадратные icon-only кнопки (иконки Notes/Chords: восьмая нота vs три ноты на одном стебле, чипы подписаны иконками через paintIconButton)), в FX-режиме плей-бар прячется вместе с ними; справа скролл-колонка. Настройки живут в сворачиваемых `.tool-sec` (заголовок `.tool-sec__head` — div, не button: с него стартует скролл страницы; `.tool-sec__value` — сводка текущего значения, `.tool-sec__mini` — карусель инструмента в свёрнутом виде). Инструменты — сетка `.inst-list` (`auto-fill minmax(168px,1fr)`, в landscape телефона — простой список; на тач-устройствах и ≤700px секция стартует свёрнутой в карусель) из `.inst-card` (безбордерный pick с именем+свотчем, выбранная карточка `.is-on` заливается цветом инструмента через `--inst`, у хоста `.inst-card__mix` с S/M, `.inst-card__more` → FX-шит этого инструмента; в lite MORE прячет `.is-lite`). Чипов уровней FX нет вообще — настройка только через MORE-шит. Edit notes — компактная кнопка `.tool-sec__edit` в шапке секции инструментов рядом со сводкой; клики по контролам внутри шапки не сворачивают секцию. Скролл: `touch-action: pan-x pan-y` у всех кнопок/чипов/карточек — вертикальный (и горизонтальный в `.chips--scroll`) свайп с любого контрола скроллит страницу, тап срабатывает как клик; `touch-action:none` осталось только у жестовых поверхностей (`.pad`, `.roll__key`, `.roll__note`, `.sampler-pad`, `input[type=range]`), `.step` — `pan-y`. Мобильный хост: высота пада задана в `.pad-stage .host-pad` (56vh, min 300px), у гостя — `.pad-wrap` (56vh, min 280px) — специфичность обязана перекрывать `.pad {height:100%}`, иначе пад схлопывается до интринсик-высоты канваса; на ≤480px `.play-bar` переносится: Rec/undo/redo/clr на первой строке, пара Notes/Chords — на второй (order:2, прямо над падом); пресеты драмов (`.drum-presets`) всегда переносятся (`flex: 1 1 84px` — на узких колонках ломаются в несколько рядов). Stage-шиты (`.fx-sheet--stage`): карточка сама скроллится (`overflow-y:auto`), у `.sequencer` стоит `min-height` — иначе при открытой панели Advanced (драм-FX слайдеры) сетка сжималась флексом до нуля и клетки переставали кликаться. В landscape телефона карточка stage-шита — grid `1fr / minmax(196px,30%)`: редактор (`.roll`/`.sequencer`) занимает левую колонку на всю высоту (`position:sticky; top:0` — при скролле карточки сетка не уезжает), все контролы (карусель инструмента, stage-bar кнопки по две в ряд, stage-head, пресеты/BPM/Advanced/hint) уходят в правую колонку-рейл; `grid-template-rows` — контентные строки + последняя `minmax(0,1fr)`, чтобы хвост рейла ел свободное место.
- `/server/server.js` — Express + Socket.io: `compression`, whitelist-статика, `/api/lan` (LAN-IP для QR), сессии по 4-символьным кодам, роутинг тачей/контролов, гейт по числу подключений.
- `/src/main.js` — роутер ролей, ленивые импорты вью, ленивая загрузка Tone.js в `enterHost()` (спиннер `is-loading` на кнопке, ошибка → `join-error`; скрипты с CDN — через `loadScript(src, timeout)` с таймаутом, иначе зависшая загрузка висела бы вечно), `?role=host` / `?role=controller&code=XXXX`, регистрация SW. Каждая попытка входа инкрементит `entryToken`: устаревший результат/ошибка асинхронной инициализации не может сбросить экран, который уже заняла новая попытка (раньше вылет на экран ролей случался дважды подряд), а поздно разрешившийся вью после «назад» уничтожается — иначе его комната оставалась бы жить за скрытым экраном. Если клиент Socket.io не поднялся из `<head>`-скрипта (404 на публичной странице), `ensureSocketIo()` догружает его с бэкенда (`socketServerUrl()/socket.io/socket.io.js`). Режим хоста выбирается галочкой `#role-lite` до входа: автодетект слабого железа (`hardwareConcurrency`/`deviceMemory` ≤ 4) лишь предустанавливает галочку, `?lite=1`/`?lite=0` перекрывает; `enterHost(lite)` передаёт `LITE`-флаги в `createHostView`, а подпись кнопки переключается «Open host» ↔ «Open host — Lite». Кнопки «назад» (`[data-action="back"]` в обоих экранах) закрывают сессию только по удержанию ~700 мс или по второму тапу в окне 1.8 с — одиночный тап лишь подсвечивает кнопку `is-arming` (та же механика, что у clear-all), свод пальца или истёкшее окно снимают подсветку. Обработка делегирована на документе: `resetScreen` подменяет экраны целиком, собственный обработчик кнопки не пережил бы пересоздание. По той же причине делегировано и открытие справки (`[data-action="help"]` → `#help-sheet`; закрытие — Done, тап по подложке, Escape).
- `/src/views/host.js` — сборка аудио-графа хоста и весь его UI (принимает `lite`-флаги: `createHostView({ lite })`, граф собирается урезанным, `lite` уходит и в `AudioEngine` — 24 кГц/`lookAhead`, — и в `TouchPadRenderer.maxRatio`/`TouchPad.throttleMs`; `host:state` несёт `lite: true`, в шапке пилюля `lite`): XY-пад с режимами Keys/SMP/FX (data-padmode: notes/sampler/fx) (пять X-зон: левая — только фильтр без статтера, дальше Stutter 1/4–1/32; Y биполярный — выше середины high-pass, ниже low-pass, середина — байпас; отпускание гасит статтер и открывает фильтр; в FX-режиме весь `.play-bar` (Notes/Chords + Rec/undo) прячется ради места под пад, при басе прячется только селектор Notes/Chords — аккордов у баса нет), драм-шит, Notes-шит, Master-шит (8-bit/Wah/громкость; в lite — только громкость), экспорт, приём тачей и контролов гостей, рассылка `host:state`/`host:pulse`. Биполярный фильтр мастера имеет владельца (`filterHolder` — `'host'` или peerId последнего движения cutoff/hipass): уход гостя-владельца посреди жеста (`peer:leave`, реконнект комнаты) открывает фильтр, чужой уход — нет. Флаг статтера у хоста тоже читается с движка (`masterFx.holding()`), а не из `state.masterFx.hold`: захват мог отвалиться mid-schedule, и тогда зеркальный флаг навсегда глушил статтер на тачпаде — погасшие флаги сейчас вычищаются тем же путём. Если сессия так и не открылась (`createSession` бросил), `abortBoot()` гасит пад/сетку/рендерер/таймеры и отсоединяет сокет — на сервере не остаётся висящего подключения. Раскладка главного экрана: `.host-tools` = `.tempo-panel` (`#btn-bars` + `#bpm-presets`) → `.tool-sec` «Key & scale» (`#sec-harmony`, свёрнута) → «Instrument» (`#sec-instruments`, карточки `#instrument-row .inst-card` с pick/S-M/MORE; свёрнутая — карусель `.inst-carousel` с `[data-inst-cycle]`) → «Drums» (`#sec-drums`, пресеты `#host-drum-presets` + S/M + `#btn-drums`) → `#btn-master` → `#host-log` последним. Сводки в заголовках красит `paintSecValues()` (`#sec-harmony-value`/`#sec-inst-value`/`#sec-drums-value`), карусель — `paintInstrumentMini()`; сворачивание — делегированный клик на `.tool-sec__head` (заголовок — div, скролл страницы с него работает). MORE карточки и выбор инструмента открывают `#host-fx-sheet` через `openFxSheet(instrument)` — слайдеры крутят `state.fxFor`, заголовок `#host-fx-title` зовёт инструмент по имени. Драм-FX — слайдеры `#host-drum-fx` внутри панели Advanced драм-шита (`renderDrumFx`; в lite пусто). В landscape телефона topbar скрыт: `placeLandscapeChrome` (matchMedia change) переносит `#btn-transport` и Back в `#play-bar` и возвращает обратно при повороте. В lite на `#host-screen` вешается класс `is-lite` — CSS прячет `.inst-card__fx`/`.inst-card__more`. Смена инструмента не останавливает запись и не сбрасывает режим пада/аккорды — выбор остаётся там, где его оставил пользователь; удерживаемый палец привязан к инструменту момента касания (`padFingers` у хоста, `fingerInstruments` у гостя + `instrument` в каждом тач-пэйлоаде), поэтому move/up старого пальца не переписываются на новый инструмент и не ставят аккордовых нот. Хит сэмплера — включая прилетевший от гостя — никогда не сбивает удерживаемый FX-статтер/фильтр: режимы пада взаимоисключающие, значит держит жест чужой палец на другом устройстве (старое `knockFxHold` убрано). Пока тейк открыт, `.pad.is-recording` перекрашивает центральный `.pad__pulse` в красно-розовый (та же beat-анимация `pad-beat`, класс ставится из реального флага рекордера — у хоста `paintRecButton`, у гостя `setRecording` и синк `recording` из `host:state`). Кнопка `?` в `.topbar__actions` открывает общий шит справки `#help-sheet`; в landscape-хроме она переезжает в play-bar вместе с Play/Back (тот же `placeLandscapeChrome`/`chromeHomes`). Длина лупа — `#btn-bars` и чипы `#host-drum-length` — на `bindHoldTap`: тап меняет длину, удержание на рост дублирует звучащие бары в добавленные (предпросмотр `is-arming--dup` включается только когда холд реально копирует).
- `/src/views/controller.js` — экран гостя: тач-пад, Notes/Chords, Rec — на переднем плане; `.controller-foot` несёт сворачиваемые секции «Instrument» (карточки `.inst-card`: pick + MORE; свёрнутая — карусель `[data-inst-cycle]` + `[data-inst-name]`) и «Drums» (пресеты `#controller-drum-presets-main` + `#controller-drums`), в конце — кнопка `#controller-master`, открывающая мастер-шит (8-bit/Wah/громкость; в lite — только громкость). Отдельного шита «Advanced» нет: MORE у карточки открывает общий `#controller-fx-sheet`, нацеленный на инструмент карточки (`state.fxFor`; слайдеры громкости, октавы и эффектов этого инструмента). У пада тот же переключатель Keys/SMP/FX: FX-жесты летят на хост как `masterFx`/`masterHold` контролы по `controller:control`: `masterHold` (фронт статтера) и финальный сброс фильтра на отпускании пальца — надёжно через `sendControl`, движения биполярного фильтра `masterFx` — через `sendControlThrottled` (тот же путь у всех слайдеров шитов). Лад у гостя не выбирается — только отображается в шапке (задаёт хост). Зеркала драм-сетки и Notes-редактора (правки уходят контролами на хост). Из `host:state` гость читает и `lite`-флаг (класс `is-lite` на `#controller-screen`): на lite-хосте `instrumentFxSpecs`/`drumFxSpecs` возвращают пустые списки — FX-чипов и FX-слайдеров нет, но кнопка MORE остаётся: в шите всегда живут слайдеры громкости и октавы. `masterFx.hold` у гостя синкается с эхо `hold:false` даже посреди его жеста — иначе украденный/сброшенный хостом холд оставлял локальный флаг включённым и статтер молча не срабатывал, пока палец едет. На `host:state` гость отвечает дёшево: `renderGuestFx` — только при реальном изменении `effects` или открытом FX-шите, `syncPadMarks` — при изменении `loopNotes` (у `loopNotes` счётчик `v` — повторное эхо той же версии пропускает пересборку нот и репейнты, флаги undo/rec всё равно обновляются), `applyHostDrums` диффит payload поклеточно и при отсутствии изменений не трогает DOM вообще. Чипы Loop в драм-шите гостя (`#controller-drum-length`) — на `bindHoldTap`: тап шлёт `{ drumLength }`, удержание на рост — `{ drumLength, duplicate: true }` (хост копирует бары в новые). Кнопка `?` в `.controller-bar` открывает тот же `#help-sheet` и тоже переезжает в play-bar в landscape-хроме.
- `/src/audio/engine.js` — Tone.js контекст, мастер-шина (`Gain → Compressor → masterFx → Limiter(-2)`; гейн — `state.masterFx.volume`, дефолт `DEFAULT_MASTER_GAIN` = 0.78, крутится слайдером в Master-шите), BPM, `lookAhead = 0.02`, duck/restore при уходе вкладки в фон. `start()` только по жесту «Start sound».
- `/src/audio/synth.js` — голоса инструментов, лады, аккорды, `resolveGesture` (единая функция «палец → ноты/лейбл» для хоста и гостя), `PerformanceRecorder` (лупы на `Tone.Transport`), `padNoteMarks` (луп-ноты → точки-марки на тач-паде). `TouchSynth` принимает `lite` (флаги LITE): `lowPolyphony` меняет пулы на pad 8 / organ 8 / kalimba 5 / synth 6, `singleFat` ставит `count: 1` у fat-осцилляторов пада и баса.
- `/src/audio/drums.js` — драм-машина: 7 дорожек, сэмплы TR-808 с jsDelivr + синтез-fallback, сетка 16/32/64 шага, триоли, пресеты (элемент паттерна — шаг или `{ s: шаг, d: 3 }` для триоли, раскладку по длине делает `tileCells`), repeat, общий pitch ±12 полутонов (`setPitch`, `playbackRate = 2^(pitch/12)`, у синтез-голосов — shift частоты).
- `/src/audio/sampler.js` — пэд-семплер хоста: `SAMPLE_BANK` (хардкод id/лейбл/`mode: oneshot|gate`), раскладка `SAMPLER_PAD_CELLS` (4×3 — сейчас заполнена полностью: 11 пэдов + ячейка `solo`; пустой объект — резервный слот), `PadSampler` — пул по 3 `GrainPlayer` на сэмпл (`stretch` — множитель ДЛИТЕЛЬНОСТИ: ×2 = вдвое длиннее/медленнее, в `playbackRate` уходит `1/stretch`; `detune` — питч без длины), per-pad чок: повторный триггер гасит ТОЛЬКО свои звучащие слоты (фейд на per-slot `Gain`, не `player.stop` — иначе отложенный stop съедал бы свежий start; перед `start` слоту дают `stop(when)`, чтобы вытеснить ожидающий stop прошлого голоса; `onstop` слота с гардом `player.state === 'started'` — при рестарте ещё играющего слота onended старого голоса прилетал уже после start нового и стирал его флаги: voice терялся из release/choke и играл до конца буфера (баг «gate играет после отпускания и стакается»); choke/releasePad/stopSlot поэтому смотрят не только `sounding`, но и реальный `player.state`), `setParams` крутит уже звучащие слоты, `releaseMatching(prefix)`/`stopAll()` для очисток, `releasePad(id)` — отпускание пальца с gate-пэда (не трогает слоты `loop:`-голосов). Пэды со `spec.bpm` (SCR 105 — скрэтч с Pixabay, `mode: 'gate'`) жёстко прибиты к темпу: `stretch = spec.bpm / sessionBpm` через `setBpm()` (в т.ч. на старте и в конструкторе), стретч у них не тюнится — `setParams` игнорирует `stretch`, в панели слайдер залочен («locked to … BPM»), а бейдж `×N` на пэде не рисуется (это фит под темп, не настройка юзера); хост зовёт `syncSamplerBpm()` при старте аудио и на каждой смене BPM, обновлённые параметры уходят гостям в `host:state`. На загрузке буфер сканируется на онсет (`onsetSeconds`, порог ~−38 dBFS + 5 мс backoff) — стартовая тишина/mp3-задержка режется оффсетом в `player.start` — и на пик (`peakAmplitude` → `pad.vol`, нормализация к ~0.62, clamp ×0.25–×4 — одинаковая громкость пэдов; `spec.gain` — доп. трим). Каждый пэд проходит свой high-pass `filter` (база 120 Гц, у BEAT `spec.guardHz`=45 — бум-бэпу нужен низ; при питче ниже 0 частота поднимается `guardHz` — сэмпл не давит бас даже в −12). ВНИМАНИЕ: `GrainPlayer.start(time, offset)` в Tone 15 трактует offset как секунды ВОСПРОИЗВЕДЕНИЯ — реальная позиция в буфере = `offset × playbackRate` (grain-clock умножает аргумент). `trigger` поэтому передаёт `offset * stretch`; `spec.sync`-пэды (BEAT) дополнительно фазятся по лупу сессии: `trigger({phase, cycle})` входит в буфер на `phase/stretch` и лупит окно `cycle/stretch` секунд источника — тап посреди такта продолжает бит с текущей доли, а не с начала файла. Буферы грузятся с таймаутом 5 с — не приехал файл → пэд молчит, бут не ломается.
- `/src/audio/effects.js` — `createInstrumentBus` (по 3 эффекта на инструмент), `createDrumBus` (Dist/Cut/Room; в lite — только highshelf `air` +1.5 дБ @ 3 кГц + Cutoff + запечённый makeup вместо дефолтных drive/room), `createMasterFx` (Stutter/биполярный Cutoff LP+HP/8-bit/Wah; в lite — только Stutter и Cutoff), плюс FX-метаданные для UI (чипы, лейблы, цвета) и профиль `LITE`: флаги `lowPolyphony`/`singleFat`/`reducedFx`/`lowSampleRate`/`wideLookAhead`/`lowDpi`/`shortTails`/`coarseTouch`, читаются один раз при построении графа — урезанные узлы не создаются вообще, а не мьютятся. В lite (`reducedFx`) инструменты идут в сухую: выживает только Cutoff баса, ни одного конвольвера/дилея/хоруса не строится; DrumMachine при этом полный — все 7 WAV-сэмплов, никаких синтез-замен. `instrumentFxSpecs`/`drumFxSpecs` при `lite` возвращают `[]` — чипы и слайдеры не рисуются ни у хоста, ни у гостя; в Master-шите остаётся только громкость.
- `/src/audio/export-loop.js` — экспорт лупа: MIDI (SMF, PPQ 480, барабаны на канале 10; хиты семплера в MIDI не попадают — у них нет питча) и WAV через `Tone.Offline` (офлайн-рендер той же цепочки, включая master FX, громкость мастера и лимитер; `PadSampler` с текущим `sampleParams` создаётся только при `spec.includeSamples` — в шите это инверсия галочки «Keep meme samples out of WAV», которая по умолчанию стоит), repeats 1–128.
- `/src/ui/touch-pad.js` — Pointer Events → нормализованные `x,y ∈ [0,1]` (y снизу вверх), троттл 30 Гц + мин-дельта 0.002, мультитач, направление движения. `TouchPadRenderer` — канвас-свечение и сетка, отрисовка строго по событиям (нет холостого rAF). Под касанием подсвечивает активную колонку ступени и зоны аккордов (`zoneBounds`/`activeZone` через `setZones`/`setChordMode`); подсветку зон дублирует CSS-классами статичная разметка `#…-y-zones`. `setMarks` рисует записанные в луп ноты точками (одна на занятую колонку ступени; цвет инструмента у выбранного, серые `dim` у остальных), `setLitStep` подсвечивает точку жёлтым ореолом, пока её нота звучит (тёмная обводка остаётся всегда; ореол зажигает любая звучащая нота колонки, не только выбранного инструмента). У рендерера lite-режим (`{ lite }` в конструкторе у хоста, `setLite()` у гостя — флаг приходит в `host:state`): точки нот запекаются в offscreen-слой `#marksLayer` (в кадре — один blit вместо stroke+fill на точку), палец — плоская точка вместо 128px градиентного спрайта, кап репейнтов ~30 fps. `padNoteMarks` всегда даёт одну точку на занятую колонку ступени — октавных слоёв нет, ореол зажигается от любого звучащего range колонки. Осторожно: хинт `desynchronized` у `getContext('2d')` на части мобильных GPU делает канвас непрозрачно-чёрным — не включать. Третий режим рендера `'fx'`: пять вертикальных зон — левая «—» без срезов, затем 1/4→1/32 (линии уплотняются вправо); пунктирная средняя линия = фильтр открыт, выше неё оттенок светлеет (срез НЧ), ниже темнеет (срез ВЧ); активная зона под пальцем подсвечена с лейблом `деление · Гц LP/HP`.
- `/src/ui/note-roll.js` — общий редактор нот (лента: время → вправо, высота → вверх), тап по пустой in-scale клетке ставит ноту, тап по ноте удаляет, драг двигает, правый край — длительность, режим select-and-move с марки, чужие ноты — пунктиром. Навигация без слайдера зума: драг одним пальцем по пустым клеткам/линейке панит ленту в обе оси (со сдвига ≥ `PAN_SLOP` жест «съедается» — нота не ставится и не удаляется), два пальца — пинч-зум вокруг средней точки (ширина шага через `onZoom(nextPx)`, скролл компенсируется, чтобы midpoint оставался на месте), на десктопе — драг мышью по пустому месту (в select-режиме драг мышью остаётся маркой), Ctrl/Cmd+колесо — зум к курсору, обычное колесо/Shift+колесо — нативный скролл с полосами прокрутки. `touch-action: none` на `.roll` — браузер жесты не съедает; `pointerup/cancel` слушаются на `window`, иначе палец, отпущенный за краем ленты, навсегда оставался в `pointers` и следующий тап превращался в пинч. Текущий stepPx лежит в `scrollEl.__stepPx`. Опция `lanes` включает лейн-режим семплера: ряды — строки `SAMPLE_BANK` с именами пэдов вместо MIDI-клавиш (`roll__key--lane`), вертикальная сетка лада гаснет, полоски паркуются на строке своего `note.sample`, вертикальный драг и resize-грип выключены — ритмическое редактирование only; тап по клетке кладёт хит (`onPlace` с `lane`), тап по лейблу ряда — прослушка (`onAudition` с `lane`). Рендер инкрементальный: при неизменной «рамке» патчатся только полоски (см. раздел Г).
- `/src/ui/sample-grid.js` — общая сетка семплера хоста и гостя (`createSampleGrid`): мультитач по `pointerId` (пэд и SOLO можно держать одновременно), подсветка удержания `is-lit`, вспышка `is-hit` при триггерах (луп, гость, прослушка). `editMode()` truthy = объединённый edit-слой (тюнинг + erase вместе): тап по пэду выбирает его для панели и аудирует (у gate — hold-to-play: отпускание отсекает голос через `onRelease`), рядом с сеткой открывается `.sampler-editor` — карусель ‹имя› + слайдеры Pitch (±12 st) / Stretch (×0.5–×2, у bpm-пэдов залочен) / Volume (0–200%) + Reset/Done. Слайдеры коммитят тихо (фаза `set` — никогда не триггерят звук), прослушка — только при выборе пэда/имени. В портрете панель в потоке под сеткой (ничего не перекрывает, страница скроллится — слайдеры не ветируют вертикальный жест), на десктопе/ландшафте — док в колонке инструментов, пэд держит размер. Угол пэда несёт элемент `.sampler-pad__x` (красный ✕), видимый только при `has-hits` — колбэк `hasHits` (хост: скан `audio.loops`, гость: `state.marks`) обновляется через `refreshErase()` на входе в edit-слой и при смене лупов; pointerdown ✕ зовёт `onErase` — хост выкидывает записанные хиты этого сэмпла из всех лупов (`recorder.clearSample`, undo-снапшот через `rememberEdit`); нажатие ✕ игнорится, пока в `held` есть активный tune-жест — драг, проходящий над ✕, или второй палец во время тюнинга хиты не сотрёт. Фазы onTune: `set` — тихий коммит со слайдеров (не аудирует), `end` — прослушка (клавиатурный клик по имени gate-пэда даёт ограниченный превью ~1.2 с). `releaseAll()` на смене режима/парке/выходе гостя. DOM-жесты живут в компоненте, смысл колбэков (`onHit`/`onSolo`/`onTune`/`onErase`) задаёт вью — у гостя они шлют контролы (`sampleClear` для стирания), у хоста — звук и запись.
- `/src/ui/drum-grid.js` — общая сетка секвенсора (хост и гость): тап пишет/стирает, драг — прокрутка/кисть, зеркала repeat, столбец плейхеда. Навигация как у нотной ленты: однопальцевый/мышиный драг панит `.seq-tape`, пинч зумит ширину клетки через `onZoom`, Ctrl/Cmd+колесо — зум к курсору, колесо — скролл; после пинча/пана стоит ~350 мс глушилка кликов, чтобы отпускание не записало клетку. Лейбл дорожки несёт два спана (полное `seq-row__name` + короткое `seq-row__short` из `TRACKS[].shortLabel`): на ≤640px CSS прячет полное и показывает короткое (bd/sr/hh/cp/oh/tm/cb), а колонка сужается 128→56px; смещение шагов задано CSS-переменной `--seq-label-w` на `.sequencer` — от неё считаются и `.seq-gridlines`, и `.seq-scroll`.
- `/src/ui/quiet-touch.js` — `<button>` → `div[role=button]` (иначе iOS вибрирует на каждое нажатие), слайдеры с собственным pointer id. `bindHoldTap(el, {ms, onTap, onHold, arm})` — общий хелпер «тап против удержания»: клик зовёт `onTap`, удержание `ms` (600 по умолчанию) — `onHold` один раз и проглатывает клик отпускания; `arm` — класс предпросмотра на pointerdown (функция может вернуть `''`, если удерживать нечего), уход/отмена пальца обрывают. Тач: preventDefault на touchstart только у жестовых поверхностей (`keepsVeto`: пад, клавиши/ноты ролла, сэмплер-пады, слайдеры) — с кнопок свайп уходит в скролл страницы; стационарный тап (≤12px) синтезирует `click()` на touchend и тут же preventDefault гасит trailing native click — иначе при закрытии шита Done браузер перехитил бы элемент ПОД шитом и переоткрывал его (баг «Done не работает» на master-шите); suppressClick остаётся запасной защитой.
- `/src/ui/scroll-edges.js` — метки «есть ещё контент» по краям скроллеров и страницы.
- `/src/ui/install-share.js` — кнопка установки PWA и QR с URL страницы на экране ролей.
- `/src/ui/icons.js` — SVG-иконки для кнопок; среди них глифы жестов для справки (`tap`, `hold`, `pinch`, `drag`, `zoom`, `help`).
- `/src/ui/help.js` — содержимое шита справки как данные: `HELP_SECTIONS` — секции из рядов `{ icon, keys, text }` (иконка-тема, короткий тег жеста, одна строка), `renderHelp(body)` рисует их в `#help-body` один раз — новые темы добавляются записью в массив, разметку не трогая.
- `/src/network/socket.js` — `JamSocket`: выбор backend (local/LAN vs Render), события, ack-запросы (`#request`: ждёт коннекта до `REQUEST_BUDGET_MS` = 75 с — «Server is full»-connect_error обнуляет ожидание, ручной `disconnect()`/`!socket.active` роняет сразу; ack-экспирация 8 с повторяет emit внутри того же бюджета — спящий Render просыпается за ~50 с, раньше 8-секундный таймаут с вытесненным emit'ом гарантированно бросал `createSession` и вылетал на экран ролей), volatile-move, гейт «Server is full», патч-рассылка `host:state` (`broadcastState` — только патч, `broadcastSnapshot` — всё накопленное состояние для поздних гостей). `sendControl` — надёжные дискретные контролы (и вытесняет из очереди ещё не отправленное throttled-значение того же слота — надёжный финал жеста не может быть перекрыт запоздавшим volatile); `sendControlThrottled` — непрерывные (слайдеры, FX-пад): коалесц по слоту цели контрола (`controlSlotKey` — поле + instrument/id/набор ключей masterFx), окно `CONTROL_THROTTLE_MS` = 50 мс, volatile-emit, trailing гарантирует доставку последнего значения.
- `/src/network/load-script.js` — единый `loadScript(url, timeoutMs)`: инжектит один `<script async>` на URL, кэширует промис (повторный вызов — no-op), при ошибке или истёкшем таймауте выкидывает из кэша для ретрая (таймауты: Tone 30 с, QR 15 с, Socket.io-фолбэк 30 с). Используется для Tone.js (в `enterHost`) и QRCode (в `host.js`).
- `/scripts/*.mjs` — стенды: `perf-probe.mjs` (CPU вкладок через CDP), `cpu-sampler.mjs`, `jam-scenario.mjs`, `verify-*.mjs` (в т.ч. `verify-dup-grow.mjs` — чистый node-прогон рекордера без браузера: удержанный рост штампует бары свежими `dup:`-voiceId, стэш сбрасывается, открытые тейки не копируются; `verify-lite.mjs` — lite-режим: галочка на экране ролей, `?lite=`, отсутствие FX-слайдеров в More-шитах и кнопок MORE у хоста и гостя, пилюля lite, плюс глубокие проверки `engine.sampleRate ≤ 24000`, `lookAhead ≥ 0.04`, `drums.sampleState.usingSamples === true` и числа слайдеров в Master-шите (3 у full, 1 — только громкость — у lite-хоста и гостя); `verify-undo.mjs` — регрессия истории undo/redo/clr all и undo внутри открытого тейка; у `window.__jam` есть `history` — длины стеков для таких проб; `verify-context-swap.mjs` — на одной вкладке lite→full→lite: частоты 24 кГц→device→24 кГц и отсутствие роста живых `AudioContext`), `stuck-note-probe.mjs` (голос «завис» только если атака пережила целый цикл лупа без release — легитная луп-нота mid-span так не считается; очистка через реальные pointerdown/up на `btn-loop-clear`, `.click()` там no-op; `--debug 1` логирует вызовы `synth.attack/release/choke` и дампит `exportEvents()` на фейле), `transport-sync-probe.mjs`, `screenshot-ui.mjs`, `make-icons.mjs`, `env-check.mjs`, `harmony-check.mjs`, `balance/` (`sample-stats.mjs` — peak/RMS/онсет WAV-сэмплов; `snare-candidates.mjs` — сравнение вариантов снейра по яркости; `mix-probe.mjs` — офлайн-рендер каждого голоса соло и полного микса в headless Chrome; `reverb-send-check.mjs` — held/tail RMS сухой-vs-мокрый по send-ревербам; `reverb-perf-check.mjs` — время офлайн-рендера полной цепочки с дефолтными FX как прокси CPU аудио-треда; третий аргумент `lite` строит граф с LITE-профилем — замер: full ~2.07 с, lite ~1.17 с медианы за 4 с аудио; после второго захода lite — ~1.2 с vs ~3.1 с, а выигрыш от 24 кГц тут не виден: `Tone.Offline` рендерит на частоте дефолтного контекста). У `perf-probe.mjs` есть `--hostquery` (по умолчанию `?role=host`; `?role=host&lite=1` меряет lite) и платформенный дефолт пути Chrome. Пробник сам разводит джем-нагрузку фазами по ~10 с: `idle` → `rec-drag` (у хоста открыт Notes-шит, у гостя Rec и слайды по паду) → `fxpad` (пад гостя в FX-режиме).

## 3. Фактическая реализация модулей

### А. XY Touch Synth (synth.js, touch-pad.js)
- Пять инструментов: **Pad** (пул голосов на палец, fatsine), **Bass** (один моно-осциллятор, всегда одна нота, регистр на две октавы ниже; перекрытая нота возвращается после отпускания крышки), **Organ** (пул, sine4), **Kalimba** (пул, FMSynth), **Synth** (пул, triangle). Все четыре — `createPooledVoice` (ранее organ/kalimba жили на `Tone.PolySynth`, который при `maxPolyphony` молча ронял ноты и возвращал голос в пул только после release-хвоста — отсюда пропадающие аккорды на слайде): слот освобождается в момент ретриггера, а не по концу тейла; при исчерпании пула новая нота ворует голос у самого старого удерживаемого пальца вместо тишины. Алиас `piano` → `synth`. Пулы в полном режиме: pad 16, organ 16, kalimba 8, synth 12; в lite (флаг `lowPolyphony`): pad 8, organ 8, kalimba 5, synth 6; `singleFat` роняет `count` у fatsine пада и fatsawtooth баса до 1 (один осциллятор на ноту); `shortTails` режет release пада до 1.4 с. Ретриггер слота в том же аудио-тике получает +0.0001 с к времени старта — `Source.start` требует строго растущих времён и иначе кидает assert, обрывая остаток аккорда.
- Режимы: `single` (одна нота по оси X) и `chords` (аккорд на ступени лада). У баса режим всегда single.
- Гармония: тональность (root, 12 нот), лады Major/Minor/Pentatonic, октава на инструмент (1–6). Расчёт частот — равномерная темперация `f = 440·2^((m−69)/12)`.
- В `chords` ось Y выбирает диатоническое расширение снизу вверх: triad → sus2 → sus4 → seventh → ninth; все тона остаются внутри лада. Лейбл аккорда (`Am7`, `Cmaj9`…) считает тот же `resolveGesture`, что и звук, — гость видит точное имя.
- Velocity зависит от Y и инструмента; аккорды пада приглушены относительно одиночных нот.
- Громкость голосов сначала выровнена по держащемуся RMS на уровне 0.8, потом докручена на слух (`volume`: pad −4, bass −1, organ −12, kalimba +2.5, synth −6.5 dB): орган посажен на −3 дБ, калимба поднята на +2.5 дБ — её пик одиночной ноты стал ровным с остальными голосами. У пада подъём +2 дБ отдан только одиночным нотам: аккордный duck в `#velocity` углублен 0.72 → 0.57, поэтому аккорды звучат ровно как раньше, а ноты стали громче. Шейпинг по режимам вынесен в таблицу `MODE_VELOCITY` (умножает базовый velocity): pad {chords 0.57, single 1.18}, kalimba {single 1.3} — одиночный щипок читается без аккорда, organ {chords 0.7} — стек голосов не давит микс.
- Новый живой аккорд «рубит» (choke) аккорды того же инструмента других пальцев — без длинного release-хвоста.

### Б. Драм-машина (drums.js, drum-grid.js)
- Дорожки: Kick, Snare, Hi-Hat, Clap (основной банк) + Open Hat, Tom, Cowbell, Rimshot (extra).
- Сэмплы — набор Roland TR-808 (Michael Fischer, 1994, «ABSOLUTELY FREE») с `cdn.jsdelivr.net/gh/fluid-music/open-drums/tr-808/TR808WAV` (scoped npm-URL с `@` jsDelivr отвечает 400). Таймаут загрузки 4 с на голос: не грузится → остаётся синтез (Membrane/Noise/Metal), пилюля на хосте показывает источник. Clap подрезается до пика (`clapTrimStart`), чтобы бить в сетку; у остальных сэмплов атака уже на старте (<1 мс), подрезка не нужна. Пулы по 4 `Player` на голос.
- Баланс голосов проверен замером peak/RMS через `Tone.Offline` (`scripts/balance/`): `SAMPLE_GAIN` = kick 1 / snare 0.78 / clap 0.45 / tom 0.78 / hat 0.68 / openhat 0.3 / cowbell 0.62 — kick опорный, спред пиков ≈5 дБ; open hat дополнительно приглушён — резал микс. Снейр — `SD/SD2575.WAV` (мощное мид-лоу тело + snap-слой): `playbackRate` 0.87 опускает питч в регистр старого снейра, а общая для обоих путей цепочка lowshelf 550 Гц / −3 дБ + highshelf 3000 Гц / −3 дБ прибирает середину/низ и смягчает верх, не теряя яркости. Клэп — `CP.WAV` с `playbackRate` 1.15 и кэпом длительности 0.24 с (`SAMPLE_DURATION`) — ярче и с тугим хвостом вместо длинного реверба; плюс общий air-shelf 2200 Гц / +3.5 дБ на обоих путях. `volume` синтез-fallback подобран под уровень своего сэмпла (kick −4, snare −5, hat −17, clap −3, openhat −18, tom −6, cowbell −20, rimshot −16 dB; rimshot — короткий MetalSynth-тик, сэмпл `RS/RS.WAV`, gain 0.45). Характер синтеза подогнан под 808: open hat — тот же MetalSynth, что и закрытый, но decay 0.42 с / release 0.12 / octaves 0.6 (длинный звон вместо тика), том — MembraneSynth на B2 (~124 Гц, средний том, а не саб на A1) с drop две октавы за 45 мс. В lite драм-шина без Distortion и room-конвольвера: яркость дефолтного drive держит highshelf `air` 3000 Гц / +1.5 дБ, громкость — запечённый makeup (дефолтные wet'ы drive 0.4/room 0.17 × 0.93 ≈ 1.26); замер против полной шины — `scripts/balance/drum-lite-check.mjs` (RMS −0.2 дБ, air −0.5 дБ).
- Сетка: 16/32/64 шага (1/2/4 бара, по умолчанию 32 — два такта), `Tone.Sequence` на 16-е. Клетка циклится пусто → удар → триоль внутри этой доли → пусто.
- Пресеты: Four, Break, Offbeat, Drill (32 шага — хэты tresillo 3+3+2 с триольными роллами на концах баров, снейр на 3-й доле + подхват на 30, кик вразнобой, rimshot-ответы), DnB (16 шагов — кик только на 1, снейр на 2 и на «и» после 3, ghost-ноты в ряду клэпа 7/9/13/15, хэты восьмыми), Jersey Club (32 шага, на чипе короткое «Jersey», полное имя в `title`), Trap (32 шага, роллы закрытого хэта — клетки `{ s, d: 3 }` в паттерне), Empty — ряд крупных чипов прямо на главном экране хоста (`#host-drum-presets`) и в футере гостя (`#controller-drum-presets-main`), дублируются в драм-шитах; смена бита в один тап через `pickDrumPreset` / `pickGuestDrumPreset`. Текущий подсвечен `is-picked`; ручная правка сетки снимает подсветку (`state.drumPreset` → `''`, `markDrumPreset`/`paintGuestDrumPreset` красят оба ряда). Repeat Off/1/2 бара зеркалит первые бары на остальные. Вход в редактирование — кнопка «Edit drums» с иконкой-карандашом (`#btn-drums` рядом с пресетами хоста, `#controller-drums` в футере гостя, у гостя имя пресета — второй строкой через `setIconLabel`).
- Редактирование: тап по клетке, драг-кисть по клеткам, режим записи Single/Triplet; зума-слайдера нет — пинч двумя пальцами и Ctrl/Cmd+колесо, драг панит ленту. Сложное редактирование (repeat-зеркала, длина лупа, триплеты, pitch ±12) спрятано за галочку «Advanced» в драм-шите и у хоста, и у гостя; без неё остаются пресеты и тап-набор. Pitch съезжает контролом `drumPitch` и живёт в `state.drums.pitch`.

### В. Эффекты (effects.js)
- У каждого инструмента своя шина с двумя эффектами (уровень Off/Low/High чипами + «More» — слайдеры деталей): Pad — Reverb/Chorus; Bass — Distortion/Cutoff(лопас); Organ — Chorus/Room; Kalimba — Delay/Reverb; Synth — Room/Chorus. Третий слот был самым расходным узлом каждой цепи — пад и синт лишились дилэя, бас — слэпа, орган — вибрато, калимба — реверса вместе со всей ScriptProcessor-машинерией. У драм-машины шина Cutoff/Room: Distortion убран и из full — его яркость/уровень заменяют фиксированный highshelf `air` +1.5 дБ @ 3 кГц и makeup с запечённым drive-wet 0.4 (замер `scripts/balance/drum-lite-check.mjs`). На выходе шин стоит highshelf 2200 Гц: −8 дБ у organ/kalimba/synth (держит верх ниже полосы крэка снейра ~1.5–3 кГц) и −4.5 дБ у пада — чище и прозрачнее; у баса шелфа нет. У пада ещё сужен detune fat-стека (spread 12 вместо 18) и занижены дефолты Rev 0.35/Chor 0.3.
- Ревербы инструментов — два ОБЩИХ конволвера на выходе `createInstrumentBus` (раньше было по конволверу на инструмент, 5 живых свёрток с драмами): **room** (decay 1.8 с — компромисс между старыми organ 1.6 / kalimba 1.8 / synth 2.2, preDelay 0.01) для organ/kalimba/synth и **hall** (decay 5.5 с, preDelay 0.02 — как был у пада) только для pad. Оба на `wet: 1` и выведены прямо в `mix`; у каждого инструмента свой send-`Gain(0)`, тап — с выхода `voiceGains` (после level/makeup/darken/audible-гейта: мьют обесточивает send, хвост дозвучивает естественно). Ползунок reverb/room крутит send-гейн через `sendLevel(wet, kind)` = `sin(wet·π/2) × makeupFromWets({kind})` — `wet` у Tone-эффектов это equal-power кроссфейд на StereoPanner (dry=cos, wet=sin), поэтому send повторяет синус-закон, а фактор makeup'а сохраняет хвосту уровень старой series-схемы. Драм-шина в полном режиме держит свой собственный room 0.9 с серийно (IR короткий и дешёвый) — вариант сенда в общий конволвер звучал заметно иначе; в lite конвольвера нет совсем. Итого живых конволверов 3 вместо 5 (в lite — 0). **В lite** конвольверы инструментов не строятся вообще — инструменты играют в сухую.
- **Lite-режим хоста** (`LITE` + флаг `lite` от `createHostView`): `reducedFx` не строит ни одного инструментального эффекта, кроме Cutoff баса — ни конвольверов, ни дилеев, ни хорусов/вибрато, ни send-гейнов; тот же флаг облегчает драм-шину (в lite дополнительно нет room-конвольвера — Distortion не строится в обоих режимах, highshelf `air` и makeup с запечённым drive-wet общие; `apply.room` в lite всё равно пишет `wetNow.room`, чтобы makeup учитывал wet реверба, которого нет) и мастер-шину (без 8-bit/Wah: crusher и wah-цепь не создаются, `setCrush`/`setWah` — no-op, в шитах только громкость). В `apply` соответствующие ключи гасятся ранним выходом (`if (!node) return`), так что контролы от устаревших гостей принимаются в `state.effects`, но в звук не идут; `lowPolyphony`/`singleFat` живут в `TouchSynth`, там же `shortTails` (release пада 1.4 с вместо 2.2). Второй заход урезаний: `lowSampleRate` — `AudioEngine` поднимает `AudioContext` на 24 кГц и отдаёт его Tone через `Tone.setContext` ДО `tone.start()`/`getContext()` (после создания контекста по умолчанию замена сиротит уже построенные узлы; старые браузеры могут отказать в опции `sampleRate` — тогда lite остаётся на частоте устройства). `setContext` перманентен для страницы: `#pickContext` отслеживает флагом `onLiteContext`, на чьём контексте сейчас Tone, и при входе в full после lite подсовывает назад device-rate контекст — причём свапает ОБЁРТКИ, а не сырой контекст: `liteToneContext`/`nativeToneContext` кэшируются и переиспользуются, чтобы каждый свап не плодил новые Transport/Destination/тикер на том же raw-контексте. Покидаемый контекст паркуется `suspend()` (`parkContext`) — задушивает любой уцелевший узел и освобождает аудио-поток (именно блуждающий звук со старого контекста давал «плохой и странный» full после lite; `engine.dispose()` тоже паркует свой контекст); итого на странице максимум два контекста сколько ни переключайся; регрессия — `scripts/verify-context-swap.mjs`; `wideLookAhead` — `context.lookAhead` 0.05 с вместо 0.02; барабаны в lite играют теми же 7 WAV-сэмплами, что и full (меняется только шина — см. выше); `lowDpi` — `TouchPadRenderer` хоста с `maxRatio: 1.5`; `coarseTouch` — `throttleMs: 48` у хост-пада (~21 Гц вместо ~30); `cheapViz` — облегчённый рендер пада (см. touch-pad.js). Луп и редактор Notes в lite не урезаны — это main-thread цена, не аудио-поток. На шапке хоста lite виден пилюлей `lite` (`#host-lite-pill`), в лог пишется строка при старте аудио (с частотой контекста). Для отладки у engine есть геттер `sampleRate`.
- Reverse у калимбы удалён целиком — и эффект, и `createTailReverse` с `ScriptProcessor` (он жёг audio-callback на каждый буфер даже при wet 0). Возвращать только по явной просьбе.
- Компенсация громкости: wet-ветки СЕРИЙНЫХ эффектов уменьшают dry по таблице `WET_RETAIN`, а makeup-gain возвращает уровень. Реверб/room в makeup-модель не входят (send не приглушает dry, хвост добавляется сверху полного dry) — старая схема чуть перекомпенсировала dry (реальный кроссфейд equal-power, а модель линейная), поэтому чистый dry сейчас до ~1 дБ тише, хвост — того же уровня; замером `scripts/balance/reverb-send-check.mjs` разница по held/tail в пределах ~1.5 дБ. Cutoff на 0 — настоящий байпас.
- Мастер-эффекты (после микса, до лимитера): **Stutter** (удерживаемый срез 1/4–1/32 через FeedbackDelay на полном уровне; узел один на весь `createMasterFx`, maxDelay 2с — захват лишь переписывает `delayTime`/`feedback` через `setValueAtTime`, аудио-узлы на горячем жесте не создаются), **Cutoff** — биполярная пара общего тракта: lowpass 14000→180 Гц ниже середины Y и highpass 24→4000 Гц выше неё, взаимоисключающиеся, оба на 0 — настоящий байпас, короткий рамп против зипперинга; **8-bit** (WaveShaper-квантизатор, без лифта), **Wah** (бандпас 160→2400 Гц с лифтом ×4.8). Stutter и Cutoff живут на главном экране: чипы Notes/FX переключают пад — в FX-режиме X делит пад на `FX_PAD_DIVISIONS` (первая зона — только фильтр без статтера, остальные держат статтер на своём делении), Y — биполярный фильтр с мёртвой зоной по центру, отпускание гасит статтер и открывает фильтр. Мастер-шит: 8-bit, Wah и громкость мастера (`engine.setMasterVolume`, гость шлёт `masterFx.volume`); Wah живёт только в шите — при рассылке `host:state` инпут, за который сейчас держатся, не перезатирается.
- У каждого голоса, включая барабаны, флаги Mute/Solo.

### Г. Лупы и редактор Notes (synth.js PerformanceRecorder, note-roll.js)
- Луп пишет только ноты (on/up), квантованные к сетке 16-х `Tone.Transport`: один `scheduleRepeat('16n')`-тик на рекордер (якорь на тике 0 — Tone сам ресинкает repeat на start/seek) проигрывает события текущего шага из индекса `#byStep` (step → events[]). Правки лупа переписывают только Map (`#put`/`#unindexEvent`/`#moveEventStep`, полная пересборка в `setLoopSteps`), таймлайн транспорта не трогают — плотный луп держит одну live-запись (`scheduledCount` = 0/1) вместо 2×событий; тик снимается, когда `#events` пуст. `on` без парного `up` (тейк ещё держат или off потерян) в `#perform` не звучит вовсе — иначе нота висла бы весь цикл; при закрытии тейка звучащие `loop:`-голоса глушатся сразу. У `up`-события может быть поле `frac` ∈ [0,1) — доля шага, на которую `#perform` сдвигает релиз: так записываются gate-пэды семплера — `captureHit` квантизирует только начало, а `captureRelease` (отпускание пальца/`stop()` рекордера) кладёт `up` на шаг реального отпускания с дробным `frac` — хит звучит ровно столько, сколько держали, до квантизации. Отпускание также гасит уже звучащий `loop:`-голос этого тейка (`release('loop:<player>:<voice>')`, то же правило, что у `#silenceTake` для нот) — иначе нота, успевшая войти по записанному `on`, доигрывала бы до `up` следующего круга и gate-пэд «залипал» после отпускания пальца. Инвариант высоты: записанные ноты хранят только `degree` (scale-relative — следуют за октавой/тональностью/ладом, аккорд регенерируется на воспроизведении); точный `midi` в событии допустим только для высоты вне лада — `resolveGesture` при наличии `midi` идёт «точным» путём: игнорирует октаву/лад и схлопывает аккорд в одну ноту. Редакторские правки (драг `moveSharedGroup`, тап `onPlace` у обеих ролей) поэтому пишут `degree` и стирают `midi`, когда `pitchChoice(...).distance === 0`. События дублируются в индекс `#byVoice` (`voiceId → { ons, up, seq }`): все lookup «события этого голоса» идут через него, а не `filter`/`find` по `#events` — важно на хот-пассе `capture()` (30 Гц move на палец). `notes()` кэширует собранные строки в `#notesCache` (инвалидируется любой правкой `#events`), тай-брейк сортировки — числовой `seq` (порядок создания голоса) вместо `localeCompare`.
- Длина лупа: 2 → 4 → 1 бара кнопкой «N bars»; те же длины — чипы Loop в драм-шитах (Advanced). Тап только меняет размер; удержание (~600 мс, янтарная заливка `is-arming--dup`) на РОСТ копирует звучащие бары в добавленные (`setLoopSteps(n, {duplicate: true})` → `#stampLoopCopies`: каждый закрытый голос штампуется по блоку старой длины — 2→4 один раз, 1→4 трижды — со свежими `dup:`-voiceId и своей группой у аккордов; открытый тейк без `up` не копируется). Удержанный рост сбрасывает стэш `#dropped` — его голоса сидели бы на тех же шагах, что и копии; обычный регроу стэш по-прежнему возвращает. Копирование — одна запись истории от имени нажавшего (`editor` в `setSharedLength`); у гостя тот же жест шлёт `drumLength` + `duplicate: true` контролом. Аккорд сохраняется группой степеней лада; слайд пальцем режет полосу на сегменты по питчам.
- Лупы общие: хост рассылает `loopNotes` всех игроков в `host:state`, редактор Notes у всех показывает одну партию. Пayload несёт счётчик `v` (инкремент в `shareLoop`), по нему гость пропускает пересборку нот на идентичных эхо. `shareLoop()` вызывается через дебаунс `queueLoopPush` (~80 мс, по образцу `queueDrumPush`) — вспышка записанных при слайде нот схлопывается в одну рассылку; `flushLoopPush()` на stop/clear/clear-inst/undo/redo отсылает состояние немедленно, чтобы гости не видели отставания. Сам лист тоже не пересобирается на каждую ноту: `renderNoteRoll` хранит «рамку» (rows/шаги/stepPx/инструмент/owner/маска лада) в `scrollEl.__frame` — совпала, значит `patchRollNotes` диффит только полоски по ключу `voiceId@midi` и подписи `__sig` (неизменная полоска держит элемент, биндинги и выделение; плейхед/марки/скролл не трогаются), разошлась — полный ребилд. Пока идёт тейк, `refreshLoops(true)` на хосте красит открытый шит по таймеру ~180 мс (`queueHostRoll`; стоп/undo/ручные правки зовут eager-вариант, а `paintHostRoll` гасит висящий таймер), гость при любом `loopNotes.players[].recording` откладывает `paintGuestNotes` на такой же таймер — новая нота появляется ≤ ~0,25 с. Чужие ноты — пунктиром, но редактируются так же: правки гостя идут контролами `eraseNote`/`moveNote`/`moveGroup`/`addNote` на хост, хост находит владельца по `voiceId` и пишет в его рекордер. Записанные ноты видны и на тач-паде: `syncPadMarks` (хост и гость) кладёт в `renderer.setMarks` метки `padNoteMarks` — точки колонок, где есть ноты, по центру колонки (высота касания не показывается — в chords-режиме разброс по Y вводил в заблуждение). Октава позицию не меняет, но при совпадении нот разных октав в одной колонке точки стопкой лежат друг на друге: слой на каждую октаву, нижняя (большая) под верхней (маленькая, `MARK_BASE_RADIUS` = обычный размер всех одиночных точек — без наложения размер не зависит от октавы). Слой выбранного инструмента — его цвет, чужие — серые; несколько октав одного инструмента — все цветные. По `host:pulse`/`onStep` звучащий слой получает жёлтый ореол (`ranges` — `{ s, e, o }` на ноту, ореол не затемняется у чужих инструментов); размер и тёмная обводка при проигрывании не меняются.
- История: Undo/Undo all/Redo, очистка и Rec/stop у каждого игрока. Стрелки ⟲/⟳ в плей-баре и в шите — откат/накат только СВОИХ правок (`ownPast`/`ownFuture` по editorId — redo тоже личный, накатывает только свои отмены; «Undo all» откатывает последнюю правку на листе вообще, а редо за ней остаётся у автора правки). Записанный с пада тейк (жест палец-вниз→палец-вверх, включая слайды и смену вида аккорда на лету) — отдельная запись истории: рекордер при закрытии тейка зовёт `onTake`, отдавая снапшот лупа до первого note-on тейка плюс события тейков, закрывшихся, пока он был открыт (`#takePre`/`#closedLog`) — undo снимает ровно один жест, не всю сессию записи. Каждая правка лежит и в личном стеке (до 40), и в общем `globalPast` (до 120): любой undo снимает её из обоих (`dropEntry`), redo возвращает в оба — поэтому undo не «застревает» после первого применения. Очистка: тап по `clr` чистит только свой луп, удержание ≥600 мс — все лупы (`is-arming` заполняет кнопку); `clear inst` в шите убирает инструмент только из своего лупа; очистка пустого лупа записи в истории не оставляет. Удержание кнопки ⟲/⟳/Undo all подсвечивает затрагиваемые ноты (`bindHistoryPreview` → `previewTargets`: дифф снапшота по ключам `voice:step:type` → жёлтое кольцо на точках пада `setUndoPreview` и рамка `is-undo-preview` на полосках ленты `setRollUndoPreview`). Undo/redo, попадающий в середину открытого тейка, НЕ останавливает запись — тейк продолжает писать, а зажатый палец после восстановления просто начинает новую ноту (его 'up' закрывает её, сиротские note-off отбрасываются); Rec-чип гостя синхронизируется по `loopNotes.players[].recording`.
- Транспорт: Play/Stop, BPM-пресеты 80/96/120/140 (клэмп 40–200). Хост шлёт volatile `host:pulse` с номером шага — у гостей ползет плейхед, номер бара и биты-точки.

### Д. Экспорт (export-loop.js)
- `MIDI` — SMF-файл лупа ×N повторов: ноты всех инструментов по каналам, барабаны на канале 10 (GM-ноты).
- Аудио — `renderLoopAudio` (`tone.Offline`, 44.1 кГц, стерео) той же цепочки: инструменты и барабаны → master → compressor → masterFx → limiter, дальше кодировка в `wavBytes` или `mp3Bytes` (lamejs `@breezystack/lamejs` с jsDelivr, лениво через `loadScript(LAME_SRC)`; глобал `lamejs.Mp3Encoder`). Формат выбирается каруселью ‹ WAV/MP3 › в шите — средняя кнопка одновременно имя формата и действие экспорта. Учитываются mute/solo, уровни и master FX.
- Сохранение — `exportFile` вместо голого `<a download>`: на мобильных (UA-матч + iPadOS-MacIntel) файл уходит в `navigator.share({files})` — системный шит «Save to Files»; если жест протух за рендер, возвращается `'retry'` и кнопка встаёт в «Tap to save» (повторный тап — свежий жест, байты те же, в `pendingExport`); мобильный без `canShare` (http-LAN) → `window.open` превью; десктоп → anchor-скачивание. Тот же путь у MIDI — на телефоне уходит через шаринг.
- Repeats: целое 1–128.

### Е. Сеть и сессии (server.js, socket.js)
- События: `host:create` → 4-символьный код (алфавит без похожих букв; повторный `host:create` с того же сокета сначала закрывает его прежнюю комнату — повторный emit из ретрая `#request` не должен оставлять сиротскую сессию с мёртвым хостом), `controller:join` (код + имя), `controller:touch` (move летит volatile), `controller:control` (все настройки гостя: инструмент, эффекты, октава, луп, барабаны — включая `drumLength` (с флагом `duplicate` при удержанном росте) /`drumPitch`, BPM, транспорт, мастер-FX, правки нот, `history` undo/redo, превью высоты, контролы семплера `sampleHit`/`sampleSolo`/`sampleTune`/`sampleTuneDone`/`samplePreview`; непрерывные — `masterFx`/`effect`/`level`/`octave`/`drumPitch` — летят volatile и коалесцируются через `sendControlThrottled`, остальные — надёжно через `sendControl`), `host:state` (хост мержит каждый патч в накопленное `#shared`, но шлёт наружу только сам патч — `lite`-флаг профиля, тональность, готовность, лупы, барабаны, masterFx; зеркала непрерывных контролов — гостевые masterFx/level/effect/octave и FX-пад хоста — через дебаунс ~90 мс `queueHarmony`, а полный снапшот `#shared` уходит `broadcastSnapshot()` на `peer:join`, чтобы поздний гость получил всё сразу), `host:pulse`, `peer:join`/`peer:leave`, `session:closed`.
- QR на хосте открывает `http://<lan-ip>:43117/?role=controller&code=XXXX` — код руками не вводится; для localhost хост подставляет LAN-IP из `/api/lan`. В шапке живёт компактный QR-стамп (вся `.qr-card` — `div[role=button]`); один тап по ней открывает шит **Invite** (`#host-share-sheet`, z-index выше сплэша «Sound is off») с крупным QR на белой карточке с quiet zone (`min(72vw, 60dvh, 320px)`, рендерится на 512px), кодом сессии и выделяемой текстовой ссылкой. На телефоне в landscape карточка перестраивается в две колонки: QR слева, код/ссылка/Done справа. У контроллера share/QR нет — он сам гость.
- Отключение хоста закрывает сессию для всех; уход гостя глушит его голоса (`releaseMatching` по префиксу peerId).

### Ж. Мобильный UI и правила
- Тач-пад: `touch-action: none`, запрет `contextmenu`/`selectstart`/двойного зума, `gesturestart` preventDefault. Пад хоста и гостя занимает максимум площади.
- Все переключатели — крупные chip-кнопки; слайдеры только в детальных шитах. Зум в редакторах (Notes и Drums) — только жестами: пинч, Ctrl/Cmd+колесо, драг-пан; видимых кнопок и ползунков зума нет. Никаких мелких крутилок.
- На живых экранах `<button>` заменяются на `div[role=button]` — иначе iOS вибрирует при каждом тапе (`quiet-touch.js`).
- Кнопки и чипы — иконка + короткий лейбл через `paintIconButton`/`setIconLabel`/`chipIcon` (`src/ui/icons.js`): плей-бар Notes/Chords + Rec/undo/redo/clr, переключатель пада Notes/FX (нота и ножницы — ножницы = статтер), экшены шитов (Undo/Redo/Done/clear inst). Полные имена эффектов (`FX_FULL_LABELS`) показываются только в шите деталей — там есть место. Длинные строки давятся `text-overflow: ellipsis` (пресеты, заголовки шитов, `#controller-key`), на ≤480px чипы плей-бара ужимают шрифт.
- Правила производительности, которые стережёт стенд: перерисовка только по событиям, тачи в сеть ≤30 Гц и только при реальном сдвиге, непрерывные контролы ≤~20 Гц через `sendControlThrottled` (volatile + trailing), гость не перестраивает DOM на эхо-патчах `host:state` (diff `effects`/`octaves`/`drums`, версия `v` у `loopNotes`), аудио-узлы создаются один раз при старте — на касание идут только триггеры и установка параметров.
- Весь код инструмента написан с нуля на стандартах W3C под MIT. Исключение — сэмплы TR-808: бесплатный набор «без ограничений», но это не MIT (см. README § «Барабаны»). Файлы в `samples/` — пользовательские мем-ассеты плюс скрэтч с Pixabay (происхождение каждого — README § «Семплер: откуда сэмплы»), отдаются whitelist-маршрутом `/samples`.

### З. Семплер (sampler.js, sample-grid.js)
- Третий режим пада **SMP** между Notes и FX (иконка-сетка `chipIcon`, чип `pad-sample`): на месте тач-пада появляется оверлей `#host-sampler`/`#controller-sampler` с сеткой 4×3 — восемь one-shot пэдов (**BRUH**, **FAH**, **BOOM**, **WOW**, **MEOW**, **BARK**, **BONK**, **PEANUT**), три gate (**SCR 105** — прибит к BPM, **OMG** и **BEAT** — бум-бэп-луп 90 BPM в 4 такта, темполочен и фазой привязан к позиции лупа: тап посреди бара продолжает бит с текущей доли, крутит столько тактов, сколько в сессионном лупе — все звучат, пока палец на пэде) и пэд **SOLO**; над сеткой красная пометка о некоммерческом использовании (`.sampler-note`). Режим доступен и хосту, и гостям; работает и на lite-хосте (пара лёгких GrainPlayer-пулов не грузит). Контейнер оверлея — `.pad`, на нём живёт `position: relative` + `overflow: hidden`, сетка фиксируется `inset: 10px 0` (10px прикрывают скругление углов пада).
- Хиты пишутся в луп рекордером вместе с нотами: `captureHit(sample)` кладёт событие с `instrument: 'sampler'` и полем `sample`; one-shot — одношаговый on+up, gate — `on` на квантизированном шаге + `up` с `frac` на реальном отпускании (`captureRelease`, открытые захваты живут в `#openHits` по sampleId). `notes()` отдаёт `sample` рядом с `midi`/`step`, `moveNote`/`addNote`/`clearInstrument('sampler')` работают с теми же правилами и историей. Нота-полоса семплера — `roll__note--sampler`, в редакторе они видны на лейне своего имени; SOLO в луп не пишется — это транзиентное состояние.
- Воспроизведение лупа: `recorderFor` передаёт в `perform` хэндлер `sampleHit`, который в реальном времени зовёт `sampler.trigger`, а в `Tone.Offline`-экспорте — тот же `PadSampler` на офлайн-контексте (`reuseContext: true`, `await ctx.loaded()`). Solo-состояние и настройки пэдов в луп не входят.
- SOLO — гейт-пэд: пока держат, `setAudible(false)` всем шинам инструментов и драм-машине, семплер продолжает звучать; на отпускании — `refreshAudible` вернёт прежнее состояние из mute/solo состояния. У хоста состояние соло-гостя (`who` = peerId, `sampleSolo[id] = on`) тоже красится на сетке `setSoloRemote` и уходит в `host:state.sampleSolo` — другие гости видят зажатый пэд. При отключении сольника (`clearPeer`) его соло гасится, сетка и bus'ы сбрасываются.
- FX-семантика: захват статтера/фильтра (Notes→FX-пад) при держащемся сэмпле/соло работает по-другому на разных ролях — у хоста `performHit`/`setSampleSolo` вызывают `fxKnock()`, который отпускает внешний FX-холд (активация сэмплера сбивает чужой FX-жест); обратно нет — если семплер уже держится, новый FX-холд применяется и к сэмплеру, т.к. `PadSampler` идёт через `engine.master` → compressor → masterFx.
- Кнопка редактирования (`#host-sample-edit`/`#controller-sample-edit`) — одна кнопка `✎ Edit` (карандаш покрывает и тюнинг, и стирание; на узких экранах подпись прячется — `sample-edit-btn`): включает/выключает объединённый edit-слой — пэды в фиолетовом кольце тюнятся драгом (дабл-тап/колесо — ресет и точные шаги), а красный ✕ в углу пэда стирает его хиты из всех лупов (✕ глух к нажатиям посреди tune-жеста). Пока слой редактирования активен, Rec приглушён (`is-off`) — пэды не пишутся. Выход из режима семпла НЕ обрывает звучащий ваншот (`stopAll` на смене padMode не вызывается — только park/destroy/peer-leave). Выбор инструмента (`pickInstrument`/`pickGuestInstrument`) — интент играть: пад возвращается в Notes, режим принудительно single, даже если стояли аккорды или SMP/FX. У хоста `sampleTune` пишется в `sampler.setParams` (моментально на звучащих слотах) и в `state.sampleParams`, которые уходят гостям в `host:state` — бейджи синхронятся у всех; `sampleTuneDone` (`quiet: true` у колеса/дабл-тапа — без прослушки) флашит актуальные параметры (`queueHarmony`-дебаунс не нужен — значения летят при `shareState`-сборке). Добавление нового сэмпла — хардкод в `SAMPLE_BANK` + файл в `samples/` + ячейка в `SAMPLER_PAD_CELLS` (порядок на сетке по `r1cX`).
- Редактор Notes: шит открывается на выбранном инструменте (`state.rollView` выводится в `el.notes`-клике из `padMode` — при открытом SMP-паде сразу лейны), а `pickInstrument`/`pickGuestInstrument` сбрасывают `rollView` — ролл следует за выбором. Смена вида (`paintRollInstrument`) гасит режим «select and move» через `setSelectMode`/`setGuestSelectMode`. При `sampler`-виде ролл переключается на `lanes` — ряды-имена пэдов без питч-сетки, `paintHostRoll`/`paintGuestNotes` передают `lanes: SAMPLE_BANK`, tap ставит хит своей дорожки, тап по имени — `onAudition`/`samplePreview` (гость слышит пэд, не заходя в режим семплера). Хит двигается и вертикально: драг между лейнами шлёт `lane` в `moveGroup`/`moveSharedGroup` → `moveNote({ sample })` меняет сэмпл, а не питч. У gate-сэмплов (`sampleMode(id) === 'gate'`) полоска имеет resize-ручку и тянется как нота; one-shot — фиксированный шаг. Drag ноты может частично свисать за край лупа — отбраковка только при полном выходе за сетку, `moveNote` сам клампит старт и заворачивает `up` через границу. Select-and-move: марки выделения фильтруются по `dataset.instrument`, рамка тянется с пустого места и мышью, и тачем (в select-режиме свайп по пустому месту — это выделение, а не пан), resize-ручка при выделении >1 тянет всю группу на один дельта-шаг (`onResizeGroup` → `resizeShared`/`resizeGroup`-контрол — одна запись истории), кнопка `duplicate` копирует выделенные полоски сдвигом на занятую ширину с клампом по тактам — занимающие один такт уходят в следующий на те же позиции, фраза в два такта — на следующие два, если влезает, иначе вплотную за оригиналом, а при полном переполнении лупа копия заворачивается на начало (`duplicateShared`/`duplicateNotes`); свежие id возвращаются и выделяются вместо исходников (гостю они едут в `loopNotes.addedFor`, контроллер вызывает `selectRollNotes`). Любой драг (нота, группа, ресайз, рамка) у края видимой зоны запускает `edgeScroller` — rAF-автоскролл по краям, который продолжает движение жеста пересчитанными координатами (в `bindStrip` дельты идут от последней точки и компенсируют scrollLeft/scrollTop). Z-order полосок — порядок в DOM (`orderStrips`): на одном шаге длинная раньше, короткая поверх; при равной длине полоски текущего инструмента сверху. Полоски не перекрывают линейку/клавиши: `roll__ruler` z4, `roll__grid` `overflow:hidden` (wrap-хвост ноты обрезается у границы), ряды вне лада — тёмные с диагональной штриховкой (`--row-blocked` + `repeating-linear-gradient`).
- Длина лупа и запись: `setLoopSteps` при сокращении складывает отрезанные события в стэш `#dropped`, регроу возвращает их дословно, а `up`-события, завёрнутые через старый шов (шаг `up` < шага последнего `on` голоса), разворачивает на `previous + step` — аккорд, заканчивавшийся на краю двухтактового лупа, при росте до четырёх тактов остаётся однотактным, а не звучит через весь новый луп; но только голос целиком (все его события влезают — иначе половинчатая полоска не воскресает); `removeNote`/`clearInstrument`/`clearSample`/`clear` вычищают стэш, чтобы удалённое не вернулось. `restoreEvents` паркует события за границей текущей длины тоже в стэш (снапшот от длинного лупа не схлопывается на последний шаг) и применяет отмену точечно: звучащие голоса (`#soundingVoices`/`#voiceSig` по транспортному шагу) продолжают играть, если откат вернул их без изменений — undo больше не обрывает чужие ноты.
- Подсветка хитов на пэдах семплера (класс `has-hits`, гейтит ✕ в edit-слое): `refreshErase` вызывается из `refreshLoops` безусловно (раньше — только при активном `samplerEdit`) и из `setSharedLength` — после правок в редакторе нот и смены тактов метки актуальны сразу; у гостя тот же апдейт безусловный на каждый `loopNotes`.

## Запуск
```bash
npm install
npm run dev   # http://127.0.0.1:43117
```
Хост: `/?role=host` → «Start sound»; lite-хост: `?role=host&lite=1`. Гость: QR или `/?role=controller&code=XXXX`. Публичная версия — статика на GitHub Pages + Socket.io на Render.

## Цели на будущее (backlog)

Эти задачи реализуй ТОЛЬКО если их явно попросили. Но если задача, над которой идёт работа, пересекается с одним из пунктов — предложи решение заодно, прежде чем менять код.

- **Импорт сессий.** Возможность загрузить ранее сохранённую сессию обратно в инструмент.
- **добавление динамичных элементов интерфейса** элементы нарисую сам в крите. возможно только на больших экранах, чтобы не забивать интерфейс. например собачка которая бьёт в такт барабам и не бьёт когда барабаны не бьют. также собычка недолго смотрит в ту сторону где пользователь нажимает а потом её голова возврщается в её оригинальное опложение. если получится по умному уместить, то можно и на более маленьких экранах.
-для баса вместо его третьего эффекта slap ритмичный включатель и выключатель звука с разными пресетами
- возможно лучше сделать так что на лайт режим можно переключаться посреди сессии, если вдруг начинает лагать неожиданно
-сделать так чтобы эдит сэмплов открывался там где идёт выбор инструментов и выбор барабанов.
-убрать из редактирования барабанов выбор бпм, s, m, кнопку play и надпись drums и сделать выбор пресетов компактней и чтобы раскрыающееся advanced также соответсвовало этой компактности
-добавить мощный 808 бас
-сделать так чтобы в редакторе инсрументов у каждого барабана был s и m
- добавить второй пак сэмплов на которой можно перейти нажав на кнопку рядом с эдит в режиме сэмплера

## Убрано — не возвращать
- AudioWorklet-reverse в живом тракте — недоступен на `http://` в LAN; живого reverse тоже больше нет — `createTailReverse` на `ScriptProcessor` удалён вместе со слотом у калимбы.
- `Effect` / `EffectChain` / `WahWahEffect` / `ReverseEffect` (AudioWorklet) и `ensureReverseWorklet` — мёртвый легаси-модуль, удалён из `effects.js`; живой путь — `createInstrumentBus` / `createDrumBus` / `createMasterFx`. Не возвращай его.
- Инструмент «piano» переименован в «synth»; алиас остался только в `normalizeInstrument` для совместимости со старыми лупами.
- Wah-Wah, модулируемый осью Y тач-пада гостя — в живом тракте такой связи нет; мастер-wah крутится слайдером.
```


## `OPTIMIZATION_PLAN.md` — 223 lines

```md
# План оптимизации DoggoJam

> Снимок анализа кода от 2026-09-28. Цели: слабый телефон как хост (CPU в аудио-графе и на main thread), телефоны гостей (сеть, DOM, размер загрузки), сервер на Render (бесплатный тариф — каждый байт и тик на счету).
> У проекта уже есть стенд замера: `npm run dev` + `node scripts/perf-probe.mjs --url http://127.0.0.1:43117 --label <tag>` → `/tmp/perf-<tag>.json`. Снимай `before` до любых правок и `after-*` после каждого шага.

## Что реально грузит систему (по убыванию эффекта)

### А. Сеть / рассылка состояния — главный перерасход

1. **`broadcastState` шлёт ВЕСЬ накопленный `#shared`**, а не патч. Любой `publishHarmony()` несёт заодно последний `loopNotes` и всю драм-сетку всем гостям — `src/network/socket.js:187-190`.
2. **При 30 Гц FX-пада гостя хост рассылает полное состояние на ~30 Гц.** Цепочка: `driveFxPad` (controller.js:902, `sendControl` на каждый move) → сервер → `applyGuestMaster` (host.js:2199) → `publishHarmony()` → broadcast всем гостям. Дебаунс `queueHarmony` (host.js:1094) уже существует, но гостевые контролы его не используют.
3. **Слайдеры гостя шлют `sendControl` на каждый `input` (~60 Гц)**: masterFx (controller.js:830), effect (695), level (650), octave (672), drumPitch (629). На хосте это ещё и `renderFxSliders()`/публикации.
4. **Каждый `host:state` у гостя пересобирает DOM**: `renderGuestFx()` — `replaceChildren` на любой payload с `effects`, даже когда шит закрыт (controller.js:974-977); `syncPadMarks()` + `paintGuestNotes()` по тем же путям.
5. `shareLoop()` (host.js:1620) считает `recorder.notes()` по ВСЕМ игрокам + broadcast всей карты на каждую записанную ноту — во время слайда по сетке это на каждый шаг.

### Б. Аудио-граф хоста — главный CPU

6. **5 конволверных ревербов крутятся всегда** (pad 5.5 c!, organ 1.6, kalimba 1.8, synth 2.2, drums 0.9): ConvolverNode считает свёртку даже при `wet: 0`, а дефолты (`defaultFxState`, effects.js:489) у большинства ВКЛЮЧЕНЫ. На телефоне это самая дорогая часть тракта.
7. **Статтер создаёт и убивает `FeedbackDelay` на каждый захват** (effects.js:1212-1244 `capture()`/`dropDelay()`) — прямое нарушение собственного правила «узлы создаются один раз».
8. Пулы голосов: pad = 16 × `fatsine×3` осцилляторов, synth 12, organ PolySynth 16, kalimba FMSynth 8 — на аккордах по 5 нот это десятки одновременных осцилляторов. `oversample: '2x'` у Distortion (bass + drums) удваивает частоту waveshaper'а.
9. ~~**Каждая записанная нота = два `transport.scheduleRepeat`**~~ — сделано: один `scheduleRepeat('16n')`-тик на рекордер читает шаги из `#byStep`; `scheduledCount` = 0/1 вместо 2×событий.
10. `createTailReverse` (ScriptProcessor, effects.js:533+) — main-thread аудио-коллбек, живёт пока wet>0 у калимбы.

### В. Запись лупа — O(n) на каждый тач

11. `recorder.capture()` на каждый move (30 Гц) делает `#events.filter(...)` (synth.js:1271, 1363, 1400, 1490-1500 и др.) — линейные сканы по всем событиям лупа на каждое движение пальца каждого игрока.
12. `notes()` сортирует `localeCompare` (synth.js:1724) и пересобирается на каждый `refreshLoops`.

### Г. Загрузка страницы

13. **Tone.js грузится синхронно в `<head>` ДЛЯ ВСЕХ** (index.html:16) — это ~1.5 МБ неминифицированного UMD на каждый телефон-гость, который аудио вообще не использует (ленивые импорты есть, но скрипт-то уже скачан и распарсен). Socket.io тоже грузится до выбора роли.
14. `sw.js` перехватывает каждый GET и проксирует `fetch` — лишний хоп на каждый запрос (кэша нет по определению). Для installable-критерия достаточно пустого `fetch`-листенера.
15. Express: нет gzip (`compression` не подключён); `express.static(ROOT)` отдаёт вообще всё, включая `node_modules`, `scripts`, `PROMPT_CONTEXT.md`.
16. Мусор: файл `nul` в корне (артефакт Windows-команды); ~430 строк мёртвого легаси в effects.js (строки 8-437: `Effect`, `DelayEffect`, `ReverbEffect`, `DistortionEffect`, `REVERSE_PROCESSOR`, `ensureReverseWorklet`, `reverseNodeClass`, `ReverseEffect`, `WahWahEffect`, `EFFECT_CLASSES`, `EffectChain`) — живой тракт их не использует, в `PROMPT_CONTEXT.md` они помечены «не возвращать».

### Д. UI-рендер

17. `renderNoteRoll` — полный `replaceChildren` всей разметки на каждый вызов (note-roll.js:159). Пока шит закрыт — защищено; при открытом шите во время записи перестраивается на каждую ноту.
18. `createDrumGrid.render()` пересоздаёт все кнопки; зато есть `paintCell`/`paintAll` — `applyHostDrums` у гостя и изменения длины ходят через полный render. Допустимо, но на списке улучшений.
19. `paintZone`/`renderer.update` на каждый move — мелочь, канвас и так по rAF.

## Порядок шагов (почему именно такой)

Принцип: сначала измерить и убрать дешёвое/безрисковое, потом сеть (эффект виден сразу на всех устройствах), потом аудио-граф (риск изменить звук — проверять ухом), потом структуры данных, в конце — продуктовое решение о lite-режиме.

| # | Шаг | Эффект | Риск | Зависит от |
|---|-----|--------|------|-----------|
| 0 | Базовая линия + гигиена (`nul`, sw.js, dead code, compression, static whitelist) | Средний (загрузка, гигиена) | Низкий | — |
| 1 | Ленивый Tone.js: грузить только при входе в host | Огромный для гостей (~1.5 МБ + парсинг) | Низкий-средний | 0 |
| 2 | Сеть: `broadcastState` шлёт только патч; mirror-поля через `queueHarmony` (~100 мс); полный снапшот — на `peer:join` | Огромный (убирает 30 Гц полного состояния) | Средний | 0 |
| 3 | Троттлинг контролов гостя (input→emit ≤ 20-30 Гц, volatile для непрерывных) + гард `renderGuestFx` | Большой | Низкий | 2 |
| 4 | ~~Хот-пасс записи: индекс `#byVoice`, кэш `notes()`, дебаунс `shareLoop` как `queueDrumPush`, убрать `localeCompare`~~ — сделано | Большой на слабом хосте при записи | Средний | — |
| 5 | Статтер: один постоянный `FeedbackDelay` вместо new/dispose | Средний, убирает node churn | Низкий | — |
| 6 | ~~Ревербы: общая send-шина (1-2 конволвера на всё)~~ — сделано: 2 общих конволвера (room 1.8 / hall 5.5) + драм-рум 0.9 отдельно | Огромный на телефоне-хосте | Средний (звук) | — |
| 7 | ~~Один stepper 16n на рекордер вместо scheduleRepeat-на-событие~~ — сделано | Средний-большой при плотных лупах | Средний-высокий | 4 |
| 8 | Редактор нот: не пересобирать во время активной записи (дебаунс), дальше — инкрементально | Средний | Низкий | — |
| 9 | ~~Lite-режим хоста (выбор на экране ролей): урезанные пулы, `fatsine×1`, oversample none, без reverse-ScriptProcessor, меньше ревербов~~ — сделано: галочка `#role-lite` + автодетект ≤4 ядер/≤4 ГБ + `?lite=`, флаги `LITE` в effects.js, редактор нот не урезан | Огромный на слабых хостах | Продуктовый выбор | 5-6 |
| 10 | ~~Финальный замер, обновить README/PROMPT_CONTEXT~~ — сделано: perf-probe гоняет фазы idle/rec-drag/fxpad; before/after/lite — `perf-jam-*.json`, сводка в README § Производительность | — | — | все |

Параллелить можно: шаги 1, 4, 5, 8 между собой не пересекаются по файлам почти (1 — index.html/main.js; 4 — synth.js; 5 — effects.js; 8 — note-roll/host.js). Шаг 2 и 3 лучше делать одним чатом или последовательно — оба лезут в socket.js + controller.js + host.js.

## Общий блок контекста — вставлять в начало КАЖДОГО промпта

```
Проект: DoggoJam — браузерный джем-инструмент реального времени. Телефоны гостей — XY-тач-контроллеры, звук считает один хост. Стек: чистый JS (ES-модули), БЕЗ фреймворков и сборщика, Tone.js 15.0.4 и Socket.io 4.7.5 с CDN, Express+Socket.io в server/server.js. Файлы: index.html, style.css, src/main.js (роутер ролей, ленивые импорты), src/views/host.js (~2700 строк, аудио+UI хоста), src/views/controller.js (~1300, экран гостя), src/audio/{engine,synth,drums,effects,export-loop}.js, src/ui/{touch-pad,note-roll,drum-grid,...}.js, src/network/socket.js, server/server.js. Полное описание — PROMPT_CONTEXT.md в корне, README.md — документация. ЖЁСТКИЕ ПРАВИЛА: (1) любая правка поведения/архитектуры → обнови README.md и PROMPT_CONTEXT.md в той же правке; (2) не подключай мёртвый легаси-код Effect/EffectChain/WahWahEffect из effects.js — он помечен «не возвращать»; (3) сохраняй протокол событий Socket.io (имена событий и поля), если шаг явно не про протокол; (4) минимальный дифф, стиль кода — приватные поля #, JSDoc-комментарии на английском у неочевидной логики; (5) mobile-first: touch-action:none, крупные кнопки, никакого зума; (6) после правки прогони имеющиеся скрипты проверки если можешь запустить: npm run dev (порт 43117) и node scripts/verify-*.mjs; замер — node scripts/perf-probe.mjs --url http://127.0.0.1:43117 --label <имя-шага>. Если запустить не можешь — скажи, что проверить вручную.
```

## Промпты по шагам

### Чат 0 — Гигиена и базовая линия

```
[вставить общий блок контекста]

Задача: гигиенический проход, без изменения поведения.
1. Удали файл `nul` в корне репо (артефакт Windows; на Windows удаляется так: `rm "\\?\$(pwd -W | tr '/' '\\')\nul"` или через проводник; заодно проверь, что его нет в git).
2. В sw.js убери `event.respondWith(fetch(event.request))` — оставь пустой fetch-листенер (он нужен для критерия installable, но не должен проксировать запросы).
3. Удали из src/audio/effects.js мёртвый легаси-блок: классы Effect, DelayEffect, ReverbEffect, DistortionEffect, ReverseEffect, WahWahEffect, EffectChain, константу REVERSE_PROCESSOR, функции ensureReverseWorklet и reverseNodeClass, экспорт EFFECT_CLASSES (примерно строки 8-437). ВНИМАНИЕ: createTailReverse (ScriptProcessor) оставь — он живой, используется калимбой. Проверь grep'ом, что ничто больше не импортирует эти имена.
4. Подключи compression к Express (server/server.js): `npm i compression`, `app.use(compression())` до static. Сузь статику: express.static должен отдавать только нужное (index.html, style.css, src/, icons/, manifest.json, sw.js) — node_modules, scripts, *.md из веба убери (whitelist роутов или app.use на подпапки).
5. Обнови README.md и PROMPT_CONTEXT.md (удалённое из кода — удаляй и из PROMPT_CONTEXT).
Критерий приёмки: сервер стартует, джем работает, у гостя в Network-вкладке ответы gzip/br, /node_modules/... отдаёт 404.
```

### Чат 1 — Ленивый Tone.js

```
[вставить общий блок контекста]

Задача: Tone.js (~1.5 МБ неминифицированного UMD) сейчас грузится синхронным <script> в <head> index.html для всех, включая гостей, которые аудио не импортируют вообще. Сделай загрузку по требованию.
1. Убери <script src=".../tone@15.0.4/build/Tone.js"> из <head>. Socket.io (строка 17) оставь — он нужен обеим ролям; либо тоже сделай ленивым через общий loader, если получится чисто.
2. Добавь маленький загрузчик скриптов по URL (в main.js или src/network/load-script.js — посмотри, есть ли уже loadScript в host.js для QRCode, и вынеси/переиспользуй его, чтобы не было двух реализаций).
3. В src/main.js enterHost() должен ждать загрузку Tone ДО import('./views/host.js') (host.js читает globalThis.Tone). Покажи состояние загрузки на экране (сплэш/спиннер в кнопке), ошибку покажи в join-error и оставайся на экране ролей.
4. Гость (enterController) Tone не грузит вообще — проверь, что controller.js и его импорты не трогают globalThis.Tone.
5. Хост-аудио создаётся только после «Start sound» — подумай, стоит ли грузить Tone при входе в host-экран (прогрев, заметность задержки у кнопки) или отложить до Start sound с индикатором. Выбери и обоснуй в одном предложении.
6. Добавь <link rel="preconnect"> к cdn.jsdelivr.net и cdn.socket.io в <head>.
Обнови README.md/PROMPT_CONTEXT.md. Критерий: на ?role=controller в Network-вкладке Tone.js НЕ скачивается; на ?role=host загружается один раз и звук работает.
```

### Чат 2 — Сеть: патчи вместо полного состояния

```
[вставить общий блок контекста]

Задача: убрать перерассылку состояния. Сейчас JamSocket.broadcastState (src/network/socket.js:187) мержит патч в #shared и шлёт ВЕСЬ #shared — включая накопленные loopNotes и drums — на каждый вызов. А applyGuestMaster/Level/Effect/Octave (src/views/host.js:2164-2237) зовут publishHarmony() синхронно на каждый контрол — при FX-паде гостя это ~30 Гц полного состояния всем гостям.
1. broadcastState: эмить только переданный патч (socket.emit(hostState, patch)), но продолжай мержить в #shared для полного снапшота.
2. Добавь broadcastSnapshot()/метод отправки полного #shared и зови его на peer:join (чтобы поздний гость сразу получил всё, а не ждал следующего изменения) и в publishHarmony при первом входе. Проверь обработчик host:state у гостя (controller.js:956+): он мержит поля — убедись, что он корректно работает на частичных патчах (не затирает отсутствующие поля; по коду вроде так, но проверь каждую ветку, особенно loopNotes и drums).
3. В host.js: mirror-публикации (ответ на чужие контролы — applyGuestMaster, applyGuestLevel, applyGuestEffect, applyGuestOctave, fxPad-путь хоста) переведи с publishHarmony() на существующий queueHarmony() (90 мс дебаунс, строка 1094). Структурные изменения (root/scale/bpm/transport/loopBars, drums payload, loopNotes) оставь немедленными или на своём дебаунсе.
4. Не ломай логику masterDrag/guestMasterDrag (инпут под пальцем не должен перезатираться эхом).
Обнови README/PROMPT_CONTEXT (раздел про host:state). Критерий: при драге по FX-паду гостя счётчик wsRecvPerSecond у других гостей не 30+, а единицы; поздний join получает полное состояние.
```

### Чат 3 — Троттлинг контролов гостя + гард DOM

```
[вставить общий блок контекста]

Задача: дешевле вход с телефонов и дешевле реакция гостя на host:state.
1. В src/network/socket.js добавь sendControlThrottled для непрерывных значений: coalesce по ключу контрола, не чаще ~30-50 мс, последнее значение всегда доходит (trailing). Непрерывные значения — masterFx/effect/level/octave/drumPitch — можно слать volatile-emit (потеря кадра допустима, как у move-тачей); дискретные контролы (drumSet, loop, history, transport, preset) оставь надёжными.
2. В controller.js переведи input-слайдеры (строки ~629, 650, 672, 695, 830) и driveFxPad (строка ~902 — он шлёт masterFx на каждый move) на троттленый/volatile путь. Лейблы обновляй сразу локально — сеть отдельно.
3. В controller.js host:state-обработчике (строка ~956): renderGuestFx() вызывай только если advanced-шит открыт ИЛИ значения effects реально изменились (shallow diff по state.effects). Аналогично syncPadMarks()/paintGuestNotes() — только когда лист открыт или пришли реально новые loopNotes (сравни ссылку/версию: можно добавить счётчик версии в payload на стороне хоста, если не лень; иначе shallow diff по длинам и first/last voiceId — выбери простое, объясни).
4. Проверь applyHostDrums: гардируй полный render грида, если payload не изменился.
Обнови README/PROMPT_CONTEXT. Критерий: при 30 Гц драге FX-пада wsSendPerSecond гостя ≤ ~20, а на закрытом шите гостя во время broadcast-шторма DOM не перестраивается (проверить через perf-probe / DevTools).
```

### Чат 4 — Хот-пасс записи лупа

```
[вставить общий блок контекста]

Задача: src/audio/synth.js, класс PerformanceRecorder. Сейчас capture() (строка ~1223) вызывается на каждый тач-эвент включая move (30 Гц на палец на игрока) и делает линейные сканы this.#events (filter/some/find в #closeSingleTake, #degreesCovering, #chopChords, #hasUp, #takeEvents). При больших лупах это O(n) на кадр на игрока.
1. Добавь индекс по voiceId: Map<string, {ons:[], up}> который поддерживается в #put/#forgetVoice/#retarget/removeNote/clear/restoreEvents — все операции «найди события этого voiceId» идут через него, а не filter по всему массиву. Не меняй семантику и порядок событий.
2. notes() (строка ~1683): замени localeCompare на числовое сравнение по voiceId-суффиксу или заранее присвоенный порядковый номер; результат кэшируй по dirty-флагу (инвалидируется любой правкой #events).
3. В src/views/host.js: shareLoop() (~1620) зовётся из refreshLoops на каждую записанную ноту — добавь queueLoopPush-дебаунс ~60-100 мс по образцу queueDrumPush (строка ~552), с принудительным flush на stop/clear/undo, чтобы гости не видели отставания.
4. НЕ ломай undo/redo: прогони node scripts/verify-undo.mjs и verify-shared-notes.mjs (нужен запущенный npm run dev). Также stuck-note-probe.mjs.
Критерий: verify-скрипты зелёные; замер perf-probe во время записи слайдов показывает меньше CPU на хосте.
```

### Чат 5 — Статтер без node churn

```
[вставить общий блок контекста]

Задача: src/audio/effects.js, createMasterFx (~1117). capture() создаёт новый tone.FeedbackDelay на каждый захват статтера, dropDelay() его диспоузит — создание/разрушение аудио-узлов на горячем жесте.
1. Сделай один постоянный FeedbackDelay (maxDelay 2s) в графе, созданный в createMasterFx. При захвате меняй delayTime/feedback через setValueAtTime как сейчас; при release — та же логика гейтов live/repeat. Убедись, что смена деления (setDivision при held) не создаёт кликов — сохрани текущее поведение переквалификации слайса.
2. Удали dropDelay/dispose-путь, оставь один узел, который dispose'ится в dispose() всего masterFx.
3. Проверь на слух/пробах: статтер хватает срез, деления 1/4→1/32 работают, отпускание открывает фильтр. Скрипт scripts/verify-fxpad.mjs и verify-fxpad-guest.mjs должны проходить.
Обнови README/PROMPT_CONTEXT. Критерий: audioNodesCreated в perf-probe не растёт при серии холдов статтера.
```

### Чат 6 — Ревербы: общая send-шина

```
[вставить общий блок контекста]

Задача: src/audio/effects.js, createInstrumentBus (~811). Сейчас в каждой цепочке свой ConvolverNode (padReverb 5.5с, organRoom 1.6, kalimbaReverb 1.8, synthRoom 2.2) + drums room 0.9 в createDrumBus — 5 свёрток всегда включены, convolver считает даже при wet=0, а дефолты у большинства >0.
1. Вариант А (рекомендуемый): общие send-ревербы. Сделай 2 разделяемых конволвера — «room» (≈1.6-1.8с) и «hall» (≈5.5с, только pad) — на выходе шины; у каждого инструмента send-gain, управляемый его reverb/room-ползунком (wet-путь маршрутизируется через send → convolver → mix). Постарайся сохранить баланс уровней (WET_RETAIN/makeupFromWets логику не ломай, пересчитай retain под send-модель). Звук немного изменится — зафиксируй разницу в PROMPT_CONTEXT.
2. Вариант Б (если А звучит заметно хуже): байпас конволвера при wet≈0 — disconnect/reconnect узла после короткого рампа, без кликов. Менее эффективно (дефолты включены), но без изменения звука.
3. Барабанный room можно влить в общий «room» или оставить отдельным (0.9с — дешёвый) — реши и напиши почему.
4. Осторожно с .ready промисами ревербов (Tone.Reverb генерирует IR асинхронно — readiness сейчас агрегируется в bus.ready, сохрани это).
Критерий: число конволверов в живом тракте ≤ 2-3; спектр/уровни по scripts/balance/mix-probe.mjs близкие; perf-probe cpuPercent на хосте заметно ниже под нагрузкой.
```

### Чат 7 — Один stepper на рекордер

```
[вставить общий блок контекста]

Задача: src/audio/synth.js, PerformanceRecorder. Сейчас #arm() (~1603) делает transport.scheduleRepeat на КАЖДОЕ событие лупа (on и up): плотный луп = сотни live-записей в таймлайне Tone.Transport, каждая со своим коллбеком и переармированием при редакте.
1. Замени на один scheduleRepeat('16n') на рекордер: в коллбеке берутся события текущего шага из Map<step, events[]> (построй индекс, который перестраивается при правках #events — он у тебя уже почти есть как #byKey). perform-логику (#perform, хвосты баса через until, choke при cutByNewChord, пропуск незакрытых нот через #hasUp) сохрани — просто доставай события шага из индекса вместо расписания транспорта.
2. rearm/rearmAll/setLoopSteps/disarm/forgetVoice перепиши под новый индекс: правка = обновление Map, а не transport.clear.
3. Это самый рискованный шаг по таймингу: прогони transport-sync-probe.mjs, stuck-note-probe.mjs, verify-undo.mjs, verify-shared-notes.mjs, jam-scenario.mjs. Особое внимание: wrap-around на границе лупа, нота длиной весь луп, смена длины на лету, stop/start транспорта.
Критерий: scheduledCount рекордера = 1 вместо 2×событий; все verify-скрипты зелёные; звук лупа неотличим.
```

### Чат 8 — Редактор нот: меньше перестроений

```
[вставить общий блок контекста]

Задача: renderNoteRoll (src/ui/note-roll.js:28) делает replaceChildren всего листа на каждый вызов — при открытом шите во время записи это полный ребилд DOM на каждую записанную ноту (host.js paintHostRoll ~1527, вызывается из refreshLoops).
1. Быстрое: в host.js и controller.js не пересобирать лист на каждый capture — обновляй по дебаунсу (~150-250 мс), пока идёт активная запись, и сразу — на стоп/undo/ручные правки. Плейхед (setRollPlayhead) и так отдельный div — он не должен дёргаться.
2. Глубже (если хватает сил): инкрементальное обновление — сравнение нового списка нот с отрендеренным по voiceId и точечный DOM-апдейт полосок вместо полного rebuild. Сохрани: scroll-позицию (уже сохраняется), выделение, audition на клавишах, select-mode, dashed-чужие ноты.
3. Проверь scripts/verify-shared-notes.mjs и verify-beginner-ui.mjs.
Критерий: во время записи с открытым шитом CPU вкладки хоста по perf-probe падает; нота появляется на листе с задержкой ≤ 0.25 с.
```

### Чат 9 — Lite-режим хоста

```
[вставить общий блок контекста]

Задача: продуктовый режим «Lite» для слабого хоста — выбор на экране ролей рядом с «Join as Host» (например, «Host — Lite (weak device)» или автодетект по navigator.hardwareConcurrency/deviceMemory с ручным переключателем). Это реализация пункта backlog «хост на телефоне лагает».
Что урезать (каждый пункт — отдельный флаг в объекте LITE, читается при построении графа):
1. Полифония: pad 16→6-8 голосов, synth 12→6, organ 16→8, kalimba 8→4 (аргументы polyphony в createGlideVoice/createSustainedVoice, synth.js ~680-735).
2. fatsine count 3→1 у pad/bass (убирает ×3 осцилляторов на ноту).
3. oversample '2x'→'none' у Distortion (bass + drum bus).
4. Lite-набор эффектов: на инструмент оставь 1-2 самых весёлых (например, у pad — reverb, у bass — drive; kalimba без ScriptProcessor-reverse вообще — замени чип на заглушку или убери из INSTRUMENT_FX в lite-конфиге).
5. Ревербы — только общий room (или вообще один) — синергия с шагом про send-шину; если он ещё не сделан — в lite оставь один общий реверб.
6. Луп/редактор нот в lite: ПО ВОЗМОЖНОСТИ не урезать; если режем — по решению пользователя вариант «пад + кнопка удалить записанное» без редактора (см. backlog в PROMPT_CONTEXT — там описан UX-компромисс и опция «режим удаления по визуализации нот на паде»; учти проблему: одна и та же нота может быть записана в одной колонке дважды — разруливай, например, удалением по voiceId ближайшей по времени ноты).
7. UI: чипы уровня эффектов, недоступных в lite, не показывай (или disabled с пометкой).
Критерий: lite-хост на реальном слабом телефоне не заикается; переключение режима — на экране ролей до входа; full-режим нетронут. Обнови README/PROMPT_CONTEXT.
```

### Чат 10 — Замеры и документация

```
[вставить общий блок контекста]

Задача: финальный проход измерений и причёсывание.
1. Прогони perf-probe с лейблами before/after на одинаковом сценарии (jam-scenario.mjs как драйвер нагрузки: хост + гость, Rec, слайды по паду, FX-пад, открытый Notes-шит). Сложи числа таблицей: cpuPercent idle/load у обеих вкладок, rafPerSecond, wsSend/wsRecv, audioNodesCreated.
2. Прогони все scripts/verify-*.mjs и зафиксируй статус каждого.
3. Сверь README.md и PROMPT_CONTEXT.md с фактическим состоянием кода после всех правок; поправь расхождения.
4. Составь короткий раздел «Производительность» в README: что было узким местом, что сделано, как мерить.
Критерий: отчёт с числами, скрипты зелёные, доки синхронны с кодом.
```

## Заметки и риски

- **Не сваливать всё в один чат.** Шаги 2+3 и 4+7 пересекаются по файлам — делать последовательно или одним исполнителем.
- Замерять на одном и том же сценарии и одном устройстве, иначе сравнения бессмысленны. perf-probe пишет `/tmp/perf-<label>.json` (на Windows — temp-директория ОС).
- `lookAhead = 0.02` (engine.js:81) — агрессивно маленький; если после шагов появятся дропауты на слабом хосте, это первый подозреваемый для поднятия до 0.05.
- Звук ревербов и статтера — субъективно «правильный» сейчас; шаги 5-6 мерить и слушать, diff держать обратимым.
- GitHub Pages + Render: помни, что публичный бэкенд отдельный — изменения протокола (шаг 2) должны быть совместимы со старым сервером, пока Render не обновлён, либо катать вместе.
```
