# research-v2 · 04 — Main UI chrome & the note-clearing UX

> The chrome every player sees: the play-bar strip (Play/Rec/undo/redo/
> clear), the collapsible tool sections, the instrument cards/carousel — and
> the tap-vs-hold clear grammar on top of it. Screenshots 05-08 show these
> rules rendered on real viewports.

## Markup — `index.html`

Host play-bar (index.html:137-147):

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
          <button id="btn-loop-clear" class="btn btn--ghost btn--icon" type="button" aria-label="Clear your loop — hold to clear all loops" title="Tap clears your loop. Hold clears all loops." disabled></button>
        </div>
```

Host tool sections — `#sec-instruments` (cards + Auto) and
`#sec-drums` (index.html:222-302). Cards repeat per instrument — the three
elided ones differ only in `data-card`/labels:

```html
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

<!-- ⋯ elided: organ / kalimba / synth cards — same markup as the Pad and Bass cards above — see index.html:255-281 ⋯ -->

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
```

Guest play-bar (index.html:471-481) and guest sections — the collapsed
`.inst-carousel` + `#sec-drums` (index.html:515-569):

```html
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
```

```html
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
```

## Styles — `style.css`

`.host-app` base grid (style.css:689-726):

```css
.host-app {
  min-height: 100%;
  height: auto;
  display: flex;
  flex-direction: column;
  overflow: visible;
}

.host-app > .topbar {
  order: 1;
}

.host-app > .play-bar {
  order: 3;
}

.host-app > .pad-stage {
  order: 4;
}

.host-tools > .tempo-panel {
  order: 2;
}

.host-tools > .tool-sec {
  order: 5;
}

.host-tools > #btn-master {
  order: 6;
}

.host-tools > .event-log {
  order: 7;
}

```

`.play-bar` block + the `is-arming` hold feedback + `chip-label`
hiding (style.css:916-1019):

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
.play-bar__modes[hidden] {
  display: none;
}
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
.play-bar .btn--icon .ico {
  margin: 0 auto;
}
.is-arming,
.is-arming--dup {
  position: relative;
  overflow: hidden;
}
.is-arming > *,
.is-arming--dup > * {
  position: relative;
  z-index: 1;
}
.is-arming::after,
.is-arming--dup::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  border-radius: inherit;
  pointer-events: none;
  transform: scale(0);
}
.play-bar .btn--icon.is-arming,
.btn--icon.is-arming {
  background: rgba(196, 81, 44, 0.28);
  border-color: #c4512c;
}
.is-arming::after {
  background: rgba(196, 81, 44, 0.6);
  animation: clear-arm 0.6s linear forwards;
}
@keyframes clear-arm {
  from { transform: scale(0); }
  to { transform: scale(1); }
}
.is-arming--dup {
  background: rgb(var(--sun-rgb) / 0.22);
  border-color: var(--sun);
}
.is-arming--dup::after {
  background: rgb(var(--sun-rgb) / 0.6);
  animation: dup-arm 0.6s linear forwards;
}
@keyframes dup-arm {
  from { transform: scale(0); }
  to { transform: scale(1); }
}
.play-bar .chip-label {
  font-size: 15px;
}
```

Phone ≤480 px play-bar + `.inst-carousel` (style.css:1020-1076):

```css
@media (max-width: 480px) {
  .play-bar {
    flex-wrap: wrap;
  }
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
  .play-bar .btn {
    font-size: 13px;
  }
  .play-bar .btn {
    padding-left: 6px;
    padding-right: 6px;
  }
}
.inst-carousel {
  display: flex;
  align-items: stretch;
  gap: 8px;
}
.inst-carousel__arrow {
  flex: 0 0 48px;
  min-width: 48px;
  min-height: 48px;
  padding: 0;
}
.inst-carousel__arrow .ico {
  margin: 0 auto;
}
.inst-carousel__name {
  flex: 1 1 auto;
  cursor: default;
}
.export-format .inst-carousel__name {
  cursor: pointer;
  justify-content: center;
}
```

Tool sections, instrument cards, mix flags (style.css:2889-3075):

```css
   the chevron flips on .is-open, bodies are plain scrollable areas. Heads
   are plain divs (not role=button) so touch scrolls can start on them. */
