# 02 — BPM & Main Chrome

> Self-contained digest: every place tempo lives — the BPM chip rows in `index.html`, the `.topbar` / `.play-bar` / `.tempo-panel` chrome and its breakpoints in `style.css`, and the full setBpm plumbing through host, controller, engine, master FX, sampler and drums. Code is verbatim; line ranges cite the source file. Comments trimmed only where marked.

## The chrome: one topbar, one play-bar, one tempo panel

The host screen is a single vertical flow whose order is rearranged by CSS, not markup. `index.html:99-133` — the topbar carries the QR invite card, status pills, and the primary actions (Export, Play):

```html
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
                <span class="pill" id="host-lite-pill" role="button" tabindex="0" aria-pressed="false" hidden>lite</span>
              </div>
            </div>
          </div>
          <div class="topbar__actions">
            <button class="btn btn--icon" type="button" data-action="help" title="Gestures and help" aria-label="Gestures and help">?</button>
            <button id="btn-export" class="btn btn--ghost" type="button">Export</button>
            <button id="btn-transport" class="btn btn--primary" type="button" disabled>Play</button>
          </div>
        </header>
```

`index.html:137-199` — the play-bar (Notes/Chords mode chips, Rec, Edit, undo/redo/clear) sits directly over the pad, then the pad itself, then the tempo panel with the loop-length button and the **host BPM chip row** (80/96/120/140, 120 picked by default):

```html
        <div class="play-bar" id="play-bar">
          <div class="play-bar__modes" id="mode-row">
            <button class="chip" type="button" data-mode="single">Notes</button>
            <button class="chip is-on" type="button" data-mode="chords">Chords</button>
          </div>
          <button id="btn-loop" class="btn btn--ghost" type="button" aria-pressed="false" disabled>Rec</button>
          <button id="host-sample-edit" class="btn btn--ghost" type="button" aria-pressed="false" hidden>Edit</button>
          <button id="btn-loop-undo" class="btn btn--ghost btn--icon" type="button" aria-label="Undo your last change" disabled></button>
          <button id="btn-loop-redo" class="btn btn--ghost btn--icon" type="button" aria-label="Redo" disabled></button>
          <button id="btn-loop-clear" class="btn btn--ghost btn--icon" type="button" aria-label="Clear notes…" title="Clear notes…" aria-haspopup="menu" aria-expanded="false" disabled></button>
        </div>
        <!-- …pad-stage elided… -->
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
```

The **same chip row is stamped twice more** — once in the host's drums sheet (`index.html:322-328`) and once in the guest's drums sheet (`index.html:616-622`) — so tempo is always one tap away whatever surface is open. All three rows share `data-group="bpm"`, which is how one line of JS repaints all of them:

```html
          <!-- host drums sheet (index.html:322-328) -->
          <div class="tool-row" data-group="bpm">
            <span class="tool-row__label">BPM</span>
            <button class="chip" type="button" data-bpm="80">80</button>
            <button class="chip" type="button" data-bpm="96">96</button>
            <button class="chip is-picked" type="button" data-bpm="120">120</button>
            <button class="chip" type="button" data-bpm="140">140</button>
          </div>
```

```html
          <!-- guest drums sheet (index.html:616-622) — no is-picked: the guest
               learns the session tempo from the host snapshot -->
          <div class="tool-row" data-group="bpm">
            <span class="tool-row__label">BPM</span>
            <button class="chip" type="button" data-bpm="80">80</button>
            <button class="chip" type="button" data-bpm="96">96</button>
            <button class="chip" type="button" data-bpm="120">120</button>
            <button class="chip" type="button" data-bpm="140">140</button>
          </div>
```

## The layout rules that place them

`style.css:697-725` — on a portrait phone `.host-tools` is `display:contents`, so its children become flex items of `.host-app` and order themselves: topbar first, tempo panel second (between header and pad), play-bar third (above pad), tool sections and the rest below:

