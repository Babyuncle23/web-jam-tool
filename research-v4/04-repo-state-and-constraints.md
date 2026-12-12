# 04 — Repo state and constraints

> Snapshot of `origin/main` @ `ff8b21e` (the revision all digests in
> `research-v4/` document), the source tree, and the hard constraints the
> CSS + `quiet-touch.js` impose on any future change.

## 1. `git log -n 15 --oneline` @ ff8b21e

```
ff8b21e fix(touch,persistence): fix mobile Load file picker and first-tap responsiveness on Rec and instrument cards
2b2d9e0 feat(cue): guest private-practice headphone mode — local synth, silent wire
8e4635f feat(persistence): serverless session save/share — codec, autosave, My Jams, #jam= links, .doggo.json
8a13c28 feat(tempo): add 40-200 BPM pill, Tempo Sheet, two-phase sync, and per-mode pad hints
ad1cc1e feat(timing): add 0.35 anticipation capture window and on-pad nudge/snap capsule
ec06fcd feat(pad): add scale labels on XY pad, auto-hide pad hint, and Touch pad help
5b34582 feat(auto-bass): rework trap/drill 808 patterns, walk variant, and two-pass voicing
ff48ee7 fix(sampler): align beat sync clock with Tone.immediate and harden lite decode recovery
3bbea7f perf(audio): cut live touch latency via Tone.immediate and eager sampler decode
f6ab096 feat(ui): scoped-clear popover on the trash button
451b45e feat(audio): harmony-aware, drum-locked auto-bass with re-roll deck
8c2ce65 feat(audio): phase-coherent bass voice, C2 register & warm drive
93fa7f4 fix(note-roll): remove duplicate vscroll, enable head-grip resize & add top X/Y zoom controls
2f0c862 fix(audio,ui): lite playhead Draw context, one-shot loop release, wrap-note split, Y-zoom & 256-quantum Full audio
8965613 perf: offload WAV/MP3 export to Worker, lazy imports/DOM, SVG cache & immutable undo
```

`git status --porcelain`: only untracked `research*/` dirs — no tracked file
was touched for this package.

## 2. Source tree (`src/` + `server/`)

```
server/server.js              socket.io relay, session registry, LAN ip endpoint
src/main.js                   boot, role screen, #jam= entry, autosave resume cards
src/network/socket.js         EVENTS map, sendTouch (volatile moves), CONTROL_THROTTLE_MS=25
src/network/control-slot.js   coalescing key for continuous controls
src/network/load-script.js    CDN loader (Tone/socket.io/QRCode)
src/state/session-codec.js    snapshot <-> v1 JSON <-> #jam= deflate payload (598 ln)
src/state/jam-storage.js      IndexedDB doggojam: meta.autosave + 20-slot jams (225 ln)
src/audio/engine.js           context cascade, master chain, lite swap, lookAhead (367 ln)
src/audio/synth.js            voices + TouchSynth + PerformanceRecorder (2771 ln)
src/audio/sampler.js          PadSampler, pools, grain, queued cold taps (850 ln)
src/audio/drums.js            step drums, raw buffer triggers, choke fades (783 ln)
src/audio/effects.js          instrument FX + master chain + stutter (922 ln)
src/audio/auto-bass.js        drum-locked auto-bass patterns
src/audio/export-loop.js      MIDI/WAV/MP3 offline render + exportFile/share fallbacks
src/audio/export-worker.js    WAV/MP3 encode worker
src/views/host.js             host app (5049 ln)
src/views/controller.js       guest app (2563 ln)
src/ui/touch-pad.js           pointer→normalised pad, 22 ms throttle (781 ln)
src/ui/quiet-touch.js         hold/tap bindings, synth-click suppression (433 ln)
src/ui/note-roll.js           piano-roll render/patch/wrap strips
src/ui/drum-grid.js           drum step grid
src/ui/sample-grid.js         sampler pad grid
src/ui/clear-popover.js       scoped-clear popover
src/ui/help.js                gestures sheet
src/ui/icons.js               SVG icon cache
src/ui/install-share.js       PWA install + share block
src/ui/scroll-edges.js        scroll shadow markers
src/ui/tap-tempo.js           tap-tempo handler
index.html                    all three screens + sheets (static markup)
style.css                     ~4700 ln, single stylesheet
sw.js                         service worker (registered only in secure contexts)
```

## 3. `style.css` constraints that bound any change

- **`:root` vars (L1-33)**: dusk-forest palette (`--bg:#141a10`,
  `--accent:#d9a83f`), `--tap:52px` minimum control height,
  `--radius:16px`. New chrome must reuse these — hard-coded colors already
  caused regressions (`--on-accent` exists because amber fills need dark ink).