.tool-sec {
  min-width: 0;
}
.tool-sec__head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 52px;
  cursor: pointer;
  touch-action: pan-y;
}
.tool-sec__head:focus-visible {
  outline: 3px solid var(--ink);
  outline-offset: -3px;
  border-radius: 8px;
}
.tool-sec__title {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}
.tool-sec__value {
  min-width: 0;
  font-size: 17px;
  font-weight: 800;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tool-sec__chev {
  margin-left: auto;
  flex: 0 0 auto;
  width: 0;
  height: 0;
  border-left: 7px solid transparent;
  border-right: 7px solid transparent;
  border-top: 8px solid var(--ink);
  transition: transform 0.15s ease;
}
.tool-sec.is-open .tool-sec__chev {
  transform: rotate(180deg);
}
.tool-sec__body {
  display: none;
}
.tool-sec.is-open .tool-sec__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
}
.tool-sec__mini {
  display: none;
}
.tool-sec:not(.is-open) .tool-sec__mini {
  display: flex;
}
.tool-sec__edit {
  flex: 0 0 auto;
  min-height: 40px;
  padding: 4px 12px;
  font-size: 13px;
}
.inst-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 8px;
  min-width: 0;
}
.inst-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 8px;
  border: 3px solid var(--ink);
  border-radius: 16px;
  background: var(--bg-elevated);
  touch-action: pan-x pan-y;
}
.inst-card[data-card='pad'] { --inst: #2f8f55; }
.inst-card[data-card='bass'] { --inst: #c4512c; }
.inst-card[data-card='organ'] { --inst: #3d6f9a; }
.inst-card[data-card='kalimba'] { --inst: #e0a12e; }
.inst-card[data-card='synth'] { --inst: #6b4423; }
.inst-card.is-on {
  background: color-mix(in srgb, var(--inst, #e2b43a) 30%, var(--bg-elevated));
}
.inst-card__pick,
.inst-card__pick.is-on {
  width: 100%;
  min-height: 56px;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
.inst-card .chip.is-on.has-swatch::before {
  background: var(--chip, var(--sun));
}
.inst-card__mix {
  gap: 6px;
}
.inst-card__more {
  width: 100%;
  min-height: 48px;
  background: var(--bg-elevated);
}
.inst-card__auto {
  width: 100%;
  min-height: 40px;
  background: var(--bg-elevated);
}
.mix-flags {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
}
.mix-flag {
  min-height: 36px;
  border: 3px solid var(--ink);
  border-radius: 10px;
  background: var(--bg-elevated);
  color: var(--ink);
  font-weight: 800;
  font-size: 16px;
}
.mix-flag.is-on[data-mix='solo'] {
  background: #e0a12e;
  color: var(--on-accent);
}
.mix-flag.is-on[data-mix='mute'] {
  background: #c4512c;
  color: var(--text-on-color);
}
.fx-slider--master span {
  font-size: 20px;
}
.fx-slider--master input[type='range'] {
  height: 44px;
}
.master-repeat {
```

Desktop ≥1024 px host grid (style.css:1457-1525):

```css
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

/* ⋯ elided: pad-stage keeps its aspect box — tools column rules resume after — see style.css:1478-1513 ⋯ */

  .host-tools {
    display: flex;
    flex-direction: column;
    grid-column: 2;
    grid-row: 3;
    min-height: 0;
    overflow-y: auto;
    border-left: 1px solid var(--line);
    overscroll-behavior: contain;
  }
```

Landscape coarse-pointer host layout — the whole portrait topbar is
hidden and JS moves Play/Back into the play-bar (style.css:3622-3737):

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
    flex: 1 1 auto;
  }
  .pad-stage .host-pad {
    flex: 1 1 auto;
    min-height: 0;
    height: auto;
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
  .host-tools > :first-child {
    border-top: none;
  }
  .play-bar {
    gap: 4px;
    padding: 4px 6px 0;
  }
  .play-bar [data-action='back'],
  .play-bar #btn-transport,
  .play-bar #controller-transport,
  .play-bar #btn-loop,
  .play-bar #controller-loop,
  .play-bar #host-sample-edit,
  .play-bar #controller-sample-edit {

/* ⋯ elided: mode chips get the same 44 px square treatment — see style.css:3688-3705 ⋯ */

  .play-bar__modes .chip .chip-label,
  .play-bar #btn-transport .chip-label,
  .play-bar #controller-transport .chip-label,
  .play-bar #btn-loop .chip-label,
  .play-bar #controller-loop .chip-label,
  .play-bar #host-sample-edit .chip-label,
  .play-bar #controller-sample-edit .chip-label {
    display: none;
  }
  .host-app .inst-list,
  .screen--controller .inst-list {
    grid-template-columns: 1fr;
  }
  .tool-sec__edit {
    width: 40px;
    min-width: 40px;
    min-height: 40px;
    padding: 0;
  }
  .tool-sec__edit .chip-label {
    display: none;
  }
  .host-app .tempo-panel {
```

## Clear-UX machinery

`bindHoldTap` — the tap-vs-hold primitive both panels share
(quiet-touch.js:35-88):

```js
export function bindHoldTap(el, { ms = 600, onTap, onHold, arm = 'is-arming' } = {}) {
  let timer = 0;
  let held = false;
  let armed = '';
  const off = () => el.disabled || el.getAttribute('aria-disabled') === 'true';
  const disarm = () => {
    if (armed) {
      el.classList.remove(armed);
      armed = '';
    }
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  };
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || timer || off()) return;
    held = false;
    armed = typeof arm === 'function' ? arm() : arm;
    if (armed) el.classList.add(armed);
    timer = setTimeout(() => {
      timer = 0;
      held = true;
      disarm();
      onHold?.();
    }, ms);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) {
    el.addEventListener(type, disarm);
  }
  el.addEventListener('click', (event) => {
    if (held) {
      held = false;
      event.stopPropagation();
      return;
    }
    if (!off()) onTap?.(event);
  });
  return disarm;
}

function softenButtons(root) {
  for (const button of [...root.querySelectorAll('button')]) {
    const div = document.createElement('div');
    div.setAttribute('role', 'button');
    for (const attr of [...button.attributes]) {
      if (attr.name === 'type') continue;
      div.setAttribute(attr.name, attr.value);
    }
    if (button.disabled || button.hasAttribute('disabled')) div.setAttribute('aria-disabled', 'true');
    div.tabIndex = div.getAttribute('aria-disabled') === 'true' ? -1 : 0;
    while (button.firstChild) div.append(button.firstChild);
    button.replaceWith(div);
  }
}
```

Host clear grammar — tap = your loop, 600 ms hold = all loops,
pointerleave/cancel aborts (host.js:2033-2082). Both arms push an undo
snapshot first, so a clear is one Ctrl-Z away:

```js
  function clearOwnLoop() {
    if (!audio) return;
    const targets = snapshotOf(['host']);
    if (targets.some((target) => target.events?.length)) pushEdit('host', targets);
    recorderFor('host').clear();
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    log('your loop cleared', 'loop');
  }

  function clearAllLoops() {
    if (!audio) return;
    const targets = snapshotOf(audio.loops.keys());
    if (targets.some((target) => target.events?.length)) pushEdit('host', targets);
    for (const recorder of audio.loops.values()) recorder.clear();
    markAllLoopsDirty();
    refreshLoops();
    flushLoopPush();
    log('all loops cleared', 'loop');
  }

  let clearHold = null;
  const disarmClear = () => {
    el.loopClear.classList.remove('is-arming');
    if (!clearHold) return;
    clearTimeout(clearHold);
    clearHold = null;
  };
  el.loopClear.addEventListener('pointerdown', () => {
    if (!audio || clearHold) return;
    el.loopClear.classList.add('is-arming');
    clearHold = setTimeout(() => {
      clearHold = null;
      disarmClear();
      clearAllLoops();
    }, 600);
  });
  el.loopClear.addEventListener('pointerup', () => {
    if (!clearHold) {
      el.loopClear.classList.remove('is-arming');
      return;
    }
    disarmClear();
    clearOwnLoop();
  });
  for (const type of ['pointerleave', 'pointercancel']) {
```

Undo/redo pad preview — holding the history buttons paints the entries
they'd restore (host.js:623-640):

```js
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
```

"Clear inst" — host editor erase (host.js:2779-2792) and the sample-lane
erase mode (host.js:1678-1691):

```js
  el.noteClear.addEventListener('click', () => {
    if (!audio) return;
    const recorder = recorderFor('host');
    const instrument = rollInstrument() === SAMPLER_INSTRUMENT ? SAMPLER_INSTRUMENT : normalizeInstrument(state.instrument);
    if (!recorder?.notes().some((note) => storedInstrument(note.instrument) === instrument)) return;
    rememberEdit('host', ['host']);
    recorder.clearInstrument(instrument);
    markLoopDirty('host');
    refreshLoops();
    flushLoopPush();
    log(`cleared ${instrument} from your loop`, 'loop');
  });
```

```js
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
```

Guest clear intake — the same grammar enforced server-of-truth side;
guest taps scope 'mine', holds clear all (host.js:3505-3538):

```js
      markLoopDirty(data.peerId);
      refreshLoops();
      flushLoopPush();
      log(`${data.name ?? 'guest'} loop paused, ${recorder.length} events`, 'loop');
    }
    if (data.loop === 'clear') {
      if (data.fromEditor || data.scope === 'mine') {
        const instrument = data.fromEditor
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
      log(`${data.name ?? 'guest'} cleared ${data.scope === 'mine' ? 'their loop' : data.fromEditor ? `${data.instrument || 'notes'} in their loop` : 'all loops'}`, 'loop');
    }
```

Guest side — aria labels, `fireGuestClear`, the 600 ms arm
(controller.js:1671-1712) and editor "clear inst" send
(controller.js:1751-1754):

```js
    el.loopClear.setAttribute('aria-label', 'Clear your loop — hold to clear all loops');
    el.loopClear.title = 'Tap clears your loop. Hold clears all loops.';
  }

  function fireGuestClear(scope) {
    if (!state.audioReady) return;
    state.marks = scope === 'mine' ? state.marks.filter((mark) => mark.owner !== state.peerId) : [];
    syncPadMarks();
    if (!el.notesSheet.hidden) paintGuestNotes();
    socket.sendControl(scope === 'mine' ? { loop: 'clear', scope: 'mine' } : { loop: 'clear' });
  }

  let guestClearHold = null;
  const disarmGuestClear = () => {
    el.loopClear.classList.remove('is-arming');
    if (!guestClearHold) return;
    clearTimeout(guestClearHold);
    guestClearHold = null;
  };
  el.loopClear.addEventListener('pointerdown', () => {
    if (!state.audioReady || guestClearHold) return;
    el.loopClear.classList.add('is-arming');
    guestClearHold = setTimeout(() => {
      guestClearHold = null;
      disarmGuestClear();
      fireGuestClear('all');
    }, 600);
  });
  el.loopClear.addEventListener('pointerup', () => {
    if (!guestClearHold) {
      el.loopClear.classList.remove('is-arming');
      return;
    }
    disarmGuestClear();
    fireGuestClear('mine');
  });
  for (const type of ['pointerleave', 'pointercancel']) {
    el.loopClear.addEventListener(type, disarmGuestClear);
  }
```

```js
  el.noteClear.addEventListener('click', () => {
    if (!state.audioReady) return;
    socket.sendControl({ loop: 'clear', fromEditor: true, instrument: rollInstrument() });
  });
```

Recorder erase API — `clearInstrument`/`clearSample` keep the rest of
the loop (synth.js:2482-2510):

```js
  clearInstrument(instrument) {
    const id = storedInstrument(instrument);
    this.#dropped = this.#dropped.filter((event) => storedInstrument(event.instrument) !== id);
    const voiceIds = new Set(
      this.#events.filter((event) => storedInstrument(event.instrument) === id).map((event) => event.voiceId),
    );
    if (!voiceIds.size) return 0;
    for (const voiceId of voiceIds) this.removeNote(voiceId);
    return voiceIds.size;
  }

  clearSample(sample) {
    const id = String(sample ?? '');
    this.#openHits.delete(id);
    this.#dropped = this.#dropped.filter(
      (event) => !(storedInstrument(event.instrument) === SAMPLER_INSTRUMENT && event.sample === id),
    );
    const voiceIds = new Set(
      this.#events
        .filter((event) => storedInstrument(event.instrument) === SAMPLER_INSTRUMENT && event.sample === id)
        .map((event) => event.voiceId),
    );
    if (!voiceIds.size) return 0;
    for (const voiceId of voiceIds) this.removeNote(voiceId);
    return voiceIds.size;
  }
```

Auto-collapse — coarse pointers (or ≤700 px) start the tool sections
folded; screenshots 06/08 show the result (host.js:3796-3812,
controller.js:1814-1827):

```js
  paintInstrumentMini();
  paintSecValues();
  if (matchMedia('(pointer: coarse), (max-width: 700px)').matches) {
    el.secInstruments?.classList.remove('is-open');
    el.secInstruments?.querySelector('.tool-sec__head')?.setAttribute('aria-expanded', 'false');
  }
  paintMixFlags();
  syncModeChrome();
  setPeers();
  requestAnimationFrame(() => renderer.resize());

```

```js
  if (matchMedia('(pointer: coarse), (max-width: 700px)').matches) {
    el.secInstruments?.classList.remove('is-open');
    el.secInstruments?.querySelector('.tool-sec__head')?.setAttribute('aria-expanded', 'false');
  }
  renderGuestDrumPresets();
  paintGuestDrumEditRows();
  paintGuestBpm();
  markScrollEdges(document.querySelector('.controller-foot'), 'y');
  markPageEdges();

```