```css
/* Portrait phone: .host-tools is display:contents, so its children become
   flex items here and can order themselves between the header and the pad. */
.host-app > .topbar { order: 1; }
.host-app > .play-bar { order: 3; }
.host-app > .pad-stage { order: 4; }
.host-tools > .tempo-panel { order: 2; }
.host-tools > .tool-sec { order: 5; }
.host-tools > #btn-master { order: 6; }
.host-tools > .event-log { order: 7; }
```

`style.css:727-735` — the topbar itself:

```css
.topbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--line);
  z-index: 5;
}
```

`style.css:916-953` — the play-bar: nowrap flex, every child an equal share, icon buttons pinned to 52 px squares; `touch-action: pan-y` keeps vertical page scroll while horizontal taps land:

```css
.play-bar {
  display: flex;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: 6px;
  padding: 8px 10px 0;
  touch-action: pan-y;
}

.play-bar[hidden],
.play-bar__modes[hidden] { display: none; }

.play-bar__modes {
  display: flex;
  flex: 1.4 1 0;
  gap: 6px;
  min-width: 0;
}

.play-bar .chip,
.play-bar .btn {
  flex: 1 1 0;
  min-width: 0;
  min-height: 48px;
  width: auto;
}

.play-bar .btn--icon {
  flex: 0 0 52px;
  width: 52px;
  padding: 0;
}
```

`style.css:1116-1150` — at ≤480 px the mode chips drop to their own full-width row so Notes/Chords and Rec stop clipping:

```css
/* Narrow phones: Notes/Chords and Rec were clipping at the chip edges, so
   the mode pair takes its own row — second, right above the pad. */
@media (max-width: 480px) {
  .play-bar { flex-wrap: wrap; }

  .play-bar__modes {
    flex: 1 1 100%;
    order: 2;
  }

  .play-bar .chip {
    font-size: 13px;
    padding-left: 4px;
    padding-right: 4px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .play-bar .chip-label,
  .play-bar .btn { font-size: 13px; }

  .play-bar .btn {
    padding-left: 6px;
    padding-right: 6px;
  }
}
```

`style.css:1380-1401` — the tempo panel: a bar-length button pinned to ≥104 px plus a nowrap chip row; `touch-action: pan-y` again so page scroll survives:

```css
.tempo-panel {
  display: flex;
  align-items: stretch;
  gap: 6px;
  background: var(--bg-panel);
  touch-action: pan-y;
}

.tempo-panel__bars {
  flex: 0 0 auto;
  min-width: 104px;
}

.tempo-panel__bpm {
  flex: 1 1 auto;
  min-width: 0;
  flex-wrap: nowrap;
}

.tempo-panel__bpm .chip {
  min-height: 48px;
}
```

`style.css:1511-1543` — ≤420 px: the QR shrinks to 48 px, topbar gaps and action padding compress:

```css
@media (max-width: 420px) {
  .topbar {
    gap: 4px;
    padding-left: 6px;
    padding-right: 6px;
  }

  #host-qr img,
  #host-qr canvas,
  #host-qr table {
    width: 48px !important;
    height: 48px !important;
  }

  #host-qr.qr-loading {
    width: 56px;
    height: 56px;
  }

  .topbar > .btn--icon,
  .topbar__actions .btn--icon { width: 38px; }
  .topbar__actions { gap: 4px; }
  .topbar__actions .btn {
    padding: 0 7px;
    font-size: 12px;
  }
}
```

`style.css:1557-1614` — ≥1024 px desktop: two-column grid — topbar and play-bar span the top, the pad fills the left column, `.host-tools` becomes the right settings scroller:

```css
/* Desktop: header + play bar on top, pad fills the left column, the right
   column is the settings scroller (same section order as portrait). */
@media (min-width: 1024px) and (min-height: 640px) {
  .host-app {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(380px, 0.9fr);
    grid-template-rows: auto auto minmax(0, 1fr);
    height: 100dvh;
  }

  .host-app > .topbar {
    grid-column: 1 / -1;
    grid-row: 1;
    order: 0;
    padding: 10px 16px;
  }

  .host-app > .play-bar {
    grid-column: 1 / -1;
    grid-row: 2;
    order: 0;
  }

  .host-app > .pad-stage {
    grid-column: 1;
    grid-row: 3;
    order: 0;
    min-height: 0;
    flex: 1 1 auto;
  }

  #host-qr img, #host-qr canvas, #host-qr table {
    width: 104px !important;
    height: 104px !important;
  }
  /* …code font bumps, pad-stage flex… */
}
```