- **z-index stack** (ascending): pads/canvas 0-3 → `.pad-nudge` 3 →
  `.bar-readout`/labels ~5-8 → `.roll__*` up to ~95 (`--strip-z`) → sheets
  `.fx-sheet` ~100-105 → toast/QR overlays ~400. Anything added above the pad
  must stay ≤8 or it fights the nudge capsule.
- **Media queries**: `max-width:480px` (L1260, L3077), `max-width:899px`
  (L1510, L1621, L4631), `max-width:560/420/400/380px` (L1735, L1699, L3686,
  L2841 — the last drops `.pad-nudge__text`), `pointer:coarse` (L2289),
  `min-width:1024px and min-height:640px` desktop (L1747, L3251),
  `max-height:920/740px` (L3600, L4027), and the two landscape gates —
  `(orientation:landscape) and (max-height:560px)` alone (L3206, L4572) and
  **`and (pointer:coarse)`** (L3244, L4244) — the coarse qualifier is what
  keeps a short desktop window out of the phone layout; any new landscape
  rule needs the same gate.
- **Beat pulse without JS**: `.pad.is-pulsing .pad__pulse` runs
  `animation-duration: calc(var(--beat-seconds,0.625s)*4)` +
  `animation-delay: var(--pulse-delay)` (L2619-2636) — JS writes the two vars
  once per tempo change, the compositor owns the loop.
- **`[hidden]{display:none!important}`** (L39-41) — JS visibility is the
  attribute, never inline `style.display`.
- `body{touch-action:pan-y}` (L60) — vertical scroll only; pads hijack
  their own touch region inside `touch-pad.js`.

### `:root` contract (verbatim, `style.css:1-33`)

```js
:root {
  /* Evening-forest theme: deep moss surfaces, warm parchment ink, muted
     amber like low sun through trees. Same hue family as the old cream
     skin, just taken down into dusk. */
  color-scheme: dark;
  --ink: #d6cdb0;
  --ink-rgb: 214 205 176;
  --bg: #141a10;
  --bg-rgb: 20 26 16;
  --bg-elevated: #222b1a;
  --bg-panel: #29321c;
  --line: #a79e82;
  --text: #d6cdb0;
  --text-dim: #978d6d;
  --accent: #d9a83f;
  --accent-dim: #a5822f;
  --sun: #d9a83f;
  --sun-rgb: 217 168 63;
  --plant: #5a9668;
  --plant-rgb: 90 150 104;
  --warn: #c97a44;
  --danger: #b2543f;
  /* Text/icons drawn on top of saturated accent fills (amber chips, pads). */
  --on-accent: #1c140c;
  /* Text/icons drawn on top of instrument-colour fills (notes, lit pads). */
  --text-on-color: #f2ead4;
  /* Real shadows stay near-black on a dark surface — not light "ink". */
  --shadow-rgb: 7 9 4;
  --row-blocked: #151a0e;
  --sampler-hit: #574a78;
  --radius: 16px;
  --tap: 52px;
}
```

### The coarse-landscape gate (verbatim, `style.css:4244-4270`)

```js
@media (orientation: landscape) and (max-height: 560px) and (pointer: coarse) {
  .host-app {
    display: grid;
    grid-template-columns: minmax(0, 7fr) minmax(240px, 3fr);
    grid-template-rows: auto minmax(0, 1fr);
    height: 100dvh;
    min-height: 0;
    overflow: hidden;
  }

  /* Portrait-only chrome: the whole topbar (QR, statuses, Export) is hidden
     in landscape — JS moves Play and Back into the play-bar instead. */
  .host-app > .topbar {
    display: none;
  }

  .host-app > .play-bar {
    grid-column: 1;
    grid-row: 1;
    order: 0;
  }

  .host-app > .pad-stage {
    grid-column: 1;
    grid-row: 2;
    order: 0;
    min-height: 0;
```

### Key markup landmarks (`index.html`)

`#role-screen` jam cards L63-65; `#host-export-sheet` `Save & Share Jam`
block L407-447:

```js
      <div id="host-export-sheet" class="fx-sheet" hidden>
        <div class="fx-sheet__card">
          <h2>Export</h2>
          <div class="jam-share">
            <h3 class="jam-share__title">Save &amp; Share Jam</h3>
            <div class="jam-share__row">
              <button id="jam-save" class="btn btn--ghost" type="button">Save to My Jams</button>
              <button id="jam-share" class="btn btn--ghost" type="button">Share link</button>
            </div>
            <div class="jam-share__row">
              <button id="jam-save-file" class="btn btn--ghost" type="button">Save .doggo.json</button>
              <label for="jam-file-input" id="jam-load-file" class="btn btn--ghost" tabindex="0">Load file</label>
            </div>
            <button id="jam-replace" class="btn btn--ghost" type="button" hidden>Replace oldest</button>
            <input id="jam-file-input" class="visually-hidden" type="file" accept=".json,application/json" />
            <div id="jam-library" class="jam-library" hidden></div>
            <p class="export-hint">
              Saved in this browser — it may clear if unused. Share link or .doggo.json keeps a jam forever.
            </p>
          </div>
          <div class="jam-sep" aria-hidden="true"></div>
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

`#join-form` (guest code entry) L46-59.