`style.css:3724-3798` — landscape phones (height ≤560 px, coarse pointer): the **entire topbar is hidden**, the app regrids into pad-left / tools-right, and JS relocates Play and Back into the play-bar as 44 px squares (see `placeLandscapeChrome` in host.js):

```css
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
  .host-app > .topbar { display: none; }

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
    flex: 1 1 auto;
  }

  .host-tools {
    display: flex;
    flex-direction: column;
    grid-column: 2;
    grid-row: 1 / -1;
    min-height: 0;
    overflow-y: auto;
    border-left: 1px solid var(--line);
    overscroll-behavior: contain;
  }

  /* Moved into the play-bar in landscape: Back, Play, Rec, the mode chips
     and the sampler Edit all read as square icon buttons — the row stays
     airy and nothing clips. 44px squares keep the whole row visible. */
  .play-bar { gap: 4px; padding: 4px 6px 0; }
  .play-bar [data-action='back'],
  .play-bar #btn-transport,
  .play-bar #controller-transport,
  .play-bar #btn-loop,
  .play-bar #controller-loop,
  .play-bar #host-sample-edit,
  .play-bar #controller-sample-edit {
    flex: 0 0 44px;
    width: 44px;
    min-width: 44px;
    padding: 0;
    margin-left: 0;
  }
  /* …tempo-panel chips shrink further down the same block… */
}
```

## The BPM path, end to end

**Host click → shared state.** `host.js:1998-2013` — every `data-group="bpm"` row on the host screen delegates its clicks to `setSharedBpm`, which does six things: store, retune the engine, re-fit sampler stretches, repaint all chip rows, retune the pad pulse, push a fresh snapshot + reliable pulse:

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
      const chip = event.target.closest('[data-bpm]');
      if (chip) setSharedBpm(chip.dataset.bpm);
    });
  });
```

**Guest click → control message.** Guests own the same chips but only *send* — `controller.js:771-775`:

```js
  el.drumsSheet?.querySelector('[data-group="bpm"]')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-bpm]');
    if (!chip || chip.getAttribute('aria-disabled') === 'true') return;
    socket.sendControl({ bpm: Number(chip.dataset.bpm) });
  });
```

**Host receives the control.** `host.js:3461` (inside `handleControl`):

```js
    if (Number.isFinite(Number(data.bpm))) setSharedBpm(Number(data.bpm));
```

So host and guest chips funnel into the same `setSharedBpm` — there is one tempo and one writer path.

**Snapshot + pulse.** `host.js:354-384` — `publishHarmony()` flushes any coalesced slider patch first, then broadcasts the whole harmony slice (`bpm` among it):

```js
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
        division: state.masterFx.division,
        cutoff: state.masterFx.cutoff,
        hipass: state.masterFx.hipass,
        grit: state.masterFx.grit,
        wah: state.masterFx.wah,
        hold: Boolean(state.masterFx.hold),
        volume: state.masterFx.volume,
      },
      sampler: {
        params: state.sampleParams,
        solo: soloHolders.size > 0,
      },
    });
  }
```

`host.js:929-946` — `pulseNow` is the authoritative tick for boundaries guests can't guess (start/stop/bpm/join — note `reliable: true` from setSharedBpm); quarter-note live ticks ride volatile:

```js
  /** Authoritative pulse for boundaries guests can't guess (start/stop/bpm/join). */
  function pulseNow(reliable = false) {
    if (!state.peers.size) return;
    const at = transportAbsoluteStep();
    if (at < 0) return;
    socket.pulse(at, { reliable, running: Boolean(audio?.engine.transportRunning), bpm: state.bpm });
  }

  function paintNotePlayhead(drumStep) {
    const absolute = drumStep < 0 ? -1 : transportAbsoluteStep();
    const local = absolute < 0 || !state.noteSteps ? -1 : absolute % state.noteSteps;
    if (!el.notesSheet.hidden) setRollPlayhead(el.noteTape, local);
    // Live ticks ride once per quarter note (2 Hz at 120 bpm); guests
    // interpolate the 16ths in between. Reliable boundary ticks go through
    // pulseNow so a dropped volatile frame can't hold a stale step.
    if (state.peers.size && absolute >= 0 && absolute % 4 === 0) {
      socket.pulse(absolute, { running: audio.engine.transportRunning, bpm: state.bpm });
    }
  }
```

**Guest applies the snapshot.** `controller.js:650-654` + `1339-1345` — `paintGuestBpm` re-picks the chip; a state change also retunes the local 16th extrapolation:

```js
  function paintGuestBpm() {
    el.drumsSheet?.querySelectorAll('[data-bpm]').forEach((chip) => {
      chip.classList.toggle('is-picked', chip.dataset.bpm === String(state.bpm));
    });
  }
```

```js
    if (Number.isFinite(Number(payload?.bpm))) {
      const next = Math.min(200, Math.max(40, Number(payload.bpm)));
      if (next !== state.bpm) {
        state.bpm = next;
        syncGuestPulse(el.pad.classList.contains('is-pulsing'), guestStep ?? 0, { retune: true });
        paintGuestBpm();
      }
    }
```

## Audio side: who obeys the tempo

**Engine.** `engine.js:258-265` — clamps to [40, 200] and writes the Tone.Transport BPM; the stutter slice is re-fit through `masterFx.setBpm`:

```js
  setBpm(bpm) {
    this.#bpm = Math.min(200, Math.max(40, Number(bpm) || DEFAULT_BPM));
    if (this.#started) {
      this.#tone.getTransport().bpm.value = this.#bpm;
      this.#masterFx?.setBpm(this.#bpm);
    }
    return this.#bpm;
  }
```

**Master FX (stutter).** `effects.js:729-732, 804-807` — the captured slice length derives from `(60 / tempo) * beats`; a tempo change mid-hold re-captures at the new size:

```js
  const sliceLength = () => {
    const beats = REPEAT_BEATS[division] ?? 0.25;
    return Math.min(1.9, Math.max(0.03, (60 / tempo) * beats));
  };
  /* … */
    setBpm(next) {
      tempo = Math.min(200, Math.max(40, Number(next) || tempo));
      if (held) capture();
    },