## 4. `quiet-touch.js` — the rules every control obeys

- `bindHoldTap` (L35): a control gets *one* handler; hold-vs-tap decided by
  duration/Δ distance — never two listeners racing. `bindHoldRepeat` (L83):
  hold-repeat for ± steppers (BPM pill uses it).
- **Synthetic click path** (L345-379): on `touchend` a `.click()` is
  synthesized only if the finger moved ≤20 px *and* the page scrolled ≤4 px —
  this is why every button works on first tap while the pad hijacks touches.
- **Trailing-click suppression** (L389-404): the synthesized click and the
  browser's own delayed click are deduped — controls must not bind `click`
  *and* `pointerup` for the same action.
- **Range-input hijack** (L413-423): `.fx-slider`/`input[type=range]` drags
  are pointer-captured so a slider can't be "stolen" by scroll mid-drag.

Verbatim, `src/ui/quiet-touch.js:345-423`:

```js
  document.addEventListener(
    'touchend',
    (event) => {
      for (const touch of event.changedTouches) {
        const armed = pending.get(touch.identifier);
        pending.delete(touch.identifier);
        if (!armed) continue;
        // Finger wobble up to 20px is still a tap; any real scroll travel
        // (window or the nearest scroller) means the gesture was a scroll —
        // and either way the stale suppress slot must not linger to eat a
        // legitimate follow-up click.
        const scrolled =
          Math.abs(window.scrollY - armed.scrollY) > 4 ||
          Math.abs(window.scrollX - armed.scrollX) > 4 ||
          (armed.scroller != null &&
            (Math.abs(armed.scroller.scrollTop - armed.ancTop) > 4 ||
              Math.abs(armed.scroller.scrollLeft - armed.ancLeft) > 4));
        if (scrolled || Math.hypot(touch.clientX - armed.x, touch.clientY - armed.y) > 20) {
          suppressClick = null;
          continue;
        }
        if (!wantsClick(armed.el)) continue;
        // Cancel the trailing native click right here: when this tap closed a
        // sheet, the browser would otherwise re-hit-test what sits under the
        // sheet at release time — Done on the master sheet re-opened it by
        // clicking the Master Effects button beneath. suppressClick stays as
        // a fallback for agents that dispatch the click regardless.
        if (event.cancelable) event.preventDefault();
        suppressClick = armed.el;
        suppressAt = performance.now();
        armed.el.click();
      }
    },
    { capture: true },
  );

  document.addEventListener(
    'touchcancel',
    (event) => {
      for (const touch of event.changedTouches) pending.delete(touch.identifier);
    },
    { capture: true },
  );

  document.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted || !suppressClick) return;
      if (performance.now() - suppressAt > 450) return;
      const hit = event.target?.closest?.('[role="button"], [role="menuitem"], .chip, .step, .mix-flag');
      if (hit && (hit === suppressClick || suppressClick.contains(event.target))) {
        // One trailing click, one eat — a longer-lived slot can't tell a
        // leftover from a genuine next tap on the same control.
        event.stopPropagation();
        event.preventDefault();
        suppressClick = null;
      }
    },
    true,
  );

  const blockMenu = (event) => {
    const guarded = quietTarget(event.target) || event.target?.closest?.('.step');
    if (guarded && inJamScreen(event.target)) event.preventDefault();
  };
  document.addEventListener('contextmenu', blockMenu, true);
  document.addEventListener('selectstart', blockMenu, true);

  document.addEventListener(
    'pointerdown',
    (event) => {
      const input = rangeInJam(event.target);
      if (!input) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.cancelable) event.preventDefault();
      armRangePointer(input, event);
    },
    true,
  );
```

Practical consequence: new buttons get `click` only; anything needing
press-hold goes through `bindHoldTap`/`bindHoldRepeat`; never add a second
`touchend` listener that also fires the action.

## 5. Test/verification assets already in the repo

`scripts/` (tracked): `latency-probe.mjs` (digest 01's §5 source),
`verify-persistence.mjs` (digest 02's §4 baseline: 35 checks),
`screenshot-ui.mjs` (screenshot boilerplate). They expect the dev server on
`:43117`.