```

**Sampler.** Tempo-locked pads (`scratch105` @105, `boombap` @90) keep `stretch = spec.bpm / sessionBpm`. `sampler.js:329-357`:

```js
  /** The stretch a bpm-tagged pad wants at the current session tempo. */
  #autoStretch(pad) {
    return pad.spec.bpm ? clampSampleStretch(pad.spec.bpm / this.#bpm) : 1;
  }

  /**
   * The session tempo changed: re-fit every bpm-tagged pad — their stretch
   * is locked to the tempo, edits cannot override it. Returns the ids whose
   * stretch moved, so the caller can repaint badges and push the new params
   * to guests. No #ensureLoad() here — setBpm also runs at startAudio,
   * before any intent to play; the stretch lands on params either way.
   */
  setBpm(bpm) {
    const next = Math.min(200, Math.max(40, Number(bpm) || 96));
    if (next === this.#bpm) return [];
    this.#bpm = next;
    const changed = [];
    for (const [id, pad] of this.#pads) {
      if (!pad.spec.bpm) continue;
      const stretch = this.#autoStretch(pad);
      if (stretch === pad.params.stretch) continue;
      pad.params.stretch = stretch;
      changed.push(id);
      for (const slot of pad.pool) {
        if (this.#slotActive(slot)) this.#applyVoiceParams(pad, slot);
      }
    }
    return changed;
  }
```

`host.js:1641-1649` — `syncSamplerBpm` folds those returned ids back into state and patches guests:

```js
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
```

**Drums.** The machine never reads `state.bpm` — its `Sequence('16n')` rides the shared transport. The only place tempo is read directly is the triplet-cell sub-slice inside the tick, `drums.js:749-760` (one 16th = `15/bpm` s):

```js
  #tick(time, step) {
    this.#currentStep = step;
    // One 16th in seconds without allocating a Tone.Time per tick.
    const slice = 15 / (this.#tone.getTransport().bpm.value || 120);
    for (const { id } of TRACKS) {
      const slot = this.#grid[id][step];
      if (!slot?.on) continue;
      const hits = slot.division === 3 ? 3 : 1;
      for (let i = 0; i < hits; i += 1) this.#hit(id, time + (slice * i) / hits);
    }
    this.#schedulePaint(step, time);
  }
```

The loop recorder's step size is the same formula — `synth.js:1290-1293`:

```js
  /** Length of one 16th note at the current tempo, in seconds. */
  get stepSeconds() {
    return 15 / (this.#tone.getTransport().bpm.value || 120);
  }
```

## Input hygiene: the slider/tap rules

Chips are quiet-touch targets — `quiet-touch.js:235-303` intercepts touchstart/touchend on `document` (capture phase). A tap within 12 px that lands on a `wantsClick` element fires `.click()` directly and swallows the trailing native click for 700 ms — otherwise a tap that closed a sheet would re-hit-test the button beneath it:

```js
  document.addEventListener(
    'touchstart',
    (event) => {
      let quiet = false;
      for (const touch of event.changedTouches) {
        if (!inJamScreen(touch.target)) continue;
        const range = rangeInJam(touch.target);
        if (range) {
          // No veto: a vetoed touchstart kills the whole gesture's scrolling,
          // so a finger that swipes down over a slider could never move the
          // page. The move handler vetoes only once a horizontal drag is
          // certain — vertical swipes pass through untouched.
          armRangeTouch(range, touch);
          continue;
        }
        const el = quietTarget(touch.target);
        if (!el) continue;
        if (keepsVeto(el)) quiet = true;
        pending.set(touch.identifier, { el, x: touch.clientX, y: touch.clientY });
      }
      if (quiet && event.cancelable) event.preventDefault();
    },
    { passive: false, capture: true },
  );

  document.addEventListener(
    'touchend',
    (event) => {
      for (const touch of event.changedTouches) {
        const armed = pending.get(touch.identifier);
        pending.delete(touch.identifier);
        if (!armed) continue;
        if (Math.hypot(touch.clientX - armed.x, touch.clientY - armed.y) > 12) continue;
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
    'click',
    (event) => {
      if (!event.isTrusted || !suppressClick) return;
      if (performance.now() - suppressAt > 700) return;
      const hit = event.target?.closest?.('[role="button"], [role="menuitem"], .chip, .step, .mix-flag');
      if (hit && (hit === suppressClick || suppressClick.contains(event.target))) {
        event.stopPropagation();
        event.preventDefault();
      }
    },
    true,
  );
```

## Takeaways

- Tempo is **host-owned**: three identical `data-group="bpm"` chip rows (host tempo panel, host drums sheet, guest drums sheet) all resolve to `setSharedBpm` — guest chips detour through `sendControl({bpm})`.
- One change fans out to: `state.bpm` → `engine.setBpm` (transport + stutter) → `sampler.setBpm` (tempo-locked stretches) → chip repaint → pulse retune → `publishHarmony` snapshot + `pulseNow(true)` reliable tick.
- Layout is CSS-driven: portrait orders chrome via `order`, ≥1024 px is a 2-col grid, landscape ≤560 px coarse-pointer hides the topbar entirely and JS grafts Play/Back into the play-bar.
- Loop note timing (recorder `stepSeconds`, drum triplet `slice`) derives from `15/bpm`, so a BPM change re-times every grid consumer through the single transport value.
