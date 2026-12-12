# Part 8: UI widgets and styling (`src/ui/*`, `style.css`)


Reusable widgets + the full stylesheet (~4k lines).

- `touch-pad.js` — `TouchPad` (pointer capture, multi-touch) +
  `TouchPadRenderer` (canvas: column highlight, chord zones, recorded-note
  dots; lite mode bakes dots into an offscreen layer, 1.5× DPR cap).
- `note-roll.js` — the Notes editor overlay: piano-roll grid over the loop,
  marquee select, drag-move/resize, two-axis pinch zoom (stepPx × rowPx),
  custom vertical-scrollbar overlay whose thumb edges resize rows.
- `drum-grid.js`, `sample-grid.js` — pattern grid + sampler pad grid.
- `quiet-touch.js` — hold/tap gesture helpers used by recorder controls.
- `scroll-edges.js`, `install-share.js`, `icons.js`, `help.js` —
  edge-drag scrolling, PWA install/QR, icon set, help overlay.
- `style.css` — dark theme, large touch targets, sheet/overlays, roll
  chrome. Notable: custom properties for theme, heavy `position: sticky`
  use in the roll, backdrop blur on overlays.

Optimization surface: canvas invalidation strategy, DOM size of the roll at
64 steps × many rows, sticky/blur paint cost, icon rendering path.



## `src/ui/touch-pad.js` — 621 lines

```js
/**
 * XY touch pad — guest devices (and the host monitor, in read-only mode).
 * Pointer Events only, so a mouse, a pen and up to N fingers behave the same.
 * Coordinates are normalised: x ∈ [0,1] left→right, y ∈ [0,1] bottom→top.
 */

import { CHORD_ZONE_EDGES } from '../audio/synth.js';
import { FX_PAD_DIVISIONS } from '../audio/effects.js';

/** 30 Hz is the cap: finer than the ear or the eye needs, far cheaper than 60. */
const THROTTLE_MS = 33;

/** Below this the move is inaudible and invisible, so it never leaves the device. */
const MIN_DELTA = 0.002;

export class TouchPad {
  #element;
  #handlers;
  #throttleMs;
  #lastSent = new Map();
  #lastPoint = new Map();
  #pendingPoint = new Map();
  #pendingTimer = new Map();
  #lastDirection = new Map();
  #locked = false;
  /** @type {Map<number, { x: number, y: number }>} */
  #pointers = new Map();
  #bound = {};

  constructor(element, { onStart, onMove, onEnd, throttleMs = THROTTLE_MS, locked = false } = {}) {
    if (!element) throw new Error('TouchPad needs a DOM element');
    this.#element = element;
    this.#handlers = { onStart, onMove, onEnd };
    this.#throttleMs = throttleMs;
    this.#locked = Boolean(locked);
    this.#element.classList.toggle('is-locked', this.#locked);
    this.#element.style.touchAction = 'none';

    this.#bound.down = (event) => this.#onDown(event);
    this.#bound.move = (event) => this.#onMove(event);
    this.#bound.up = (event) => this.#onUp(event);
    this.#bound.menu = (event) => event.preventDefault();
    this.#bound.touch = (event) => {
      if (event.cancelable) event.preventDefault();
    };

    this.#element.addEventListener('pointerdown', this.#bound.down);
    this.#element.addEventListener('pointermove', this.#bound.move);
    this.#element.addEventListener('pointerup', this.#bound.up);
    this.#element.addEventListener('pointercancel', this.#bound.up);
    this.#element.addEventListener('lostpointercapture', this.#bound.up);
    this.#element.addEventListener('touchstart', this.#bound.touch, { passive: false });
    this.#element.addEventListener('contextmenu', this.#bound.menu);
    this.#element.addEventListener('selectstart', this.#bound.menu);
  }

  get activePointers() {
    return this.#pointers;
  }

  get locked() {
    return this.#locked;
  }

  /** While the engine is cold, fingers must not start notes. */
  setLocked(locked) {
    const next = Boolean(locked);
    if (next === this.#locked) return;
    this.#locked = next;
    this.#element.classList.toggle('is-locked', next);
    if (!next) return;
    for (const pointerId of [...this.#pointers.keys()]) {
      const point = this.#pointers.get(pointerId);
      this.#forget(pointerId);
      this.#handlers.onEnd?.({ id: String(pointerId), ...point, type: 'up' });
    }
  }

  toNormalised(event) {
    const rect = this.#element.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = 1 - (event.clientY - rect.top) / rect.height;
    return {
      x: Math.min(1, Math.max(0, x)),
      y: Math.min(1, Math.max(0, y)),
      pressure: event.pressure > 0 ? event.pressure : 0.5,
    };
  }

  #direction(pointerId, point) {
    const previous = this.#lastPoint.get(pointerId);
    if (!previous || Math.abs(point.y - previous.y) < 0.01) {
      return this.#lastDirection.get(pointerId) ?? 'down';
    }
    const direction = point.y > previous.y ? 'up' : 'down';
    this.#lastDirection.set(pointerId, direction);
    return direction;
  }

  #onDown(event) {
    event.preventDefault();
    if (this.#locked) return;
    // A pointer that is not active (synthetic events, already released) throws
    // and would drop the note. Capture is an optimisation, not the gesture.
    try {
      this.#element.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
    const point = { ...this.toNormalised(event), direction: 'down' };
    this.#pointers.set(event.pointerId, point);
    this.#lastSent.set(event.pointerId, performance.now());
    this.#lastPoint.set(event.pointerId, point);
    this.#lastDirection.set(event.pointerId, 'down');
    this.#handlers.onStart?.({ id: String(event.pointerId), ...point, type: 'down' });
  }

  #onMove(event) {
    if (!this.#pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = this.toNormalised(event);
    this.#pointers.set(event.pointerId, point);
    if (!this.#hasMoved(event.pointerId, point)) return;

    const waited = performance.now() - (this.#lastSent.get(event.pointerId) ?? 0);
    if (waited >= this.#throttleMs) {
      this.#emitMove(event.pointerId, point);
      return;
    }
    // Keep the freshest position and release it when the window closes, so a
    // finger that stops mid-gesture still lands on its real note.
    this.#pendingPoint.set(event.pointerId, point);
    if (this.#pendingTimer.has(event.pointerId)) return;
    const timer = setTimeout(() => {
      this.#pendingTimer.delete(event.pointerId);
      const pending = this.#pendingPoint.get(event.pointerId);
      this.#pendingPoint.delete(event.pointerId);
      if (pending && this.#pointers.has(event.pointerId)) this.#emitMove(event.pointerId, pending);
    }, this.#throttleMs - waited);
    this.#pendingTimer.set(event.pointerId, timer);
  }

  #hasMoved(pointerId, point) {
    const previous = this.#lastPoint.get(pointerId);
    if (!previous) return true;
    return Math.abs(previous.x - point.x) >= MIN_DELTA || Math.abs(previous.y - point.y) >= MIN_DELTA;
  }

  #emitMove(pointerId, point) {
    const payload = { ...point, direction: this.#direction(pointerId, point) };
    this.#lastSent.set(pointerId, performance.now());
    this.#lastPoint.set(pointerId, payload);
    this.#pointers.set(pointerId, payload);
    this.#handlers.onMove?.({ id: String(pointerId), ...payload, type: 'move' });
  }

  #onUp(event) {
    if (!this.#pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = this.#pointers.get(event.pointerId);
    this.#forget(event.pointerId);
    try {
      this.#element.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
    this.#handlers.onEnd?.({ id: String(event.pointerId), ...point, type: 'up' });
  }

  #forget(pointerId) {
    clearTimeout(this.#pendingTimer.get(pointerId));
    this.#pointers.delete(pointerId);
    this.#lastSent.delete(pointerId);
    this.#lastPoint.delete(pointerId);
    this.#lastDirection.delete(pointerId);
    this.#pendingPoint.delete(pointerId);
    this.#pendingTimer.delete(pointerId);
  }

  /** The finger is gone. Do not keep a note held for a pointer that left the page. */
  releaseHeld() {
    for (const pointerId of [...this.#pointers.keys()]) {
      const point = this.#pointers.get(pointerId);
      this.#forget(pointerId);
      try {
        this.#element.releasePointerCapture?.(pointerId);
      } catch {
        // The pointer was already gone.
      }
      this.#handlers.onEnd?.({ id: String(pointerId), ...point, type: 'up' });
    }
  }

  destroy() {
    this.#element.removeEventListener('pointerdown', this.#bound.down);
    this.#element.removeEventListener('pointermove', this.#bound.move);
    this.#element.removeEventListener('pointerup', this.#bound.up);
    this.#element.removeEventListener('pointercancel', this.#bound.up);
    this.#element.removeEventListener('lostpointercapture', this.#bound.up);
    this.#element.removeEventListener('touchstart', this.#bound.touch);
    this.#element.removeEventListener('contextmenu', this.#bound.menu);
    this.#element.removeEventListener('selectstart', this.#bound.menu);
    for (const pointerId of [...this.#pointers.keys()]) {
      const point = this.#pointers.get(pointerId);
      this.#forget(pointerId);
      this.#handlers.onEnd?.({ id: String(pointerId), ...point, type: 'up' });
    }
  }
}

const GLOW_RADIUS = 64;
const RESIZE_DEBOUNCE_MS = 150;

/**
 * Draws live finger positions plus the note grid on a canvas overlay.
 * Strictly event-driven: a frame is requested only when a point actually
 * changes, and a still finger costs nothing. The glow and the grid are
 * pre-rendered once, so a frame is a couple of `drawImage` calls.
 */
export class TouchPadRenderer {
  #canvas;
  #ctx;
  #points = new Map();
  #marks = [];
  #litStep = -1;
  #previewDegrees = null;
  #columns;
  #mode = 'single';
  #frame = null;
  #glow = null;
  #grid = null;
  #size = { width: 0, height: 0 };
  #resizeTimer = null;
  #onResize;
  /** Cap on devicePixelRatio — lite paints fewer pixels per frame. 0/∞ = native. */
  #maxRatio;
  /** Lite: flat finger dot, baked note layer, ~30 fps paint cap. */
  #lite;
  #marksLayer = null;
  #paintTimer = null;
  #lastPaint = 0;

  constructor(canvas, { columns = 12, maxRatio = 0, lite = false } = {}) {
    this.#canvas = canvas;
    // NB: no desynchronized hint — on mobile GPUs the low-latency path can
    // render the overlay opaque black instead of compositing it.
    this.#ctx = canvas.getContext('2d');
    this.#columns = columns;
    this.#lite = Boolean(lite);
    this.#maxRatio = Number(maxRatio) > 0 ? Number(maxRatio) : Infinity;
    if (!this.#lite) this.#buildGlow();
    this.resize();
    this.#onResize = () => {
      clearTimeout(this.#resizeTimer);
      this.#resizeTimer = setTimeout(() => this.resize(), RESIZE_DEBOUNCE_MS);
    };
    window.addEventListener('resize', this.#onResize);
    window.addEventListener('orientationchange', this.#onResize);
  }

  setColumns(columns) {
    this.#columns = columns;
    this.#buildGrid();
    this.#schedule();
  }

  /**
   * 'single' draws scale columns, 'chords' adds the Y zone borders the DOM
   * labels describe, 'fx' swaps the grid for stutter zones + a filter shade.
   */
  setMode(mode) {
    const next = mode === 'chords' || mode === 'fx' ? mode : 'single';
    if (next === this.#mode) return;
    this.#mode = next;
    this.#buildGrid();
    this.#schedule();
  }

  #ratio() {
    return Math.min(window.devicePixelRatio || 1, this.#maxRatio);
  }

  resize() {
    const ratio = this.#ratio();
    const rect = this.#canvas.getBoundingClientRect();
    this.#size = { width: rect.width, height: rect.height };
    this.#canvas.width = Math.max(1, Math.floor(rect.width * ratio));
    this.#canvas.height = Math.max(1, Math.floor(rect.height * ratio));
    this.#ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.#buildGrid();
    this.#buildMarksLayer();
    this.#schedule();
  }

  update(id, point) {
    if (point) this.#points.set(id, { x: point.x, y: point.y });
    else this.#points.delete(id);
    this.#schedule();
  }

  /** The guest learns the host's lite flag from host:state, post-construction. */
  setLite(lite) {
    const next = Boolean(lite);
    if (next === this.#lite) return;
    this.#lite = next;
    if (!next && !this.#glow) this.#buildGlow();
    this.#buildMarksLayer();
    this.#schedule();
  }

  /** Recorded-note dots. One frame, no polling loop. */
  setMarks(marks) {
    this.#marks = Array.isArray(marks) ? marks : [];
    this.#buildMarksLayer();
    this.#schedule();
  }

  /** The loop step sounding right now; -1 parks every recorded mark unlit. */
  setLitStep(step) {
    const next = Number.isFinite(Number(step)) ? Math.round(Number(step)) : -1;
    if (next === this.#litStep) return;
    this.#litStep = next;
    if (this.#marks.length) this.#schedule();
  }

  /** Columns an undo/redo would touch — ringed while the button is held. */
  setUndoPreview(degrees) {
    this.#previewDegrees = degrees?.size ? degrees : null;
    this.#schedule();
  }

  clear() {
    if (!this.#points.size) return;
    this.#points.clear();
    this.#schedule();
  }

  destroy() {
    window.removeEventListener('resize', this.#onResize);
    window.removeEventListener('orientationchange', this.#onResize);
    clearTimeout(this.#resizeTimer);
    clearTimeout(this.#paintTimer);
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = null;
    this.#points.clear();
    this.#marks = [];
  }

  #buildGlow() {
    const size = GLOW_RADIUS * 2;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createRadialGradient(GLOW_RADIUS, GLOW_RADIUS, 2, GLOW_RADIUS, GLOW_RADIUS, GLOW_RADIUS);
    gradient.addColorStop(0, 'rgba(242, 193, 75, 0.95)');
    gradient.addColorStop(1, 'rgba(242, 193, 75, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#fff6e4';
    ctx.strokeStyle = '#1c140c';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(GLOW_RADIUS, GLOW_RADIUS, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    this.#glow = canvas;
  }

  #buildGrid() {
    const { width, height } = this.#size;
    if (width < 1 || height < 1) return;
    const ratio = this.#ratio();
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (this.#mode === 'fx') {
      this.#paintFxGrid(ctx, width, height);
      this.#grid = canvas;
      return;
    }
    ctx.strokeStyle = 'rgba(214, 205, 176, 0.16)';
    ctx.lineWidth = 1;
    for (let i = 1; i < this.#columns; i += 1) {
      const x = (width / this.#columns) * i;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    if (this.#mode === 'chords') {
      ctx.strokeStyle = 'rgba(214, 205, 176, 0.34)';
      ctx.lineWidth = 2;
      for (const edge of CHORD_ZONE_EDGES) {
        const y = (1 - edge) * height;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
    }
    this.#grid = canvas;
  }

  /**
   * FX mode: X picks the stutter division — the left zone is filter-only,
   * then slice lines pack tighter towards the right. Y is bipolar around the
   * mid line: above it the highpass thins the lows (lighter shade), below it
   * the lowpass closes the highs (darker shade). Labels sit in the canvas.
   */
  #paintFxGrid(ctx, width, height) {
    const mid = height / 2;
    const topShade = ctx.createLinearGradient(0, 0, 0, mid);
    topShade.addColorStop(0, 'rgba(255, 250, 235, 0.32)');
    topShade.addColorStop(1, 'rgba(255, 250, 235, 0)');
    ctx.fillStyle = topShade;
    ctx.fillRect(0, 0, width, mid);
    const bottomShade = ctx.createLinearGradient(0, mid, 0, height);
    bottomShade.addColorStop(0, 'rgba(28, 20, 12, 0)');
    bottomShade.addColorStop(1, 'rgba(28, 20, 12, 0.22)');
    ctx.fillStyle = bottomShade;
    ctx.fillRect(0, mid, width, height - mid);

    // The neutral line: a finger resting on the middle applies no filter.
    ctx.strokeStyle = 'rgba(214, 205, 176, 0.55)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(width, mid);
    ctx.stroke();
    ctx.setLineDash([]);

    const zones = FX_PAD_DIVISIONS.length;
    const zoneWidth = width / zones;
    for (let z = 0; z < zones; z += 1) {
      const left = zoneWidth * z;
      if (z > 0) {
        ctx.strokeStyle = 'rgba(214, 205, 176, 0.5)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(left, 0);
        ctx.lineTo(left, height);
        ctx.stroke();
      }
      // Zone 0 has no slices — it is the filter-only lane. The rest get
      // 1, 2, 4, 8 slices: the right edge reads as the fastest cut.
      const slices = z === 0 ? 0 : 2 ** (z - 1);
      ctx.strokeStyle = 'rgba(214, 205, 176, 0.16)';
      ctx.lineWidth = 1;
      for (let i = 1; i < slices; i += 1) {
        const x = left + (zoneWidth / slices) * i;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(214, 205, 176, 0.78)';
      ctx.font = '800 16px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = z === 0 ? '—' : `1/${FX_PAD_DIVISIONS[z].replace('n', '')}`;
      ctx.fillText(label, left + zoneWidth / 2, height - 62);
    }

    ctx.fillStyle = 'rgba(214, 205, 176, 0.5)';
    ctx.font = '700 11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('low cut', width - 10, 16);
    ctx.fillText('open', width - 10, mid - 6);
    ctx.fillText('high cut', width - 10, height - 14);
  }

  /**
   * Lite bakes the note dots into an offscreen canvas: a busy loop used to
   * cost a stroke+fill per dot on every repaint, now it is one blit.
   * Rebuilt only when the marks or the size change; halos stay dynamic.
   */
  #buildMarksLayer() {
    this.#marksLayer = null;
    const { width, height } = this.#size;
    if (!this.#lite || width < 1 || height < 1 || !this.#marks.length) return;
    const ratio = this.#ratio();
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    for (const mark of this.#marks) {
      const x = mark.x * width;
      const y = (1 - mark.y) * height;
      ctx.beginPath();
      ctx.arc(x, y, mark.radius, 0, Math.PI * 2);
      ctx.fillStyle = mark.color || '#e2b43a';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(28, 20, 12, 0.85)';
      ctx.stroke();
    }
    this.#marksLayer = canvas;
  }

  #schedule() {
    if (this.#frame || this.#paintTimer) return;
    /** Lite caps repaints near 30 fps: during a slide + playing loop the
     * update, lit-step and marks events can otherwise burst past 60. */
    const wait = this.#lite ? 30 - (performance.now() - this.#lastPaint) : 0;
    if (wait > 2) {
      this.#paintTimer = setTimeout(() => {
        this.#paintTimer = null;
        this.#schedule();
      }, wait);
      return;
    }
    this.#frame = requestAnimationFrame(() => {
      this.#frame = null;
      this.#lastPaint = performance.now();
      this.#draw();
    });
  }

  #draw() {
    const { width, height } = this.#size;
    const ctx = this.#ctx;
    ctx.clearRect(0, 0, width, height);
    if (this.#grid) ctx.drawImage(this.#grid, 0, 0, width, height);

    // The strip the finger plays: its scale column, plus the chord zone it
    // sits in when the pad is in chords mode. FX fingers light their stutter
    // zone and shade the filtered-away half — dark below for the lowpass,
    // light above for the highpass.
    const columnWidth = width / this.#columns;
    const zoneBounds = [0, ...CHORD_ZONE_EDGES, 1];
    for (const point of this.#points.values()) {
      if (this.#mode === 'fx') {
        const zones = FX_PAD_DIVISIONS.length;
        const zone = Math.min(zones - 1, Math.max(0, Math.floor(point.x * zones)));
        ctx.fillStyle = 'rgba(242, 193, 75, 0.24)';
        ctx.fillRect(zone * (width / zones), 0, width / zones, height);
        const fingerY = (1 - point.y) * height;
        if (fingerY > height / 2) {
          ctx.fillStyle = 'rgba(28, 20, 12, 0.14)';
          ctx.fillRect(0, fingerY, width, height - fingerY);
        } else {
          ctx.fillStyle = 'rgba(255, 250, 235, 0.35)';
          ctx.fillRect(0, 0, width, fingerY);
        }
        continue;
      }
      if (this.#mode === 'chords') {
        let zone = 0;
        while (zone < CHORD_ZONE_EDGES.length && point.y >= CHORD_ZONE_EDGES[zone]) zone += 1;
        const top = (1 - zoneBounds[zone + 1]) * height;
        const bottom = (1 - zoneBounds[zone]) * height;
        ctx.fillStyle = 'rgba(90, 150, 104, 0.18)';
        ctx.fillRect(0, top, width, bottom - top);
      }
      const column = Math.min(this.#columns - 1, Math.max(0, Math.floor(point.x * this.#columns)));
      ctx.fillStyle = 'rgba(242, 193, 75, 0.24)';
      ctx.fillRect(column * columnWidth, 0, columnWidth, height);
    }

    if (this.#marksLayer) ctx.drawImage(this.#marksLayer, 0, 0, width, height);
    for (const mark of this.#marks) {
      const x = mark.x * width;
      const y = (1 - mark.y) * height;
      const lit = this.#litStep;
      // One dot per column: any of its note spans sounding lights the halo.
      const sounding = lit >= 0 && (mark.ranges || []).some(({ s, e }) =>
        e > s ? lit >= s && lit < e : lit >= s || lit < e);
      if (sounding) {
        ctx.beginPath();
        ctx.arc(x, y, mark.radius + 9, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(242, 193, 75, 0.3)';
        ctx.fill();
      }
      // In lite the base dots are baked into #marksLayer above.
      if (!this.#marksLayer) {
        ctx.beginPath();
        ctx.arc(x, y, mark.radius, 0, Math.PI * 2);
        ctx.fillStyle = mark.color || '#e2b43a';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(28, 20, 12, 0.85)';
        ctx.stroke();
      }
      if (this.#previewDegrees?.has(mark.degree) && mark.radius) {
        ctx.beginPath();
        ctx.setLineDash([4, 4]);
        ctx.arc(x, y, mark.radius + 7, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(242, 193, 75, 0.9)';
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    for (const point of this.#points.values()) {
      const x = point.x * width;
      const y = (1 - point.y) * height;
      if (this.#lite) {
        // Flat dot + small halo: far less fill-rate than the gradient sprite.
        ctx.beginPath();
        ctx.arc(x, y, 15, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(242, 193, 75, 0.4)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.fillStyle = '#fff6e4';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#1c140c';
        ctx.stroke();
      } else {
        ctx.drawImage(this.#glow, x - GLOW_RADIUS, y - GLOW_RADIUS);
      }
    }
  }
}
```


## `src/ui/note-roll.js` — 1163 lines

```js
import { midiToName } from '../audio/synth.js';
import { sampleMode } from '../audio/sampler.js';
import { markScrollEdges } from './scroll-edges.js';
import { pressable } from './quiet-touch.js';

export const ROLL_STEP_PX = 36;

function stepSize(scrollEl) {
  const px = Number(scrollEl?.__stepPx);
  return px >= 6 ? px : ROLL_STEP_PX;
}
const ROW_PX = 28;
const ROW_MIN = 10;
const ROW_MAX = 64;

/** Row height — variable like stepPx: pinch and the scrollbar grips set it. */
function rowSize(scrollEl) {
  const px = Number(scrollEl?.__rowPx);
  return px >= ROW_MIN && px <= ROW_MAX ? px : ROW_PX;
}
const RULER_PX = 26;
const KEY_PX = 42;
const OCTAVE = 12;

/**
 * Notes editor: time runs left to right, pitch runs top to bottom.
 * A finger dragging empty space along time scrolls the tape.
 * A short tap on an empty in-scale cell places one note, silently.
 * A short tap on a note deletes that one note, unless select and move is on.
 * Only the left-hand keys preview a pitch, and that preview writes nothing.
 * Pitches outside the current scale are dimmed and do not accept new notes.
 * A drag moves one note. The whole selection moves only while select and move is on.
 * Notes owned by other players render dashed and edit like any other note.
 * An empty-space drag draws a selection marquee in that mode — mouse or touch.
 * A strip or resize drag near the sheet edge auto-scrolls it into view.
 * The playhead is a div, not a frame loop.
 */
export function renderNoteRoll(scrollEl, { notes, steps, pitchesFor, colorFor, onDelete, onMove, onMoveGroup, onResize, onResizeGroup, onPlace, onAudition, onZoom, onZoomY, onSelection, inScale, focusMidi, instrument, selectMode, stepPx: requestedStep, rowPx: requestedRow, owner, lanes }) {
  const laneMode = Array.isArray(lanes) && lanes.length > 0;
  const stepPx = Math.max(6, Number(requestedStep) || Number(scrollEl.__stepPx) || ROLL_STEP_PX);
  scrollEl.__stepPx = stepPx;
  const rowPx = Math.max(ROW_MIN, Math.min(ROW_MAX, Number(requestedRow) || Number(scrollEl.__rowPx) || ROW_PX));
  scrollEl.__rowPx = rowPx;
  const previousLeft = scrollEl.scrollLeft;
  const previousTop = scrollEl.scrollTop;
  const previousMidis = scrollEl.__midis;
  let anchorMidi = null;
  let anchorDelta = 0;
  if (previousMidis?.length) {
    const approx = Math.round((previousTop - RULER_PX) / rowPx);
    const index = Math.max(0, Math.min(previousMidis.length - 1, approx));
    anchorMidi = previousMidis[index];
    anchorDelta = previousTop - (RULER_PX + index * rowPx);
  }
  const safeSteps = Math.max(16, steps);
  // Lane mode (sampler hits): rows are the pad lanes top→bottom, no pitch
  // grid. Row index doubles as the stored "midi" so a vertical drag moves a
  // hit between lanes with the same math as a pitch drag.
  const rows = laneMode ? lanes.map((_, index) => index) : buildRows(notes, pitchesFor, focusMidi);
  const rowOf = new Map(rows.map((midi, index) => [midi, index]));

  const selectionKey = instrument || '';
  if (scrollEl.__selectionKey !== selectionKey) {
    scrollEl.__selected = new Set();
    scrollEl.__selectionKey = selectionKey;
  }
  if (!scrollEl.__selected) scrollEl.__selected = new Set();
  scrollEl.__place = onPlace || null;
  scrollEl.__onDelete = onDelete || null;
  scrollEl.__onMove = onMove || null;
  scrollEl.__onMoveGroup = onMoveGroup || onMove || null;
  scrollEl.__onResizeGroup = onResizeGroup || null;
  scrollEl.__onSelection = onSelection || null;
  scrollEl.__inScale = laneMode ? null : inScale || null;
  scrollEl.__instrument = selectionKey;
  scrollEl.__selectMode = Boolean(selectMode);
  scrollEl.__midis = rows;
  scrollEl.__lanes = laneMode ? lanes : null;
  scrollEl.__steps = safeSteps;
  scrollEl.__onZoom = onZoom || null;
  scrollEl.__onZoomY = onZoomY || null;
  bindPan(scrollEl);
  bindVscroll(scrollEl);

  /* Rows, steps, zoom, instrument, owner and the scale mask make the frame.
     A recording burst changes none of them — only the strips — so patch
     those in place and keep keys, beats, scroll position and playhead. */
  const frame = [
    rows.join(','),
    safeSteps,
    stepPx,
    rowPx,
    selectionKey,
    owner || '',
    inScale ? rows.map((midi) => (inScale(midi) ? '1' : '0')).join('') : '-',
  ].join('|');
  const liveGrid = scrollEl.__frame === frame ? scrollEl.querySelector('.roll__grid') : null;
  if (liveGrid) {
    patchRollNotes(liveGrid, scrollEl, notes, { steps: safeSteps, pitchesFor, colorFor, onResize, owner });
    markScrollEdges(scrollEl, 'both');
    scrollEl.__onSelection?.(scrollEl.__selected);
    return { notes: notes.length, steps: safeSteps };
  }
  scrollEl.__frame = frame;

  const sheet = document.createElement('div');
  sheet.className = 'roll__sheet';
  sheet.style.width = `${KEY_PX + safeSteps * stepPx}px`;
  sheet.style.height = `${RULER_PX + Math.max(1, rows.length) * rowPx}px`;
  sheet.style.gridTemplateColumns = `${KEY_PX}px ${safeSteps * stepPx}px`;
  sheet.style.gridTemplateRows = `${RULER_PX}px ${Math.max(1, rows.length) * rowPx}px`;

  const corner = document.createElement('div');
  corner.className = 'roll__corner';

  const ruler = document.createElement('div');
  ruler.className = 'roll__ruler';
  const bars = Math.ceil(safeSteps / 16);
  const barPx = 16 * stepPx;
  for (let bar = 0; bar < bars; bar += 1) {
    const label = document.createElement('span');
    label.className = 'roll__bar';
    label.textContent = String(bar + 1);
    label.style.left = `${bar * barPx}px`;
    label.style.width = `${barPx}px`;
    ruler.append(label);
  }

  const keys = document.createElement('div');
  keys.className = 'roll__keys';
  for (let index = 0; index < rows.length; index += 1) {
    const midi = rows[index];
    const key = document.createElement('div');
    key.className = 'roll__key';
    if (laneMode) {
      key.classList.add('roll__key--lane');
      key.textContent = lanes[midi]?.label || '';
    } else {
      if (midi % 12 === 0) key.classList.add('is-c');
      else if ([1, 3, 6, 8, 10].includes(midi % 12)) key.classList.add('is-sharp');
      key.textContent = midiToName(midi);
      if (inScale && !inScale(midi)) key.classList.add('is-blocked');
    }
    key.dataset.midi = String(midi);
    key.style.top = `${index * rowPx}px`;
    key.style.height = `${rowPx}px`;
    if (laneMode) {
      const lane = lanes[midi];
      bindAudition(key, midi, lane ? (info) => onAudition?.({ ...info, lane: lane.id }) : null);
    } else {
      bindAudition(key, midi, onAudition);
    }
    keys.append(key);
  }

  const grid = document.createElement('div');
  grid.className = 'roll__grid';
  grid.style.height = `${rows.length * rowPx}px`;

  for (let index = 0; index < rows.length; index += 1) {
    const shade = document.createElement('div');
    const blocked = !laneMode && Boolean(inScale && !inScale(rows[index]));
    shade.className = blocked ? 'roll__row is-blocked' : 'roll__row';
    shade.style.top = `${index * rowPx}px`;
    shade.style.height = `${rowPx}px`;
    shade.dataset.midi = String(rows[index]);
    shade.setAttribute('aria-hidden', 'true');
    grid.append(shade);
  }

  for (let step = 0; step <= safeSteps; step += 4) {
    const isBar = step % 16 === 0;
    if (step === safeSteps && !isBar) continue;
    const mark = document.createElement('div');
    mark.className = isBar ? 'roll__beat roll__beat--bar' : 'roll__beat';
    mark.dataset.step = String(step);
    mark.style.left = `${step * stepPx}px`;
    mark.setAttribute('aria-hidden', 'true');
    grid.append(mark);
  }

  const emptyText = laneMode ? 'Tap a cell to place a hit' : 'Tap a cell to place a note';
  if (!notes.length) {
    const empty = document.createElement('p');
    empty.className = 'roll__empty';
    empty.textContent = emptyText;
    grid.append(empty);
  }

  for (const note of notes) {
    const duration = noteDuration(note, safeSteps);
    for (const place of stripPlacements(scrollEl, note, pitchesFor, rowOf)) {
      grid.append(
        makeStrip(scrollEl, note, place.midi, place.row, duration, { steps: safeSteps, stepPx, rowPx, colorFor, onResize, owner }),
      );
    }
  }

  const playhead = document.createElement('div');
  playhead.className = 'roll__playhead';
  playhead.hidden = true;
  const marquee = document.createElement('div');
  marquee.className = 'roll__marquee';
  marquee.hidden = true;
  grid.append(playhead, marquee);
  orderStrips(grid, scrollEl);

  keys.style.height = `${rows.length * rowPx}px`;
  sheet.append(corner, ruler, keys, grid);
  // The scrollbar overlay is a zero-size grid item at the sheet's top-right —
  // sticky top/right pins it to the scrollport corner at any scroll offset.
  if (scrollEl.__vscroll) sheet.append(scrollEl.__vscroll);
  scrollEl.replaceChildren(sheet);
  scrollEl.scrollLeft = previousLeft;
  if (anchorMidi != null && rowOf.has(anchorMidi)) {
    scrollEl.scrollTop = Math.max(0, RULER_PX + rowOf.get(anchorMidi) * rowPx + anchorDelta);
  } else {
    scrollEl.scrollTop = previousTop;
  }
  markScrollEdges(scrollEl, 'both');
  scrollEl.__paintVscroll?.();
  scrollEl.__onSelection?.(scrollEl.__selected);
  return { notes: notes.length, steps: safeSteps };
}

/**
 * Paint order IS the z-order (all strips share one z-index): strips that
 * start on the same step stack longest-first so a short note never hides
 * under a longer neighbour, and same-length ties put the viewed
 * instrument's strips on top.
 */
function orderStrips(grid, scrollEl) {
  const own = scrollEl.__instrument;
  const strips = [...grid.querySelectorAll('.roll__note')];
  strips.sort((a, b) => {
    const stepA = Number(a.dataset.step);
    const stepB = Number(b.dataset.step);
    if (stepA !== stepB) return stepA - stepB;
    const durA = Number(a.dataset.duration) || 1;
    const durB = Number(b.dataset.duration) || 1;
    if (durA !== durB) return durB - durA;
    return Number(a.dataset.instrument === own) - Number(b.dataset.instrument === own);
  });
  for (const strip of strips) grid.append(strip);
}

/** Everything one strip paints — an identical signature keeps the element. */
function stripSignature(note, midi, row, duration, colorFor, owner) {
  const remote = Boolean(note.owner && owner && note.owner !== owner);
  return [note.step, midi, row, duration, note.instrument || '', remote ? 1 : 0, colorFor(note)].join('|');
}

/**
 * Where one note lands as strips. Pitch mode resolves notes to midi rows;
 * lane mode parks every sampler hit on its pad's row — hits of other
 * instruments are invisible in the sampler view and vice versa.
 */
function stripPlacements(scrollEl, note, pitchesFor, rowOf) {
  const lanes = scrollEl.__lanes;
  if (lanes) {
    if (note.instrument !== 'sampler') return [];
    const row = lanes.findIndex((lane) => lane.id === note.sample);
    return row >= 0 ? [{ row, midi: row }] : [];
  }
  const placements = [];
  for (const midi of pitchesFor(note) || []) {
    const row = rowOf.get(Math.round(midi));
    if (row != null) placements.push({ row, midi: Math.round(midi) });
  }
  return placements;
}

/** One note strip: geometry, colors and the drag/resize bindings for a row. */
function makeStrip(scrollEl, note, midi, row, duration, { steps, stepPx, rowPx = ROW_PX, colorFor, onResize, owner }) {
  const lanes = scrollEl.__lanes;
  const lane = lanes ? lanes[midi] : null;
  const strip = pressable('roll__note');
  strip.dataset.voice = note.voiceId;
  strip.dataset.step = String(note.step);
  strip.dataset.midi = String(midi);
  strip.dataset.duration = String(duration);
  strip.dataset.instrument = note.instrument || '';
  strip.dataset.owner = note.owner || '';
  if (note.owner && owner && note.owner !== owner) strip.classList.add('is-remote');
  if (scrollEl.__selected?.has(note.voiceId)) strip.classList.add('is-selected');
  const width = Math.max(stepPx - 2, duration * stepPx - 2);
  strip.style.left = `${note.step * stepPx + 1}px`;
  strip.style.width = `${width}px`;
  strip.style.top = `${row * rowPx + 3}px`;
  strip.style.height = `${Math.max(6, rowPx - 6)}px`;
  strip.style.background = colorFor(note);
  strip.textContent = lane ? lane.label : midiToName(midi);
  if (rowPx < 20) strip.classList.add('is-tiny');
  strip.setAttribute(
    'aria-label',
    lane ? `${lane.label} hit, delete or drag` : `${midiToName(midi)}, delete, move, or drag the right edge`,
  );
  // One-shot hits are fixed at one step; gate pads stretch like notes.
  if (!lane || sampleMode(lane.id) === 'gate') {
    const grip = document.createElement('span');
    grip.className = 'roll__resize';
    grip.setAttribute('aria-hidden', 'true');
    grip.style.width = `${Math.min(22, Math.max(8, Math.round(width * 0.3)))}px`;
    strip.append(grip);
    bindResize(grip, strip, note, duration, steps, onResize);
  }
  bindStrip(strip, scrollEl, steps);
  strip.__sig = stripSignature(note, midi, row, duration, colorFor, owner);
  return strip;
}

/**
 * Intact frame, new notes: sync the strips with the note list instead of a
 * rebuild. Keyed by voice+midi — a strip whose signature is unchanged keeps
 * its element and pointer bindings, a changed note swaps in a fresh strip,
 * a gone note's strip is removed.
 */
function patchRollNotes(grid, scrollEl, notes, { steps, pitchesFor, colorFor, onResize, owner }) {
  const stepPx = stepSize(scrollEl);
  const rowPx = rowSize(scrollEl);
  const rowOf = new Map((scrollEl.__midis || []).map((midi, index) => [midi, index]));
  const wanted = new Map();
  for (const note of notes) {
    const duration = noteDuration(note, steps);
    for (const place of stripPlacements(scrollEl, note, pitchesFor, rowOf)) {
      wanted.set(`${note.voiceId}@${place.midi}`, { note, midi: place.midi, row: place.row, duration });
    }
  }
  const kept = new Map();
  for (const strip of grid.querySelectorAll('.roll__note')) {
    const key = `${strip.dataset.voice}@${strip.dataset.midi}`;
    if (!wanted.has(key) || kept.has(key)) strip.remove();
    else kept.set(key, strip);
  }
  for (const [key, item] of wanted) {
    const strip = kept.get(key);
    const sig = stripSignature(item.note, item.midi, item.row, item.duration, colorFor, owner);
    if (strip && strip.__sig === sig) {
      strip.classList.toggle('is-selected', Boolean(scrollEl.__selected?.has(item.note.voiceId)));
      continue;
    }
    const next = makeStrip(scrollEl, item.note, item.midi, item.row, item.duration, {
      steps,
      stepPx,
      rowPx,
      colorFor,
      onResize,
      owner,
    });
    if (strip) strip.replaceWith(next);
    else grid.append(next);
  }
  const empty = grid.querySelector('.roll__empty');
  if (wanted.size && empty) empty.remove();
  else if (!wanted.size && !empty) {
    const hint = document.createElement('p');
    hint.className = 'roll__empty';
    hint.textContent = scrollEl.__lanes ? 'Tap a cell to place a hit' : 'Tap a cell to place a note';
    grid.append(hint);
  }
  orderStrips(grid, scrollEl);
}

/** Put one pitch row in the middle of the roll. Used when Notes opens. */
export function scrollRollToMidi(scrollEl, midi) {
  const midis = scrollEl.__midis || [];
  const wanted = Math.round(Number(midi));
  const view = scrollEl.clientHeight;
  if (!midis.length || !Number.isFinite(wanted) || !view) return false;
  let index = midis.indexOf(wanted);
  if (index < 0) {
    index = midis.reduce(
      (best, value, i) => (Math.abs(value - wanted) < Math.abs(midis[best] - wanted) ? i : best),
      0,
    );
  }
  const rowPx = rowSize(scrollEl);
  const usable = Math.max(rowPx, view - RULER_PX);
  const rowTop = RULER_PX + index * rowPx;
  const max = Math.max(0, scrollEl.scrollHeight - view);
  const target = rowTop - RULER_PX - (usable - rowPx) / 2;
  scrollEl.scrollTop = Math.min(max, Math.max(0, target));
  return true;
}

/** Turn group selection on or off. Off clears the lit notes. */
export function setRollSelectMode(scrollEl, on) {
  if (!scrollEl) return;
  scrollEl.__selectMode = Boolean(on);
  if (on) return;
  scrollEl.__selected = new Set();
  scrollEl.querySelectorAll('.roll__note.is-selected').forEach((item) => item.classList.remove('is-selected'));
  scrollEl.__onSelection?.(scrollEl.__selected);
}

/** The currently selected voiceIds — for duplicate and toolbar state. */
export function rollSelection(scrollEl) {
  return new Set(scrollEl?.__selected ?? []);
}

/** Replace the selection — a duplicate lights its fresh copies, not the source. */
export function selectRollNotes(scrollEl, voiceIds) {
  if (!scrollEl) return;
  scrollEl.__selected = new Set(voiceIds || []);
  paintSelection(scrollEl);
}

/** Ring the notes an undo/redo press would touch; null clears the preview. */
export function setRollUndoPreview(scrollEl, voiceIds) {
  if (!scrollEl) return;
  const set = voiceIds?.size ? voiceIds : null;
  scrollEl.querySelectorAll('.roll__note').forEach((item) => {
    const base = String(item.dataset.voice || '').split('@@')[0];
    item.classList.toggle('is-undo-preview', Boolean(set?.has(item.dataset.voice) || set?.has(base)));
  });
}

export function setRollPlayhead(scrollEl, step) {
  const head = scrollEl.querySelector('.roll__playhead');
  if (!head) return;
  if (!(step >= 0)) {
    head.hidden = true;
    return;
  }
  head.hidden = false;
  head.style.transform = `translateX(${step * stepSize(scrollEl)}px) translateX(-50%)`;
}

function noteDuration(note, steps) {
  let duration = (note.endStep ?? note.step + 1) - note.step;
  if (duration <= 0) duration += steps;
  return Math.max(1, Math.min(steps, duration));
}

function buildRows(notes, pitchesFor, focusMidi) {
  const placed = [];
  for (const note of notes) {
    for (const midi of pitchesFor(note) || []) {
      if (Number.isFinite(midi)) placed.push(Math.round(midi));
    }
  }
  const focus = Number.isFinite(Number(focusMidi)) ? Math.round(Number(focusMidi)) : null;
  let min;
  let max;
  if (placed.length) {
    min = Math.min(...placed);
    max = Math.max(...placed);
  } else if (focus != null) {
    min = focus;
    max = focus + OCTAVE - 1;
  } else {
    min = 48;
    max = 59;
  }
  if (focus != null) {
    min = Math.min(min, focus);
    max = Math.max(max, focus + OCTAVE - 1);
  }
  let lo = Math.max(0, min - OCTAVE);
  let hi = Math.min(127, max + OCTAVE);
  if (placed.length) {
    lo = Math.min(lo, Math.min(...placed));
    hi = Math.max(hi, Math.max(...placed));
  }
  if (focus != null) {
    lo = Math.min(lo, focus);
    hi = Math.max(hi, Math.min(127, focus + OCTAVE - 1));
  }
  const rows = [];
  for (let midi = hi; midi >= lo; midi -= 1) rows.push(midi);
  return rows;
}

/**
 * Grid gestures: one finger (or a mouse drag) on empty space pans both axes;
 * two fingers pinch-zoom the step width while the midpoint stays put and
 * moving both fingers together pans as well. Ctrl/Cmd+wheel zooms at the
 * cursor, Shift+wheel slides sideways. A tap is still a write.
 */
function bindPan(scrollEl) {
  if (scrollEl.dataset.pan === '1') return;
  scrollEl.dataset.pan = '1';
  let drag = null;
  let pinch = null;
  let pinchEndedAt = 0;
  const pointers = new Map();

  /* Every finger counts even on strips, keys and the ruler — those swallow
     the pointerdown on its way back up, so tracking runs in capture phase. */
  scrollEl.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0) return;
      if (event.target.closest?.('.roll__vscroll')) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size !== 2 || pinch) return;
      const [a, b] = [...pointers.values()];
      const rect = scrollEl.getBoundingClientRect();
      pinch = {
        dx0: Math.max(24, Math.abs(a.x - b.x)),
        dy0: Math.max(24, Math.abs(a.y - b.y)),
        step0: stepSize(scrollEl),
        row0: rowSize(scrollEl),
        anchorX: scrollEl.scrollLeft + (a.x + b.x) / 2 - rect.left - KEY_PX,
        anchorY: scrollEl.scrollTop + (a.y + b.y) / 2 - rect.top - RULER_PX,
        raf: 0,
      };
      scrollEl.__pinching = true;
      scrollEl.__pinchStamp = performance.now();
      drag = null;
      /* Strips capture their pointer for note drags; a pinch rebuilds the
         sheet mid-gesture, which would leave that capture on a detached
         node and starve the tracker. Hand both fingers back to the roll. */
      for (const el of scrollEl.querySelectorAll('.roll__note, .roll__resize')) {
        for (const id of pointers.keys()) {
          try {
            el.releasePointerCapture(id);
          } catch {
            // That pointer was never captured here.
          }
        }
      }
    },
    { capture: true },
  );

  const applyPinch = () => {
    if (!pinch) return;
    pinch.raf = 0;
    const [a, b] = [...pointers.values()];
    if (!a || !b) return;
    const rect = scrollEl.getBoundingClientRect();
    // Separate axes: horizontal spread sizes the steps, vertical sizes the
    // rows — a tall pinch squashes the grid without touching its width.
    const spreadX = Math.abs(a.x - b.x);
    const spreadY = Math.abs(a.y - b.y);
    // A gesture that only moves one axis must leave the other alone — a
    // sideways pinch still returns a near-zero vertical ratio.
    const appliedX =
      Math.abs(spreadX - pinch.dx0) > 12
        ? (scrollEl.__onZoom?.(pinch.step0 * Math.max(0.2, Math.min(6, spreadX / pinch.dx0))) ?? pinch.step0)
        : pinch.step0;
    const appliedY =
      Math.abs(spreadY - pinch.dy0) > 12
        ? (scrollEl.__onZoomY?.(pinch.row0 * Math.max(0.2, Math.min(6, spreadY / pinch.dy0))) ?? pinch.row0)
        : pinch.row0;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    scrollEl.scrollLeft = Math.max(0, KEY_PX + pinch.anchorX * (appliedX / pinch.step0) - (midX - rect.left));
    scrollEl.scrollTop = Math.max(0, RULER_PX + pinch.anchorY * (appliedY / pinch.row0) - (midY - rect.top));
  };

  scrollEl.addEventListener('pointerdown', (event) => {
    if (pinch || event.button !== 0) return;
    if (event.target.closest('.roll__note, .roll__keys, .roll__vscroll')) return;
    const grid = scrollEl.querySelector('.roll__grid');
    const local = gridPoint(grid, event);
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      panned: false,
      mouse: event.pointerType === 'mouse',
      local,
    };
    try {
      scrollEl.setPointerCapture(event.pointerId);
    } catch {
      // Capture can fail if the pointer already ended.
    }
  });
  scrollEl.addEventListener(
    'pointermove',
    (event) => {
      const point = pointers.get(event.pointerId);
      if (point) {
        point.x = event.clientX;
        point.y = event.clientY;
      }
      if (pinch) {
        event.preventDefault();
        if (!pinch.raf) pinch.raf = requestAnimationFrame(applyPinch);
        return;
      }
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      // Select mode turns the empty-space drag into a marquee on mouse AND
      // touch — panning is still on two fingers and the scrollbars.
      if (scrollEl.__selectMode) {
        const grid = scrollEl.querySelector('.roll__grid');
        drag.mx = event.clientX;
        drag.my = event.clientY;
        if (!drag.scroller) {
          drag.scroller = edgeScroller(scrollEl, () => {
            const g = scrollEl.querySelector('.roll__grid');
            if (g && drag?.local) paintMarquee(g, drag.local, gridPoint(g, { clientX: drag.mx, clientY: drag.my }));
          });
        }
        drag.scroller.update(event.clientX, event.clientY);
        paintMarquee(grid, drag.local, gridPoint(grid, event));
        event.preventDefault();
        return;
      }
      if (!drag.panned && Math.hypot(dx, dy) < 8) return;
      drag.panned = true;
      event.preventDefault();
      scrollEl.scrollLeft -= event.clientX - drag.lastX;
      const before = scrollEl.scrollTop;
      scrollEl.scrollTop -= event.clientY - drag.lastY;
      const rest = drag.lastY - event.clientY - (scrollEl.scrollTop - before);
      const card = scrollEl.closest('.fx-sheet__card');
      if (rest && card) card.scrollTop += rest;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
    },
    { passive: false },
  );
  const end = (event) => {
    pointers.delete(event.pointerId);
    if (pinch) {
      if (pinch.raf) cancelAnimationFrame(pinch.raf);
      applyPinch();
      pinch = null;
      scrollEl.__pinching = false;
      scrollEl.__pinchStamp = performance.now();
      pinchEndedAt = performance.now();
      // A finger still on the glass keeps panning instead of tapping.
      const remaining = [...pointers.entries()][0];
      if (remaining) {
        const [id, point] = remaining;
        drag = {
          id,
          x: point.x,
          y: point.y,
          lastX: point.x,
          lastY: point.y,
          panned: true,
          mouse: false,
          local: null,
        };
      }
      return;
    }
    if (!drag || event.pointerId !== drag.id) return;
    const moved = Math.hypot(event.clientX - drag.x, event.clientY - drag.y);
    const local = drag.local;
    const panned = drag.panned;
    drag.scroller?.stop();
    drag = null;
    const grid = scrollEl.querySelector('.roll__grid');
    const marquee = grid?.querySelector('.roll__marquee');
    if (marquee) marquee.hidden = true;
    if (scrollEl.__selectMode && moved > 6 && grid && local) {
      const now = gridPoint(grid, event);
      const rect = boxBetween(local, now);
      const ids = [];
      grid.querySelectorAll('.roll__note').forEach((strip) => {
        if (strip.dataset.instrument !== scrollEl.__instrument) return;
        if (intersects(noteBox(strip), rect)) ids.push(strip.dataset.voice);
      });
      setSelected(scrollEl, ids);
      return;
    }
    if (event.type === 'pointercancel' || panned || moved > 10) return;
    if (performance.now() - pinchEndedAt < 350) return;
    if (scrollEl.__selectMode) {
      setSelected(scrollEl, []);
      return;
    }
    const place = scrollEl.__place;
    const midis = scrollEl.__midis || [];
    const steps = scrollEl.__steps || 16;
    if (!place || !grid || !midis.length) return;
    const point = gridPoint(grid, event);
    if (point.y < 0 || point.y > grid.clientHeight || point.x < 0) return;
    const step = Math.max(0, Math.min(steps - 1, Math.floor(point.x / stepSize(scrollEl))));
    const row = Math.max(0, Math.min(midis.length - 1, Math.floor(point.y / rowSize(scrollEl))));
    const midi = midis[row];
    if (!Number.isFinite(midi)) return;
    if (scrollEl.__inScale && !scrollEl.__inScale(midi)) return;
    place({ step, midi, lane: scrollEl.__lanes?.[row]?.id });
  };
  /* Finger releases must be heard even past the roll's edge — a pointerup
     that lands outside never bubbles here, and a leaked pointer would
     resurrect the pinch on the next touch. */
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  scrollEl.addEventListener(
    'wheel',
    (event) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const before = stepSize(scrollEl);
        const rect = scrollEl.getBoundingClientRect();
        const anchorX = scrollEl.scrollLeft + event.clientX - rect.left - KEY_PX;
        const wanted = before * (event.deltaY < 0 ? 1.15 : 1 / 1.15);
        const applied = scrollEl.__onZoom?.(wanted) ?? wanted;
        scrollEl.scrollLeft = Math.max(0, KEY_PX + anchorX * (applied / before) - (event.clientX - rect.left));
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        scrollEl.scrollLeft += event.deltaY || event.deltaX;
      }
    },
    { passive: false },
  );
}

function bindResize(grip, strip, note, duration, steps, onResize) {
  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    const rollEl = grip.closest('.roll');
    const startedAt = performance.now();
    const swallowed = () => rollEl && (rollEl.__pinching || (rollEl.__pinchStamp || 0) > startedAt);
    try {
      grip.setPointerCapture?.(event.pointerId);
    } catch {
      // Capture is optional. The drag still listens on the window.
    }
    // With a group selected, the grip drags every selected strip by the same
    // step delta — one gesture, one undo entry.
    const members = () => {
      const selected = rollEl?.__selected;
      if (!rollEl?.__selectMode || !selected?.has(strip.dataset.voice) || selected.size < 2) return [strip];
      return [...rollEl.querySelectorAll('.roll__note')].filter(
        (item) => selected.has(item.dataset.voice) && item.dataset.instrument === rollEl.__instrument,
      );
    };
    const startX = event.clientX;
    const startLeft = rollEl ? rollEl.scrollLeft : 0;
    let lastX = startX;
    const scroller = edgeScroller(rollEl, () => applyWidth({ clientX: lastX }));
    let dragged = false;
    let nextDuration = duration;
    const applyWidth = (point) => {
      const dx = point.clientX - startX + (rollEl ? rollEl.scrollLeft - startLeft : 0);
      const stepPx = stepSize(grip.closest('.roll'));
      nextDuration = Math.max(1, Math.min(steps - 1, duration + Math.round(dx / stepPx)));
      const delta = nextDuration - duration;
      for (const item of members()) {
        const base = Number(item.dataset.duration) || 1;
        const next = Math.max(1, Math.min(steps - 1, base + delta));
        item.style.width = `${Math.max(stepPx - 2, next * stepPx - 2)}px`;
      }
    };
    const move = (ev) => {
      if (ev.pointerId !== event.pointerId || swallowed()) return;
      const dx = ev.clientX - startX + (rollEl ? rollEl.scrollLeft - startLeft : 0);
      if (!dragged && Math.abs(dx) < 6) return;
      dragged = true;
      ev.preventDefault();
      lastX = ev.clientX;
      scroller.update(ev.clientX, ev.clientY);
      applyWidth(ev);
    };
    const up = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      scroller.stop();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (swallowed() || !dragged) return;
      const delta = nextDuration - duration;
      const group = members();
      if (group.length > 1 && delta) {
        const changes = [];
        for (const item of group) {
          const base = Number(item.dataset.duration) || 1;
          const next = Math.max(1, Math.min(steps - 1, base + delta));
          if (next !== base) changes.push({ voiceId: item.dataset.voice, duration: next });
        }
        if (changes.length) {
          if (rollEl?.__onResizeGroup) rollEl.__onResizeGroup(changes);
          else for (const change of changes) onResize?.(change.voiceId, { duration: change.duration });
          return;
        }
      }
      // A rejected group drag leaves no repaint — put the widths back.
      const stepPx = stepSize(rollEl);
      for (const item of group) {
        const base = Number(item.dataset.duration) || 1;
        item.style.width = `${Math.max(stepPx - 2, base * stepPx - 2)}px`;
      }
      if (group.length === 1 && nextDuration !== duration) onResize?.(note.voiceId, { duration: nextDuration });
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

/**
 * Drag near the sheet edge scrolls it — the destination stays in view while
 * the pointer creeps past the visible strip. Velocity grows as the pointer
 * sinks into a ~28 px edge band; stops when the gesture ends.
 */
function edgeScroller(scrollEl, onScroll) {
  const EDGE = 28;
  const MAX = 14;
  if (!scrollEl) return { update() {}, stop() {} };
  let raf = 0;
  let x = 0;
  let y = 0;
  const tick = () => {
    raf = 0;
    const rect = scrollEl.getBoundingClientRect();
    const vx =
      x < rect.left + EDGE
        ? (-MAX * (rect.left + EDGE - x)) / EDGE
        : x > rect.right - EDGE
          ? (MAX * (x - rect.right + EDGE)) / EDGE
          : 0;
    const vy =
      y < rect.top + EDGE
        ? (-MAX * (rect.top + EDGE - y)) / EDGE
        : y > rect.bottom - EDGE
          ? (MAX * (y - rect.bottom + EDGE)) / EDGE
          : 0;
    if (vx) scrollEl.scrollLeft += vx;
    if (vy) scrollEl.scrollTop += vy;
    if (vx || vy) {
      onScroll?.();
      raf = requestAnimationFrame(tick);
    }
  };
  return {
    update(px, py) {
      x = px;
      y = py;
      if (!raf) raf = requestAnimationFrame(tick);
    },
    stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}

function midiAtEvent(scrollEl, event) {
  const grid = scrollEl.querySelector('.roll__grid');
  const midis = scrollEl.__midis || [];
  if (!grid || !midis.length) return null;
  const rect = grid.getBoundingClientRect();
  const localY = event.clientY - rect.top;
  if (localY < 0 || localY > rect.height) return null;
  const row = Math.max(0, Math.min(midis.length - 1, Math.floor(localY / rowSize(scrollEl))));
  const midi = midis[row];
  return Number.isFinite(midi) ? midi : null;
}

function bindAudition(el, midi, onAudition) {
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      el.setPointerCapture?.(event.pointerId);
    } catch {
      // Capture can fail if the pointer already ended.
    }
    onAudition?.({ down: true, midi, pointerId: event.pointerId });
    const end = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      onAudition?.({ down: false, midi, pointerId: event.pointerId });
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    // If pointer capture fails, a release outside the strip would never reach it.
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
  const quiet = (event) => event.preventDefault();
  el.addEventListener('contextmenu', quiet);
  el.addEventListener('selectstart', quiet);
}

function bindStrip(strip, scrollEl, steps) {
  strip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('.roll__resize')) return;
    if (strip.dataset.instrument !== scrollEl.__instrument) return;
    event.stopPropagation();
    event.preventDefault();
    try {
      strip.setPointerCapture?.(event.pointerId);
    } catch {
      // A pointer that is already gone should still be able to drag the strip.
    }
    const voice = strip.dataset.voice;
    const shift = event.shiftKey;
    const selectMode = Boolean(scrollEl.__selectMode);
    if (!scrollEl.__selected) scrollEl.__selected = new Set();
    if (selectMode && shift) {
      scrollEl.__selected.add(voice);
      paintSelection(scrollEl);
    }
    const startedAt = performance.now();
    const swallowed = () => scrollEl.__pinching || (scrollEl.__pinchStamp || 0) > startedAt;
    const startX = event.clientX;
    const startY = event.clientY;
    // Auto-scroll adds the scrolled distance to the gesture delta so the
    // strip stays glued to a pointer that never moved.
    const startLeft = scrollEl.scrollLeft;
    const startTop = scrollEl.scrollTop;
    let lastX = startX;
    let lastY = startY;
    const scroller = edgeScroller(scrollEl, () => apply({ clientX: lastX, clientY: lastY }));
    let dragged = false;
    const apply = (point) => {
      const dx = point.clientX - startX + (scrollEl.scrollLeft - startLeft);
      const dy = point.clientY - startY + (scrollEl.scrollTop - startTop);
      const stepPx = stepSize(scrollEl);
      const deltaStep = Math.round(dx / stepPx);
      const rowPx = rowSize(scrollEl);
      // Row indices grow downward; pitch midis shrink. Lane strips store the
      // row index as their "midi", so the sign flips between the two modes.
      const deltaRow = Math.round(dy / rowPx);
      const deltaMidi = scrollEl.__lanes ? deltaRow : -deltaRow;
      const shift = `translate(${deltaStep * stepPx}px, ${deltaRow * rowPx}px)`;
      if (!selectMode) {
        strip.style.transform = shift;
        return;
      }
      if (!scrollEl.__selected.has(voice)) return;
      scrollEl.querySelectorAll('.roll__note').forEach((item) => {
        item.style.transform = scrollEl.__selected.has(item.dataset.voice) ? shift : '';
      });
    };
    const move = (ev) => {
      if (ev.pointerId !== event.pointerId || swallowed()) return;
      const dx = ev.clientX - startX + (scrollEl.scrollLeft - startLeft);
      const dy = ev.clientY - startY + (scrollEl.scrollTop - startTop);
      if (!dragged && Math.hypot(dx, dy) < 8) return;
      if (!dragged && selectMode && !scrollEl.__selected.has(voice)) setSelected(scrollEl, [voice]);
      dragged = true;
      ev.preventDefault();
      lastX = ev.clientX;
      lastY = ev.clientY;
      scroller.update(lastX, lastY);
      apply(ev);
    };
    const up = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      scroller.stop();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      const dx = ev.clientX - startX + (scrollEl.scrollLeft - startLeft);
      const dy = ev.clientY - startY + (scrollEl.scrollTop - startTop);
      if (ev.type === 'pointercancel' || !dragged || swallowed()) {
        scrollEl.querySelectorAll('.roll__note').forEach((item) => {
          item.style.transform = '';
        });
        if (ev.type === 'pointercancel' || swallowed()) return;
        if (selectMode) {
          if (scrollEl.__selected.has(voice)) scrollEl.__selected.delete(voice);
          else scrollEl.__selected.add(voice);
          paintSelection(scrollEl);
          return;
        }
        scrollEl.__onDelete?.(voice);
        return;
      }
      const stepPx = stepSize(scrollEl);
      const deltaStep = Math.round(dx / stepPx);
      const deltaRow = Math.round(dy / rowSize(scrollEl));
      const deltaMidi = scrollEl.__lanes ? deltaRow : -deltaRow;
      const grid = scrollEl.querySelector('.roll__grid');
      const members = selectMode
        ? [...grid.querySelectorAll('.roll__note')].filter((item) => scrollEl.__selected.has(item.dataset.voice))
        : [strip];
      const changes = [];
      let ok = deltaStep !== 0 || deltaMidi !== 0;
      const rows = scrollEl.__midis || [];
      for (const item of members) {
        const step = Number(item.dataset.step);
        const midi = Number(item.dataset.midi);
        const duration = Number(item.dataset.duration) || 1;
        const nextStep = step + deltaStep;
        const nextMidi = midi + deltaMidi;
        // A strip may hang over the loop edge — reject only a drag that
        // leaves it completely outside the grid.
        if (nextStep + duration <= 0 || nextStep >= steps) ok = false;
        if (!rows.includes(nextMidi)) ok = false;
        if (scrollEl.__inScale && !scrollEl.__inScale(nextMidi)) ok = false;
        changes.push({
          voiceId: item.dataset.voice,
          step: nextStep,
          midi: nextMidi,
          lane: scrollEl.__lanes?.[nextMidi]?.id,
        });
      }
      members.forEach((item) => {
        item.style.transform = '';
      });
      if (!ok) return;
      scrollEl.__onMoveGroup?.(changes);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

function gridPoint(grid, event) {
  const rect = grid.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function boxBetween(a, b) {
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  return { left, top, right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

function noteBox(strip) {
  const left = parseFloat(strip.style.left) || 0;
  const top = parseFloat(strip.style.top) || 0;
  const width = parseFloat(strip.style.width) || stepSize(strip.closest('.roll'));
  const height = parseFloat(strip.style.height) || rowSize(strip.closest('.roll')) - 6;
  return { left, top, right: left + width, bottom: top + height };
}

function intersects(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function paintMarquee(grid, start, now) {
  const box = grid?.querySelector('.roll__marquee');
  if (!box) return;
  const rect = boxBetween(start, now);
  box.hidden = false;
  box.style.left = `${rect.left}px`;
  box.style.top = `${rect.top}px`;
  box.style.width = `${rect.right - rect.left}px`;
  box.style.height = `${rect.bottom - rect.top}px`;
}

function paintSelection(scrollEl) {
  const selected = scrollEl.__selected || new Set();
  scrollEl.querySelectorAll('.roll__note').forEach((item) => {
    item.classList.toggle('is-selected', selected.has(item.dataset.voice));
  });
  scrollEl.__onSelection?.(selected);
}

function setSelected(scrollEl, ids) {
  scrollEl.__selected = new Set(ids);
  paintSelection(scrollEl);
}

/**
 * A real scrollbar stand-in pinned to the tape's right edge. The thumb
 * keeps the native proportions — dragging its TOP or BOTTOM edge stretches
 * it, which is exactly "more of the tape must fit", so rows shrink or
 * grow. The middle drags the scroll like a native thumb; a track click
 * page-jumps. On touch devices the pinch does the same job.
 */
function bindVscroll(scrollEl) {
  if (scrollEl.__vscroll) return;
  const rail = document.createElement('div');
  rail.className = 'roll__vscroll';
  rail.setAttribute('aria-hidden', 'true');
  const track = document.createElement('div');
  track.className = 'roll__vtrack';
  const thumb = document.createElement('div');
  thumb.className = 'roll__vthumb';
  const gripTop = document.createElement('i');
  gripTop.className = 'roll__vgrip roll__vgrip--top';
  const gripBottom = document.createElement('i');
  gripBottom.className = 'roll__vgrip roll__vgrip--bottom';
  thumb.append(gripTop, gripBottom);
  rail.append(track, thumb);
  scrollEl.__vscroll = rail;

  const paint = () => {
    const viewH = scrollEl.clientHeight;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - viewH);
    const rows = Math.max(1, scrollEl.__midis?.length || 1);
    const contentH = RULER_PX + rows * rowSize(scrollEl);
    const thumbH = Math.max(18, Math.min(viewH, (viewH * viewH) / Math.max(viewH, contentH)));
    const top = maxScroll ? (scrollEl.scrollTop / maxScroll) * (viewH - thumbH) : 0;
    thumb.style.top = `${top}px`;
    thumb.style.height = `${thumbH}px`;
    track.style.height = `${viewH}px`;
    rail.hidden = !maxScroll || viewH < 40;
  };
  scrollEl.__paintVscroll = paint;
  scrollEl.addEventListener('scroll', paint, { passive: true });
  new ResizeObserver(paint).observe(scrollEl);
  paint();

  /** Track click page-jumps like a native scrollbar's. */
  track.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = scrollEl.getBoundingClientRect();
    const viewH = scrollEl.clientHeight;
    const frac = (event.clientY - rect.top) / Math.max(1, viewH);
    scrollEl.scrollTop = frac * (scrollEl.scrollHeight - viewH);
  });

  thumb.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = thumb.getBoundingClientRect();
    // The grips mark the stretch edges; the same zone without the grip
    // still catches a near miss.
    const zone =
      event.target === gripTop || event.clientY - rect.top <= 9
        ? 'top'
        : event.target === gripBottom || rect.bottom - event.clientY <= 9
          ? 'bottom'
          : 'mid';
    const rollRect = scrollEl.getBoundingClientRect();
    const viewH = scrollEl.clientHeight;
    const maxScroll = Math.max(1, scrollEl.scrollHeight - viewH);
    const thumbH = rect.height;
    const grab = event.clientY - rect.top;
    const startY = event.clientY;
    try {
      thumb.setPointerCapture(event.pointerId);
    } catch {
      // The drag still listens on the window.
    }
    const move = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      ev.preventDefault();
      if (zone === 'mid') {
        const frac = (ev.clientY - rollRect.top - grab) / Math.max(1, viewH - thumbH);
        scrollEl.scrollTop = Math.max(0, Math.min(maxScroll, frac * maxScroll));
        return;
      }
      // Thumb length IS the visible fraction: stretching it demands the
      // rows squeeze until track/content matches the new thumb size.
      const dy = ev.clientY - startY;
      const nextH = Math.max(18, Math.min(viewH, thumbH + (zone === 'top' ? -dy : dy)));
      const rowsLen = Math.max(1, scrollEl.__midis?.length || 1);
      const wanted = (viewH * viewH) / nextH - RULER_PX;
      scrollEl.__onZoomY?.(wanted / rowsLen);
    };
    const up = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}
```


## `src/ui/drum-grid.js` — 410 lines

```js
/**
 * One drum-step grid shared by the host sheet and the guest sheet.
 * A tap on a cell writes or erases a note; drags belong to scrolling, so a
 * release click after a long pull is swallowed once. The view owns the data
 * and any repeat-mirror expansion; the grid owns the DOM, the gestures, and
 * the playhead column.
 */

import { pressable } from './quiet-touch.js';
import { markScrollEdges } from './scroll-edges.js';

const STEP_GAP = 3;
/** A release this far from the touchdown was a drag, not a tap. */
const TAP_PX2 = 10 * 10;

/** Steps begin after the sticky label column — its width shrinks on phones. */
function labelWidth(tape) {
  const w = tape ? parseFloat(getComputedStyle(tape).getPropertyValue('--seq-label-w')) : 0;
  return w > 0 ? w : 132;
}

function paintCellButton(button, slot, mirrored) {
  const on = Boolean(slot?.on);
  const triplet = on && slot?.division === 3;
  button.classList.toggle('is-on', on);
  button.classList.toggle('is-triplet', triplet);
  button.classList.toggle('is-mirror', Boolean(mirrored));
  button.textContent = triplet ? '3' : '';
}

/**
 * What a tap writes. Triplet mode stamps triplets; a tap on a matching cell
 * erases instead.
 */
function tapValue(mode, slot) {
  if (mode === 'triplet') {
    return slot?.on && slot.division === 3 ? { on: false, division: 1 } : { on: true, division: 3 };
  }
  return slot?.on ? { on: false, division: 1 } : { on: true, division: 1 };
}

/**
 * @param {HTMLElement} container `.sequencer` element the tape is rendered into
 * @param {object} options
 * @param {Array<{id: string, label: string, shortLabel?: string}>} options.tracks row order
 * @param {() => number} options.steps live step count
 * @param {(track: string, step: number) => ({on: boolean, division: number}|null)} options.cell
 * @param {() => number} options.cellPx cell size in px
 * @param {(track: {id: string}) => Node|null} [options.iconFor] row icon
 * @param {() => number} [options.mirrorSpan] active repeat span in steps, 0 = off
 * @param {() => string} [options.writeMode] 'single' | 'triplet'
 * @param {(track: string, step: number, value: {on: boolean, division: number}) => void} options.applyCell
 * @param {(phase: 'end') => void} [options.onGesture] fired after a write so the view can commit
 * @param {(nextPx: number) => number} [options.onZoom] pinch/wheel zoom: sets the cell size, returns the applied px
 */
export function createDrumGrid(container, options) {
  const {
    tracks,
    steps = () => 32,
    cell = () => null,
    cellPx = () => 44,
    iconFor = () => null,
    mirrorSpan = () => 0,
    writeMode = () => 'single',
    applyCell = () => {},
    onGesture = () => {},
    onZoom = null,
  } = options;

  let tape = null;
  let resizer = null;
  let litStep = -1;
  let panDown = null;
  let pinch = null;
  let blockUntil = 0;
  const pointers = new Map();
  const buttons = new Map();
  const columns = [];

  function mirrored(step) {
    const span = Number(mirrorSpan()) || 0;
    return span > 0 && step >= span;
  }

  /**
   * Clicks write cells; drags pan the tape on both axes (leftover vertical
   * motion scrolls the sheet card), two fingers pinch-zoom the cell size.
   * A release click that follows a pull or a pinch is not a tap — clicks are
   * swallowed for a short window after the gesture ends.
   */
  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2 && !pinch && tape) {
      const [a, b] = [...pointers.values()];
      const rect = tape.getBoundingClientRect();
      pinch = {
        d0: Math.max(24, Math.hypot(a.x - b.x, a.y - b.y)),
        px0: Math.max(8, cellPx()),
        anchorX: tape.scrollLeft + (a.x + b.x) / 2 - rect.left - labelWidth(tape),
        anchorY: tape.scrollTop + (a.y + b.y) / 2 - rect.top,
        raf: 0,
      };
      panDown = null;
      return;
    }
    if (pointers.size > 2) return;
    panDown = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: tape?.scrollLeft ?? 0,
      top: tape?.scrollTop ?? 0,
      panned: false,
      pinched: Boolean(pinch),
    };
  }

  function applyPinch() {
    if (!pinch) return;
    pinch.raf = 0;
    const [a, b] = [...pointers.values()];
    if (!a || !b || !tape) return;
    const rect = tape.getBoundingClientRect();
    const spread = Math.hypot(a.x - b.x, a.y - b.y);
    const wanted = pinch.px0 * Math.max(0.2, Math.min(6, spread / pinch.d0));
    const applied = onZoom?.(wanted) ?? wanted;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    tape.scrollLeft = Math.max(0, labelWidth(tape) + pinch.anchorX * (applied / pinch.px0) - (midX - rect.left));
    tape.scrollTop = Math.max(0, pinch.anchorY - (midY - rect.top));
  }

  function onPointerMove(event) {
    const point = pointers.get(event.pointerId);
    if (!point) return;
    point.x = event.clientX;
    point.y = event.clientY;
    if (pinch) {
      if (event.cancelable) event.preventDefault();
      if (!pinch.raf) pinch.raf = requestAnimationFrame(applyPinch);
      return;
    }
    if (!panDown || event.pointerId !== panDown.id || !tape) return;
    const dx = event.clientX - panDown.x;
    const dy = event.clientY - panDown.y;
    if (!panDown.panned && dx * dx + dy * dy < 36) return;
    panDown.panned = true;
    if (event.cancelable) event.preventDefault();
    tape.scrollLeft = panDown.left - dx;
    const wanted = panDown.top - dy;
    tape.scrollTop = wanted;
    const rest = wanted - tape.scrollTop;
    const card = tape.closest('.fx-sheet__card');
    if (rest && card) card.scrollTop += rest;
  }

  function onPointerUp(event) {
    pointers.delete(event.pointerId);
    if (pinch) {
      if (pinch.raf) cancelAnimationFrame(pinch.raf);
      applyPinch();
      pinch = null;
      blockUntil = performance.now() + 350;
      // A finger still on the glass keeps panning instead of writing a cell.
      const remaining = [...pointers.entries()][0];
      panDown = remaining
        ? {
            id: remaining[0],
            x: remaining[1].x,
            y: remaining[1].y,
            left: tape?.scrollLeft ?? 0,
            top: tape?.scrollTop ?? 0,
            panned: true,
            pinched: true,
          }
        : null;
      return;
    }
    if (!panDown || event.pointerId !== panDown.id) return;
    const dx = event.clientX - panDown.x;
    const dy = event.clientY - panDown.y;
    const suppress = panDown.pinched || dx * dx + dy * dy > TAP_PX2;
    panDown = null;
    if (suppress) blockUntil = performance.now() + 350;
  }

  function onPointerCancel(event) {
    pointers.delete(event.pointerId);
    if (pinch) {
      if (pinch.raf) cancelAnimationFrame(pinch.raf);
      pinch = null;
      panDown = null;
      blockUntil = performance.now() + 350;
      return;
    }
    if (panDown?.id === event.pointerId) panDown = null;
  }

  function onTapeClick(event) {
    if (performance.now() >= blockUntil) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onWheel(event) {
    if (!tape) return;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const px0 = Math.max(8, cellPx());
      const rect = tape.getBoundingClientRect();
      const anchorX = tape.scrollLeft + event.clientX - rect.left - labelWidth(tape);
      const wanted = px0 * (event.deltaY < 0 ? 1.15 : 1 / 1.15);
      const applied = onZoom?.(wanted) ?? wanted;
      tape.scrollLeft = Math.max(0, labelWidth(tape) + anchorX * (applied / px0) - (event.clientX - rect.left));
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      tape.scrollLeft += event.deltaY || event.deltaX;
    }
  }

  function onKeyClick(button) {
    const track = button.dataset.track;
    const step = Number(button.dataset.step);
    applyCell(track, step, tapValue(writeMode(), cell(track, step)));
    onGesture('end');
  }

  /* Window-level move/up: the tape node is rebuilt on every render, so a
     pointer captured by an old tape would leave the gesture without events. */
  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);

  function render() {
    const length = Math.max(1, steps());
    const width = Math.max(8, cellPx());
    const span = Number(mirrorSpan()) || 0;
    const spanBars = span / 16;
    const sourceLabel = spanBars > 1 ? `1–${spanBars}` : '1';
    const previousLeft = tape?.scrollLeft ?? 0;
    const previousTop = tape?.scrollTop ?? 0;
    container.replaceChildren();
    buttons.clear();
    columns.length = 0;

    tape = document.createElement('div');
    tape.className = 'seq-tape';
    tape.addEventListener('pointerdown', onPointerDown);
    tape.addEventListener('wheel', onWheel, { passive: false });
    tape.addEventListener('click', onTapeClick, true);

    const ruler = document.createElement('div');
    ruler.className = 'seq-row seq-ruler';
    const spacer = document.createElement('span');
    spacer.className = 'seq-row__label seq-ruler-spacer';
    ruler.append(spacer);
    const marks = document.createElement('div');
    marks.className = 'seq-ruler__marks';
    const barCount = Math.max(1, Math.round(length / 16));
    const barWidth = 16 * width + 15 * STEP_GAP;
    for (let bar = 0; bar < barCount; bar += 1) {
      const mark = document.createElement('span');
      mark.className = 'seq-ruler__bar';
      const copy = spanBars > 0 && bar >= spanBars;
      mark.textContent = copy ? `${bar + 1} ← ${sourceLabel}` : `${bar + 1}`;
      if (copy) {
        mark.classList.add('is-mirror');
        mark.title = `Repeats bar ${sourceLabel}`;
      }
      mark.style.width = `${barWidth}px`;
      marks.append(mark);
    }
    ruler.append(marks);
    tape.append(ruler);

    for (const track of tracks) {
      const row = document.createElement('div');
      row.className = 'seq-row';
      row.dataset.track = track.id;
      const label = document.createElement('span');
      label.className = 'seq-row__label';
      label.title = track.label;
      const icon = iconFor(track);
      if (icon) label.append(icon);
      const name = document.createElement('span');
      name.className = 'seq-row__name';
      name.textContent = track.label;
      const short = document.createElement('span');
      short.className = 'seq-row__short';
      short.textContent = track.shortLabel || track.label;
      label.append(name, short);
      row.append(label);

      const rowSteps = document.createElement('div');
      rowSteps.className = 'seq-row__steps';
      for (let step = 0; step < length; step += 1) {
        const button = pressable('step');
        button.style.width = `${width}px`;
        button.style.flexBasis = `${width}px`;
        button.dataset.step = String(step);
        button.dataset.track = track.id;
        button.dataset.beat = String(step % 4 === 0);
        button.dataset.bar = String(step % 16 === 0);
        button.setAttribute('aria-label', `${track.label} step ${step + 1}`);
        paintCellButton(button, cell(track.id, step), mirrored(step));
        if (step === litStep) button.classList.add('is-playing');
        button.addEventListener('click', () => onKeyClick(button));
        buttons.set(`${track.id}:${step}`, button);
        if (!columns[step]) columns[step] = [];
        columns[step].push(button);
        rowSteps.append(button);
      }
      row.append(rowSteps);
      tape.append(row);
    }

    const gridlines = document.createElement('div');
    gridlines.className = 'seq-gridlines';
    const pitch = width + STEP_GAP;
    for (let step = 0; step <= length; step += 4) {
      if (step === length && length % 16 !== 0) continue;
      const line = document.createElement('span');
      const bar = step % 16 === 0;
      line.className = bar ? 'seq-barline' : 'seq-beatline';
      line.dataset.step = String(step);
      const atEnd = step === length;
      const left = step === 0 ? 0 : atEnd ? length * pitch - STEP_GAP : step * pitch - STEP_GAP / 2;
      line.style.left = `${left}px`;
      gridlines.append(line);
    }
    tape.append(gridlines);
    container.append(tape);

    // Drags pan the tape themselves; this range mirrors tape.scrollLeft as a
    // scrollbar-shaped fallback for anyone who needs one (accessibility).
    const scroll = document.createElement('input');
    scroll.type = 'range';
    scroll.className = 'seq-scroll';
    scroll.min = '0';
    scroll.step = '1';
    scroll.value = '0';
    scroll.setAttribute('aria-label', 'Scroll the drum grid');
    scroll.addEventListener('input', () => {
      tape.scrollLeft = Number(scroll.value);
    });
    tape.addEventListener('scroll', () => {
      scroll.value = String(tape.scrollLeft);
    });
    container.append(scroll);
    const syncScroll = () => {
      const room = Math.max(0, tape.scrollWidth - tape.clientWidth);
      scroll.max = String(room);
      scroll.value = String(Math.min(tape.scrollLeft, room));
      scroll.classList.toggle('is-empty', room <= 0);
    };
    resizer?.disconnect();
    resizer = new ResizeObserver(syncScroll);
    resizer.observe(tape);

    const lastRow = [...tape.querySelectorAll('.seq-row')].at(-1);
    if (lastRow) {
      gridlines.style.bottom = 'auto';
      gridlines.style.height = `${lastRow.offsetTop + lastRow.offsetHeight}px`;
    }
    tape.scrollLeft = previousLeft;
    tape.scrollTop = previousTop;
    syncScroll();
    markScrollEdges(tape, 'both');
  }

  function paintCell(track, step) {
    const button = buttons.get(`${track}:${step}`);
    if (button) paintCellButton(button, cell(track, step), mirrored(step));
  }

  function paintAll() {
    for (const [key, button] of buttons) {
      const split = key.lastIndexOf(':');
      const track = key.slice(0, split);
      const step = Number(key.slice(split + 1));
      paintCellButton(button, cell(track, step), mirrored(step));
    }
  }

  function setLit(step) {
    if (step === litStep) return;
    if (litStep >= 0) for (const button of columns[litStep] || []) button.classList.remove('is-playing');
    litStep = step;
    if (step >= 0) for (const button of columns[step] || []) button.classList.add('is-playing');
  }

  function destroy() {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
    resizer?.disconnect();
    panDown = null;
    pinch = null;
    pointers.clear();
    blockUntil = 0;
    buttons.clear();
    columns.length = 0;
    tape = null;
  }

  return { render, paintCell, paintAll, setLit, destroy };
}
```


## `src/ui/sample-grid.js` — 624 lines

```js
import {
  SAMPLE_BANK,
  SAMPLER_PAD_CELLS,
  SOLO_ACTION,
  SAMPLE_PITCH_RANGE,
  SAMPLE_VOLUME_MAX,
  clampSamplePitch,
  clampSampleStretch,
  clampSampleVolume,
  sampleBpm,
  sampleLabel,
  sampleMode,
} from '../audio/sampler.js';
import { pressable, setControlEnabled } from './quiet-touch.js';
import { chipIcon } from './icons.js';

/**
 * The pad that replaces the touchpad in sampler mode — host and guest build
 * the same grid; guests only emit callbacks, the host turns them into sound.
 *
 * Play mode: a press fires onHit and lights the pad while held; several
 * fingers can hold different pads at once (sample + SOLO together included).
 * Edit mode (editMode() truthy): tapping a pad selects its sample for the
 * editor panel and auditions it through onSelect (gate pads sound only
 * while held, like live play). The panel offers pitch, stretch and volume
 * sliders plus a carousel (◀ name ▶) that picks the edited sample without
 * touching the grid. The corner ✕ on a pad still calls onErase.
 *
 * Placement follows the layout: in portrait the panel is a plain block
 * right below the pad — it scrolls with the page and can never cover a
 * cell; on landscape/desktop it rides the top of the tools column (sticky),
 * always in reach without hiding pads. The panel must live OUTSIDE the pad
 * element: .pad clips children and quiet-touch never synthesizes clicks
 * inside it, so it mounts next to the pad's stage instead.
 */

const FLASH_MS = 150;
/** Stretch slider is logarithmic: position 50 = ×1, 0 = ×0.5, 100 = ×2. */
const STRETCH_POS_MID = 50;

function stretchToPos(stretch) {
  return Math.round(STRETCH_POS_MID + STRETCH_POS_MID * Math.log2(clampSampleStretch(stretch)));
}

function posToStretch(pos) {
  return clampSampleStretch(Math.pow(2, (pos - STRETCH_POS_MID) / STRETCH_POS_MID));
}

function formatBadge(params, tempoLocked) {
  const pitch = params?.pitch || 0;
  const stretch = params?.stretch ?? 1;
  const volume = params?.volume ?? 1;
  const parts = [];
  if (pitch) parts.push(`${pitch > 0 ? '+' : ''}${pitch}`);
  // A tempo-locked pad's stretch is the bpm fit, not a user setting —
  // showing ×0.75 on BEAT reads like someone retuned it.
  if (!tempoLocked && stretch !== 1) parts.push(`×${stretch.toFixed(2)}`);
  if (volume !== 1) parts.push(`${Math.round(volume * 100)}%`);
  return parts.join(' ');
}

export function createSampleGrid(
  container,
  { editMode, onHit, onRelease, onSolo, onTune, onErase, onSelect, onDone, hasHits, params, panelHost } = {},
) {
  container.classList.add('sampler');
  const grid = document.createElement('div');
  grid.className = 'sampler-grid';
  // Legal strip over the grid's reserved headroom — the meme sources are
  // not cleared for commercial use (see README § «Семплер: откуда сэмплы»).
  const notice = document.createElement('p');
  notice.className = 'sampler-note';
  notice.textContent = 'meme sounds · non-commercial use only';
  container.append(grid, notice);

  const pads = [];
  const flashTimers = new Map();
  /** Gate pads currently sounding (live or loop playback) — lit the whole way. */
  const playing = new Set();
  const playTimers = new Map();
  /** pointerId → { kind:'solo'|'hit', pad } */
  const held = new Map();
  let soloRemote = false;

  /** truthy = the edit layer, driven by the view. */
  const editing = () => (typeof editMode === 'function' ? editMode() : editMode) || '';
  const paramsOf = (id) =>
    (typeof params === 'function' ? params(id) : params?.[id]) || { pitch: 0, stretch: 1, volume: 1 };
  /** A pad only wears its ✕ when the loops hold hits of that sample. */
  const hitsOf = (id) => (typeof hasHits === 'function' ? hasHits(id) : true);

  function refreshErase() {
    for (const pad of pads) {
      if (pad.dataset.sample) pad.classList.toggle('has-hits', hitsOf(pad.dataset.sample));
    }
  }

  function updateBadge(id) {
    const pad = pads.find((item) => item.dataset.sample === id);
    const tempoLocked = Boolean(SAMPLE_BANK.find((spec) => spec.id === id)?.bpm);
    if (pad) pad.querySelector('.sampler-pad__badge').textContent = formatBadge(paramsOf(id), tempoLocked);
  }

  /* ---------- Editor panel (overlay beside/below the pad) ---------- */

  /** Sample ids in grid order — the carousel walks this list. */
  const ORDER = SAMPLER_PAD_CELLS.filter((cell) => cell.sample).map((cell) => cell.sample);
  /** The sample the panel edits — a pad tap or the carousel moves it. */
  let selectedId = null;
  /** Slider under a finger — echo repaints must not yank it mid-drag. */
  let activeSlider = null;
  /** A move happened since the last commit — release sends the 'set'. */
  let pendingEnd = false;

  const editor = document.createElement('div');
  editor.className = 'sampler-editor';
  editor.hidden = true;

  const carousel = document.createElement('div');
  carousel.className = 'sampler-editor__carousel';
  const prevBtn = pressable('btn btn--ghost sampler-editor__arrow');
  prevBtn.setAttribute('aria-label', 'Previous sample');
  prevBtn.append(chipIcon('prev'));
  // The name doubles as the audition button — tap it to hear the pick.
  const nameBtn = pressable('sampler-editor__name');
  nameBtn.title = 'Tap to hear the sample';
  const nextBtn = pressable('btn btn--ghost sampler-editor__arrow');
  nextBtn.setAttribute('aria-label', 'Next sample');
  nextBtn.append(chipIcon('next'));
  carousel.append(prevBtn, nameBtn, nextBtn);

  function makeSlider(ariaLabel) {
    const row = document.createElement('label');
    row.className = 'fx-slider sampler-editor__slider';
    const name = document.createElement('span');
    const input = document.createElement('input');
    input.type = 'range';
    input.step = '1';
    input.setAttribute('aria-label', ariaLabel);
    row.append(name, input);
    return { row, name, input };
  }

  const pitchSlider = makeSlider('Pitch');
  pitchSlider.input.min = String(-SAMPLE_PITCH_RANGE);
  pitchSlider.input.max = String(SAMPLE_PITCH_RANGE);
  const stretchSlider = makeSlider('Stretch');
  stretchSlider.input.min = '0';
  stretchSlider.input.max = '100';
  const volumeSlider = makeSlider('Volume');
  volumeSlider.input.min = '0';
  volumeSlider.input.max = String(SAMPLE_VOLUME_MAX * 100);
  const sliders = [pitchSlider, stretchSlider, volumeSlider];

  const resetBtn = pressable('btn btn--ghost sampler-editor__reset');
  resetBtn.textContent = 'Reset';
  resetBtn.setAttribute('aria-label', 'Reset pitch, stretch and volume');
  // Done leaves edit mode — the moves were already committed live.
  const doneBtn = pressable('btn btn--primary sampler-editor__done has-icon');
  const doneLabel = document.createElement('span');
  doneLabel.className = 'chip-label';
  doneLabel.textContent = 'Done';
  doneBtn.append(chipIcon('done'), doneLabel);
  const actions = document.createElement('div');
  actions.className = 'sampler-editor__actions';
  actions.append(resetBtn, doneBtn);

  editor.append(carousel, pitchSlider.row, stretchSlider.row, volumeSlider.row, actions);

  /**
   * Mount the editor for the current layout — portrait docks it in the page
   * flow right below the pad (nothing covers the cells, the page scrolls
   * normally), landscape/desktop parks it inside the tools column where CSS
   * sticks it to the column's top. Re-runs on orientation/breakpoint flips.
   */
  const padBoxEl = container.closest('.pad');
  const flowAnchor = padBoxEl?.closest('.pad-stage, .pad-wrap') || null;
  const toolsColumn =
    (panelHost || document).querySelector?.('.host-tools, .controller-foot') || null;
  const railQuery =
    typeof matchMedia === 'function'
      ? matchMedia(
          '(min-width: 1024px) and (min-height: 640px), (orientation: landscape) and (max-height: 560px) and (pointer: coarse)',
        )
      : null;
  function mountEditor() {
    if (railQuery?.matches && toolsColumn) toolsColumn.prepend(editor);
    else if (flowAnchor) flowAnchor.after(editor);
    else (panelHost || document.body).append(editor);
  }
  railQuery?.addEventListener?.('change', mountEditor);
  mountEditor();

  function paintEditor() {
    if (!selectedId) return;
    const current = paramsOf(selectedId);
    const bpm = sampleBpm(selectedId);
    nameBtn.textContent = sampleLabel(selectedId);
    pitchSlider.name.textContent = `Pitch · ${current.pitch > 0 ? '+' : ''}${current.pitch || 0} st`;
    if (activeSlider !== pitchSlider.input) {
      pitchSlider.input.value = String(clampSamplePitch(current.pitch));
    }
    stretchSlider.name.textContent = bpm
      ? `Stretch · locked to ${bpm} BPM`
      : `Stretch · ×${(current.stretch ?? 1).toFixed(2)}`;
    setControlEnabled(stretchSlider.input, !bpm);
    if (activeSlider !== stretchSlider.input) {
      stretchSlider.input.value = String(stretchToPos(current.stretch ?? 1));
    }
    const percent = Math.round(clampSampleVolume(current.volume ?? 1) * 100);
    volumeSlider.name.textContent = `Volume · ${percent}%`;
    if (activeSlider !== volumeSlider.input) volumeSlider.input.value = String(percent);
  }

  function flashPad(id) {
    const pad = pads.find((item) => item.dataset.sample === id);
    if (!pad) return;
    pad.classList.add('is-hit');
    clearTimeout(flashTimers.get(pad));
    flashTimers.set(
      pad,
      setTimeout(() => {
        pad.classList.remove('is-hit');
        flashTimers.delete(pad);
      }, FLASH_MS),
    );
  }

  function selectSample(id, { audition = false } = {}) {
    selectedId = id;
    for (const pad of pads) pad.classList.toggle('is-editing', Boolean(id) && pad.dataset.sample === id);
    paintEditor();
    // The pick flashes even without local audio — a guest's audition sounds
    // on the host, so the pad itself is the feedback.
    if (audition && id) {
      flashPad(id);
      onSelect?.(id);
    }
  }

  function writeParam(key, value) {
    if (!selectedId) return;
    onTune?.(selectedId, { ...paramsOf(selectedId), [key]: value }, 'move');
    pendingEnd = true;
    updateBadge(selectedId);
  }

  /** Finger lift / keyboard commit — silent ('set'), the slider never
     triggers a playback; audition stays on the pad tap / name button. */
  function commitParams() {
    if (!pendingEnd || !selectedId) return;
    pendingEnd = false;
    activeSlider = null;
    onTune?.(selectedId, { ...paramsOf(selectedId) }, 'set');
    updateBadge(selectedId);
  }

  pitchSlider.input.addEventListener('input', () => {
    if (pitchSlider.input.disabled) return;
    writeParam('pitch', clampSamplePitch(Number(pitchSlider.input.value)));
    paintEditor();
  });
  stretchSlider.input.addEventListener('input', () => {
    if (stretchSlider.input.disabled) return;
    writeParam('stretch', posToStretch(Number(stretchSlider.input.value)));
    paintEditor();
  });
  volumeSlider.input.addEventListener('input', () => {
    if (volumeSlider.input.disabled) return;
    writeParam('volume', clampSampleVolume(Number(volumeSlider.input.value) / 100));
    paintEditor();
  });
  for (const slider of sliders) {
    const input = slider.input;
    input.addEventListener('pointerdown', () => {
      activeSlider = input;
    });
    input.addEventListener(
      'touchstart',
      () => {
        activeSlider = input;
      },
      { passive: true },
    );
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'change']) {
      input.addEventListener(type, commitParams);
    }
  }
  const clearActiveSlider = () => {
    activeSlider = null;
  };
  window.addEventListener('pointerup', clearActiveSlider);
  window.addEventListener('pointercancel', clearActiveSlider);
  window.addEventListener('touchend', clearActiveSlider);
  window.addEventListener('touchcancel', clearActiveSlider);

  prevBtn.addEventListener('click', () => {
    const index = Math.max(0, ORDER.indexOf(selectedId));
    selectSample(ORDER[(index - 1 + ORDER.length) % ORDER.length]);
  });
  nextBtn.addEventListener('click', () => {
    const index = Math.max(0, ORDER.indexOf(selectedId));
    selectSample(ORDER[(index + 1) % ORDER.length]);
  });
  /**
   * The carousel name auditions the pick. Gate pads play while the button is
   * held (pointer down→up); a click-activated audition (keyboard, the
   * quiet-touch synthesized tap) still plays — that lift releases the voice
   * through onRelease, so a tap is a blip and a hold plays until let go.
   */
  let nameGatePointer = null;
  let nameGateEndedAt = -Infinity;
  nameBtn.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || nameGatePointer !== null) return;
    if (!selectedId || sampleMode(selectedId) !== 'gate') return;
    nameGatePointer = event.pointerId;
    try {
      nameBtn.setPointerCapture(event.pointerId);
    } catch {
      // The window listeners below still close the voice.
    }
    onSelect?.(selectedId);
  });
  const endNameGate = (event) => {
    if (nameGatePointer === null || event.pointerId !== nameGatePointer) return;
    nameGatePointer = null;
    nameGateEndedAt = performance.now();
    onRelease?.(selectedId);
  };
  window.addEventListener('pointerup', endNameGate);
  window.addEventListener('pointercancel', endNameGate);
  nameBtn.addEventListener('click', () => {
    if (!selectedId) return;
    if (sampleMode(selectedId) !== 'gate') {
      onSelect?.(selectedId);
      return;
    }
    // A pointer tap already held the gate above — its trailing click must not
    // re-fire. A keyboard/screen-reader click has no hold: give it a bounded
    // preview instead of the whole buffer.
    if (performance.now() - nameGateEndedAt < 400) return;
    onSelect?.(selectedId);
    const previewing = selectedId;
    setTimeout(() => {
      if (selectedId === previewing) onRelease?.(previewing);
    }, 1200);
  });
  resetBtn.addEventListener('click', () => {
    if (!selectedId) return;
    // Locked pads keep their bpm-fitted stretch — "neutral" for them is the
    // synced value the host already reports. 'set' = silent commit.
    const current = paramsOf(selectedId);
    onTune?.(selectedId, { pitch: 0, stretch: current.stretch, volume: 1 }, 'set');
    pendingEnd = false;
    updateBadge(selectedId);
    paintEditor();
  });
  doneBtn.addEventListener('click', () => {
    // A slider still in flight commits quietly before the panel closes.
    commitParams();
    onDone?.();
  });

  /* ---------- Pad grid ---------- */

  function litState(pad) {
    let on = false;
    for (const entry of held.values()) if (entry.pad === pad) on = true;
    if (pad.dataset.action === SOLO_ACTION && soloRemote) on = true;
    // A gate pad glows for as long as it actually sounds, not just held.
    if (pad.dataset.sample && playing.has(pad.dataset.sample)) on = true;
    pad.classList.toggle('is-lit', on);
  }

  const endPointer = (event) => {
    const entry = held.get(event.pointerId);
    if (!entry) return;
    held.delete(event.pointerId);
    if (entry.kind === 'solo') {
      const still = [...held.values()].some((item) => item.kind === 'solo' && item.pad === entry.pad);
      if (!still) onSolo?.(false);
    } else if (entry.kind === 'hit') {
      // Gate pads sound only while a finger is down — release once the last
      // finger on that pad lifts. One-shots just ring out.
      const id = entry.pad?.dataset.sample;
      const still = [...held.values()].some((item) => item.kind === 'hit' && item.pad === entry.pad);
      if (!still && id && sampleMode(id) === 'gate') onRelease?.(id);
    }
    litState(entry.pad);
  };

  const upPointer = endPointer;
  window.addEventListener('pointerup', upPointer);
  window.addEventListener('pointercancel', upPointer);

  /**
   * Losing the window mid-gesture (alt-tab, an OS edge swipe stealing the
   * touch) must not leave a stuck entry — a stale 'hit' would keep the pad
   * lit forever. Drop everything, like a pointerup.
   */
  const dropAll = () => {
    const gates = new Set();
    for (const [pointerId, entry] of [...held.entries()]) {
      held.delete(pointerId);
      if (entry.kind === 'solo') onSolo?.(false);
      else if (entry.kind === 'hit' && entry.pad?.dataset.sample) gates.add(entry.pad.dataset.sample);
      litState(entry.pad);
    }
    for (const id of gates) {
      if (sampleMode(id) === 'gate') onRelease?.(id);
    }
  };
  window.addEventListener('blur', dropAll);

  SAMPLER_PAD_CELLS.forEach((cell, index) => {
    const pad = pressable('sampler-pad');
    pad.dataset.cell = String(index);
    if (cell.sample) {
      pad.dataset.sample = cell.sample;
      pad.classList.add('sampler-pad--sample');
      const label = document.createElement('span');
      label.className = 'sampler-pad__label';
      label.textContent = sampleLabel(cell.sample);
      const badge = document.createElement('span');
      badge.className = 'sampler-pad__badge';
      // Edit mode's erase handle. A ✕ press that lands while a finger is on
      // the grid is ignored — it was aiming at the pad, not the corner.
      const cross = document.createElement('span');
      cross.className = 'sampler-pad__x';
      cross.textContent = '✕';
      cross.setAttribute('aria-hidden', 'true');
      cross.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!editing() || !hitsOf(cell.sample)) return;
        if (held.size) return;
        pad.classList.add('is-erase');
        setTimeout(() => pad.classList.remove('is-erase'), 220);
        onErase?.(cell.sample);
      });
      cross.addEventListener('click', (event) => event.stopPropagation());
      pad.append(label, badge, cross);
      // Gate pads sound only while held — a bottom pill spells out the gesture.
      if (sampleMode(cell.sample) === 'gate') {
        const hold = document.createElement('span');
        hold.className = 'sampler-pad__hold';
        hold.textContent = 'HOLD';
        hold.setAttribute('aria-hidden', 'true');
        pad.append(hold);
      }
    } else if (cell.action === SOLO_ACTION) {
      pad.dataset.action = SOLO_ACTION;
      pad.classList.add('sampler-pad--solo');
      const label = document.createElement('span');
      label.className = 'sampler-pad__label';
      label.textContent = cell.label || 'SOLO';
      const hold = document.createElement('span');
      hold.className = 'sampler-pad__hold';
      hold.textContent = 'HOLD';
      hold.setAttribute('aria-hidden', 'true');
      pad.append(label, hold);
    } else {
      pad.classList.add('sampler-pad--empty');
      pad.setAttribute('aria-hidden', 'true');
      pad.tabIndex = -1;
    }

    pad.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const sampleId = pad.dataset.sample;
      if (pad.dataset.action === SOLO_ACTION) {
        held.set(event.pointerId, { kind: 'solo', pad });
        try {
          pad.setPointerCapture(event.pointerId);
        } catch {
          // Window listeners still release the gate.
        }
        onSolo?.(true);
        litState(pad);
        return;
      }
      if (!sampleId) {
        pad.classList.add('is-bump');
        setTimeout(() => pad.classList.remove('is-bump'), 160);
        return;
      }
      if (editing()) {
        // A tap picks the sample for the panel and auditions it. Gate pads
        // keep their hold-to-play feel while previewing — the finger lift
        // cuts the voice instead of letting the whole buffer ring out.
        if (sampleMode(sampleId) === 'gate') {
          held.set(event.pointerId, { kind: 'hit', pad });
          try {
            pad.setPointerCapture(event.pointerId);
          } catch {
            // Window listeners still release the gate.
          }
        }
        selectSample(sampleId, { audition: true });
        litState(pad);
        return;
      }
      held.set(event.pointerId, { kind: 'hit', pad });
      try {
        pad.setPointerCapture(event.pointerId);
      } catch {
        // Window listeners still end the press.
      }
      litState(pad);
      onHit?.(sampleId);
    });

    // Keyboard activation lands here (detail 0); pointer presses are already
    // handled on pointerdown, so a real click would double-fire.
    pad.addEventListener('click', (event) => {
      if (event.detail !== 0) return;
      if (pad.dataset.action === SOLO_ACTION || !pad.dataset.sample) return;
      if (editing()) selectSample(pad.dataset.sample, { audition: true });
      else onHit?.(pad.dataset.sample);
    });

    pads.push(pad);
    grid.append(pad);
  });

  // Pointers that land between cells must not fall through to the touchpad.
  grid.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  return {
    /** Brief trigger flash — loop playback, remote hits, auditions. */
    flash: flashPad,
    /** Someone else is holding SOLO — glow without owning the gesture. */
    setSoloRemote(on) {
      soloRemote = Boolean(on);
      const pad = pads.find((item) => item.dataset.action === SOLO_ACTION);
      if (pad) litState(pad);
    },
    /** A gate pad's voice started/ended — keep it lit while it sounds. */
    setPlaying(id, on) {
      const pad = pads.find((item) => item.dataset.sample === id);
      if (!pad) return;
      clearTimeout(playTimers.get(pad));
      playTimers.delete(pad);
      if (on) playing.add(id);
      else playing.delete(id);
      litState(pad);
    },
    /**
     * Timed variant for views that only see the schedule, not the audio —
     * a guest lights its gate pad for the note's real (fractional) length.
     */
    flashFor(id, ms) {
      const pad = pads.find((item) => item.dataset.sample === id);
      if (!pad) return;
      playing.add(id);
      litState(pad);
      clearTimeout(playTimers.get(pad));
      playTimers.set(
        pad,
        setTimeout(() => {
          playing.delete(id);
          playTimers.delete(pad);
          litState(pad);
        }, Math.max(80, ms)),
      );
    },
    updateParam(id) {
      updateBadge(id);
      if (id === selectedId) paintEditor();
    },
    updateAllParams() {
      for (const spec of SAMPLE_BANK) this.updateParam(spec.id);
    },
    setEditMode(mode) {
      const on = Boolean(mode);
      container.classList.toggle('is-editing', on);
      editor.hidden = !on;
      if (on) {
        refreshErase();
        if (!selectedId) selectSample(ORDER[0]);
        else {
          for (const pad of pads) {
            pad.classList.toggle('is-editing', pad.dataset.sample === selectedId);
          }
          paintEditor();
        }
      } else {
        for (const pad of pads) pad.classList.remove('is-editing');
      }
    },
    /** Re-check which pads carry recorded hits — the ✕ follows. */
    refreshErase,
    /** Mode switches and locks drop every held pad like a real pointerup. */
    releaseAll() {
      dropAll();
    },
    destroy() {
      window.removeEventListener('pointerup', upPointer);
      window.removeEventListener('pointercancel', upPointer);
      window.removeEventListener('blur', dropAll);
      window.removeEventListener('pointerup', clearActiveSlider);
      window.removeEventListener('pointercancel', clearActiveSlider);
      window.removeEventListener('touchend', clearActiveSlider);
      window.removeEventListener('touchcancel', clearActiveSlider);
      railQuery?.removeEventListener?.('change', mountEditor);
      window.removeEventListener('pointerup', endNameGate);
      window.removeEventListener('pointercancel', endNameGate);
      for (const timer of flashTimers.values()) clearTimeout(timer);
      for (const timer of playTimers.values()) clearTimeout(timer);
      if (padBoxEl) {
        padBoxEl.style.removeProperty('max-height');
        padBoxEl.style.removeProperty('min-height');
      }
      editor.remove();
      container.replaceChildren();
      container.classList.remove('sampler', 'is-editing');
    },
  };
}
```


## `src/ui/quiet-touch.js` — 332 lines

```js
/**
 * Phone controls should not buzz, select text, or wait on a click.
 * Host and guest buttons are divs with role="button": a real <button>
 * is what iOS vibrates. The note still leaves on pointerdown.
 * A slider keeps its own pointer and touch id, so it keeps moving while
 * another finger holds Stutter.
 */

export function pressable(className = '') {
  const el = document.createElement('div');
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  if (className) el.className = className;
  return el;
}

export function setControlEnabled(el, enabled) {
  if (!el) return;
  const on = Boolean(enabled);
  el.disabled = !on;
  if (on) el.removeAttribute('aria-disabled');
  else el.setAttribute('aria-disabled', 'true');
  el.tabIndex = on ? 0 : -1;
}

/**
 * One control, two gestures: a click (tap, keyboard, the synthesized tap)
 * calls onTap; a press held past `ms` fires onHold once and eats the click
 * the release still produces, so the tap path never double-fires. Dragging
 * off or a cancelled press aborts — same contract as the clear-all hold.
 * `arm` is the feedback class added on pointerdown (or a function returning
 * one — return '' to say this press has no hold action worth previewing).
 * Returns a cancel() for view teardown.
 */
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

function quietTarget(node) {
  const el =
    node?.closest?.('.pad, .btn, .chip, .mix-flag, .roll__note, .roll__key, input[type="range"], [role="button"]') ||
    null;
  // .step is left out: drum cells write on their own pointer path, and the
  // touchstart veto would block pan-y scrolling of the sheet over the grid.
  return el?.closest?.('.step') ? null : el;
}

/**
 * The quiet rules only apply inside the two jam screens, where buttons were
 * softened into div[role="button"]. The role picker and the "server is full"
 * overlay keep native <button> elements: a suppressed native click with no
 * synthesized replacement leaves them dead on touch devices.
 */
function inJamScreen(node) {
  return Boolean(node?.closest?.('#host-screen, #controller-screen'));
}

function wantsClick(el) {
  if (!el || !el.isConnected) return false;
  if (el.getAttribute('aria-disabled') === 'true' || el.disabled) return false;
  if (el.closest('.pad')) return false;
  if (el.matches('.roll__note, .roll__key, input')) return false;
  return el.matches('[role="button"]');
}

/**
 * Pure gesture surfaces keep the touchstart veto: a drag on them must write,
 * never scroll — and their CSS already says touch-action: none. Everything
 * else (buttons, chips, cards) lets the browser take the gesture as a scroll;
 * a stationary tap still gets its synthesized click on touchend, and the
 * native click that now arrives as well is swallowed by suppressClick.
 */
function keepsVeto(el) {
  return Boolean(el?.closest?.('.pad, .roll__key, .roll__note, .roll__resize, .sampler-pad, input[type="range"]'));
}

function writeRange(input, clientX) {
  const rect = input.getBoundingClientRect();
  const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const step = Number(input.step || 1);
  let value = min + ratio * (max - min);
  if (step > 0) value = Math.round((value - min) / step) * step + min;
  value = Math.min(max, Math.max(min, value));
  const next = String(value);
  if (input.value === next) return;
  input.value = next;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function armRangePointer(input, event) {
  const pointerId = event.pointerId;
  if (input.__rangePointer === pointerId) return;
  input.__rangePointer = pointerId;
  try {
    input.setPointerCapture(pointerId);
  } catch {
    // Window tracking still follows this pointer if capture is refused.
  }
  // The first real move decides the axis: a vertical gesture is the page
  // scrolling through the slider — never touch the value or block it; only
  // horizontal motion is ours to veto and write.
  const startX = event.clientX;
  const startY = event.clientY;
  let axis = '';
  const move = (ev) => {
    if (ev.pointerId !== pointerId) return;
    if (!axis) {
      const dx = Math.abs(ev.clientX - startX);
      const dy = Math.abs(ev.clientY - startY);
      if (dx < 8 && dy < 8) return;
      axis = dx >= dy ? 'x' : 'y';
    }
    if (axis === 'y') return;
    if (ev.cancelable) ev.preventDefault();
    writeRange(input, ev.clientX);
  };
  const end = (ev) => {
    if (ev.pointerId !== pointerId) return;
    if (input.__rangePointer === pointerId) input.__rangePointer = null;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
  };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  writeRange(input, event.clientX);
}

function armRangeTouch(input, touch) {
  const id = touch.identifier;
  if (input.__rangeTouch === id) return;
  input.__rangeTouch = id;
  // Same axis rule as the pointer path — a vertical drag scrolls the page.
  const startX = touch.clientX;
  const startY = touch.clientY;
  let axis = '';
  const move = (ev) => {
    const current = [...ev.touches].find((item) => item.identifier === id);
    if (!current) return;
    if (!axis) {
      const dx = Math.abs(current.clientX - startX);
      const dy = Math.abs(current.clientY - startY);
      if (dx < 8 && dy < 8) return;
      axis = dx >= dy ? 'x' : 'y';
    }
    if (axis === 'y') return;
    if (ev.cancelable) ev.preventDefault();
    writeRange(input, current.clientX);
  };
  const end = (ev) => {
    if (![...ev.changedTouches].some((item) => item.identifier === id)) return;
    if (input.__rangeTouch === id) input.__rangeTouch = null;
    input.removeEventListener('touchmove', move);
    input.removeEventListener('touchend', end);
    input.removeEventListener('touchcancel', end);
  };
  input.addEventListener('touchmove', move, { passive: false });
  input.addEventListener('touchend', end);
  input.addEventListener('touchcancel', end);
  writeRange(input, touch.clientX);
}

function rangeInJam(node) {
  const input = node?.closest?.('input[type="range"]');
  if (!input?.closest('#host-screen, #controller-screen')) return null;
  return input;
}

/**
 * @param {...HTMLElement} roots host and guest screens, softened before views bind them
 */
export function installQuietTouch(...roots) {
  for (const root of roots) {
    if (root) softenButtons(root);
  }

  const pending = new Map();
  let suppressClick = null;
  let suppressAt = 0;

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
      if (performance.now() - suppressAt > 700) return;
      const hit = event.target?.closest?.('[role="button"], .chip, .step, .mix-flag');
      if (hit && (hit === suppressClick || suppressClick.contains(event.target))) {
        event.stopPropagation();
        event.preventDefault();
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

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const el = event.target?.closest?.('[role="button"]');
    if (!el || !inJamScreen(el)) return;
    if (el.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault();
    el.click();
  });
}
```


## `src/ui/scroll-edges.js` — 42 lines

```js
/**
 * Marks a scroller when more content sits past the visible edge.
 * One measurement after layout, then updates on scroll and resize.
 */

export function markScrollEdges(el, axis = 'x') {
  if (!el) return;
  el.dataset.edgeAxis = axis;
  const update = () => {
    const mode = el.dataset.edgeAxis || 'x';
    const maxX = el.scrollWidth - el.clientWidth;
    const maxY = el.scrollHeight - el.clientHeight;
    const horizontal = mode !== 'y';
    const vertical = mode !== 'x';
    el.classList.toggle('edge-left', horizontal && el.scrollLeft > 2);
    el.classList.toggle('edge-right', horizontal && maxX - el.scrollLeft > 2);
    el.classList.toggle('edge-top', vertical && el.scrollTop > 2);
    el.classList.toggle('edge-bottom', vertical && maxY - el.scrollTop > 2);
  };
  if (el.dataset.edges !== '1') {
    el.dataset.edges = '1';
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
  }
  update();
}

export function markPageEdges() {
  const update = () => {
    const root = document.scrollingElement || document.documentElement;
    const maxY = root.scrollHeight - window.innerHeight;
    const pageScrolls = getComputedStyle(document.body).overflowY !== 'hidden';
    document.body.classList.toggle('page-edge-top', pageScrolls && window.scrollY > 2);
    document.body.classList.toggle('page-edge-bottom', pageScrolls && maxY - window.scrollY > 2);
  };
  if (!document.body.dataset.pageEdges) {
    document.body.dataset.pageEdges = '1';
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
  }
  update();
}
```


## `src/ui/icons.js` — 206 lines

```js
/**
 * Filled silhouettes for instruments, effects, drums, and action buttons.
 * The path data is ours; buttons stamp the same node shape.
 */

const PATHS = {
  pad:
    'M3.2 14.4c0-2 3.8-3.6 8.8-3.6s8.8 1.6 8.8 3.6v3c0 2-3.8 3.6-8.8 3.6s-8.8-1.6-8.8-3.6z' +
    'M5.4 8c0-2.2 2.8-4 6.6-4s6.6 1.8 6.6 4v3.2c0 2.2-2.8 4-6.6 4s-6.6-1.8-6.6-4z',
  bass:
    'M10.4 1.4h3.2v2.6h-3.2zM11.2 3.8h1.6v7.2h-1.6z' +
    'M5.4 11.4c1.2-.5 3.6-.8 6.6-.8 4.6 0 7.4 2.2 7.4 5.8 0 3.6-3 6.2-6.8 6.2-4.4 0-7.6-2.8-7.6-6.4 0-1.8.8-3.4 2-4.4-.8-.2-1.6-.3-1.6-.4z' +
    'M12 15.1a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 1 1 0-4.4z',
  organ: 'M2.2 20.4h19.6v2.2H2.2zM3.2 20.2V9h4.6v11.2zM9.8 20.2V3.2h4.4v17zM16.2 20.2V7.4h4.6v12.8z',
  kalimba: 'M3 12.6h18v8H3zM6.2 12.4V5.2h2.4v7.2zM10.8 12.4V3h2.4v9.4zM15.4 12.4V5.2h2.4v7.2z',
  synth:
    'M2 8.2h3.3v12.4H2zM6.1 8.2h3.3v12.4H6.1zM10.2 8.2h3.3v12.4h-3.3zM14.3 8.2h3.3v12.4h-3.3zM18.4 8.2h3.4v12.4h-3.4z' +
    'M4.5 8.2h2.5v7H4.5zM8.6 8.2h2.5v7H8.6zM12.7 8.2h2.5v7h-2.5zM16.8 8.2h2.5v7h-2.5z',
  sampler:
    'M2.6 2.6h7.9a1 1 0 0 1 1 1v7.9a1 1 0 0 1-1 1H2.6a1 1 0 0 1-1-1V3.6a1 1 0 0 1 1-1z' +
    'M13.5 2.6h7.9a1 1 0 0 1 1 1v7.9a1 1 0 0 1-1 1h-7.9a1 1 0 0 1-1-1V3.6a1 1 0 0 1 1-1z' +
    'M2.6 13.5h7.9a1 1 0 0 1 1 1v7.9a1 1 0 0 1-1 1H2.6a1 1 0 0 1-1-1v-7.9a1 1 0 0 1 1-1z' +
    'M13.5 13.5h7.9a1 1 0 0 1 1 1v7.9a1 1 0 0 1-1 1h-7.9a1 1 0 0 1-1-1v-7.9a1 1 0 0 1 1-1z',
  kick: 'M12 2.1a9.9 9.9 0 1 1 0 19.8 9.9 9.9 0 1 1 0-19.8zM12 5.7a6.3 6.3 0 1 1 0 12.6 6.3 6.3 0 1 1 0-12.6zM12 10.2a1.8 1.8 0 1 1 0 3.6 1.8 1.8 0 1 1 0-3.6z',
  snare:
    'M3.4 7.2C3.4 5.2 7.2 3.8 12 3.8s8.6 1.4 8.6 3.4v7.4c0 2-3.8 3.6-8.6 3.6s-8.6-1.6-8.6-3.6z' +
    'M5.2 18.6l.7 3.2h1.5l.5-2.4.7 2.4h1.4l-.8-3.2z' +
    'M10.2 18.8l.6 3.2h1.5l.4-2.5.7 2.5h1.4l-.7-3.2z' +
    'M15.2 18.6l.7 3.2h1.5l.5-2.4.7 2.4h1.3l-.9-3.2z',
  hat:
    'M2.4 9.6C6 6.2 18 6.2 21.6 9.6 18 11.4 6 11.4 2.4 9.6z' +
    'M3.2 11.4C6.6 9.5 17.4 9.5 20.8 11.4 17.4 13.4 6.6 13.4 3.2 11.4z' +
    'M11.1 12.8h1.8V20.2h-1.8zM8.4 20h7.2v1.7H8.4z',
  clap:
    'M2.2 9.2h2.3v5.6H2.2zM5.1 6.6h2.4v8.2H5.1zM8 7.2h2.3v7.6H8z' +
    'M1.6 13.4h9.2c.8 0 1.4.8 1.2 2-.5 2.6-2.8 4.4-6 4.4H2.4c-1 0-1.8-.8-1.8-1.8v-2.6c0-1.1.6-2 1-2z' +
    'M19.5 9.2h2.3v5.6h-2.3zM16.5 6.6h2.4v8.2h-2.4zM13.7 7.2h2.3v7.6h-2.3z' +
    'M13.2 13.4h9.2c.4 0 1 .9 1 2v2.6c0 1-.8 1.8-1.8 1.8h-3.6c-3.2 0-5.5-1.8-6-4.4-.2-1.2.4-2 1.2-2z',
  openhat:
    'M2.2 6.4C6 3.2 18 3.2 21.8 6.4 18 8.2 6 8.2 2.2 6.4z' +
    'M3.2 12.6C6.8 10.6 17.2 10.6 20.8 12.6 17.2 14.8 6.8 14.8 3.2 12.6z' +
    'M11.1 14.4h1.8V20.2h-1.8zM8.4 20h7.2v1.7H8.4z',
  tom:
    'M4.6 6.4h14.8c0 1.6-3.3 2.8-7.4 2.8S4.6 8 4.6 6.4z' +
    'M4.6 7.2v8.2c0 2 3.3 3.4 7.4 3.4s7.4-1.4 7.4-3.4V7.2z' +
    'M10.8 18.6h2.4v3.2h-2.4zM7.2 21.2h9.6v1.6H7.2z',
  cowbell: 'M9.4 1.6h5.2v3H9.4zM6.2 5h11.6l2.8 15.4H3.4zM8.2 14.6h7.6v2.4H8.2z',
  rimshot:
    'M12 22.4a10.4 10.4 0 1 1 0-20.8 10.4 10.4 0 0 1 0 20.8zM12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z' +
    'M0.65 2.35 2.35 0.65l6.5 6.5-1.7 1.7z',
  reverb:
    'M2 9.2h4.2L11.2 4.2v15.6L6.2 14.8H2z' +
    'M13.5 8.7c1.7 1 2.8 2.2 2.8 3.3s-1.1 2.3-2.8 3.3c-.5.3-1.1-.1-1.1-.7 1.1-.8 1.8-1.6 1.8-2.6s-.7-1.8-1.8-2.6c0-.6.6-1 1.1-.7z' +
    'M16.2 5.4c2.9 1.7 4.6 4 4.6 6.6s-1.7 4.9-4.6 6.6c-.5.3-1.1-.1-1.1-.7 2.1-1.4 3.3-3.2 3.3-5.9s-1.2-4.5-3.3-5.9c0-.6.6-1 1.1-.7z',
  delay:
    'M4.6 15.2a2.6 2.6 0 1 1 5.2 0 2.6 2.6 0 1 1-5.2 0zM9.2 14.4V4.8h1.8v9.6z' +
    'M12.4 17.2a2.6 2.6 0 1 1 5.2 0 2.6 2.6 0 1 1-5.2 0zM17 16.4V6.8h1.8v9.6z',
  chorus: 'M2.6 12a4.4 4.4 0 1 1 8.8 0 4.4 4.4 0 1 1-8.8 0zM12.6 12a4.4 4.4 0 1 1 8.8 0 4.4 4.4 0 1 1-8.8 0z',
  drive: 'M13.4 1.4 5.2 13h5.4l-1.8 9.6L19.6 10h-6z',
  cutoff: 'M2.2 17.4h6.4c2.2 0 3.4-1.2 5-4L19.2 5h3v3.4l-6.4 9.4c-1.8 2.6-3.8 4.2-6.8 4.2H2.2z',
  slap: 'M2.2 11.2h19.6v2.8H2.2zM7.4 3.6a3.8 3.8 0 1 1 7.6 0v7.8H7.4z',
  vibrato:
    'M1.4 11.2C3.2 6.4 5.2 6.2 7.2 11.2 9.2 16.2 11.2 16.2 13.2 11.2 15.2 6.2 17.2 6.2 19.2 11.2 20.4 14.2 21.4 15.2 22.8 14.2L22.6 17.4C20.4 19.2 18.6 17.6 17.2 14.4 15.2 9.4 13.2 9.4 11.2 14.4 9.2 19.4 7.2 19.4 5.2 14.4 4 11.6 3 12.6 1.4 14.2Z',
  room: 'M3 4.2h18v15.6H3zM8 8.4h8v7.2H8z',
  reverse: 'M16.6 3.8 4.8 12l11.8 8.2zM17.4 9.4h4.8v5.2h-4.8z',
  loop: 'M12 2.2a9.8 9.8 0 1 1 0 19.6 9.8 9.8 0 1 1 0-19.6zM12 6.6a5.4 5.4 0 1 1 0 10.8 5.4 5.4 0 1 1 0-10.8z',
  erase:
    'M8.2 1.5h7.6v2.2H8.2zM3.6 4.2h16.8v2.4H3.6zM6.4 7.4h11.2l-.9 13.2H7.3zM9.2 10.2h1.8v7H9.2zM13 10.2h1.8v7H13z',
  xmark: 'M5.2 3.6 12 10.4l6.8-6.8 1.8 1.8L13.8 12l6.8 6.8-1.8 1.8L12 13.8l-6.8 6.8-1.8-1.8L10.2 12 3.4 5.4z',
  prev: 'M16 4 6 12l10 8v-3.9L11.4 12 16 7.9z',
  next: 'M8 4l10 8-10 8v-3.9L12.6 12 8 7.9z',
  undo: 'M4 11.2 10.2 5v3.2H15c3.2 0 5.2 2 5.2 4.8V19h-3.4v-5.6c0-1.2-.8-2-1.8-2H10.2v3.2z',
  redo: 'M20 11.2 13.8 5v3.2H9c-3.2 0-5.2 2-5.2 4.8V19h3.4v-5.6c0-1.2.8-2 1.8-2h4.8v3.2z',
  bars: 'M3.2 3h2.8v18H3.2zM10.6 3h2.8v18h-2.8zM18 3h2.8v18H18z',
  done: 'M3.6 12.4 8.8 17.6 20.6 5.4 17.8 2.8 8.8 12.2 6.2 9.6z',
  detail:
    'M4.2 3h2.2v18H4.2zM2.4 7.4h5.8v4.4H2.4z' +
    'M10.9 3h2.2v18h-2.2zM9.1 12.2h5.8v4.4H9.1z' +
    'M17.6 3h2.2v18h-2.2zM15.8 5.2h5.8v4.4h-5.8z',
  notes:
    'M8.6 20.6c-2.7 0-4.6-1.6-4.6-3.6 0-2.1 2-3.5 4.7-3.5 1 0 1.9.2 2.6.7V4.2h2.2V2.4h5.2v2.6h-5.2v8.4c0 2-1.7 3.6-4.7 3.6z',
  chords:
    'M13.4 1.8h2.4v15.4h-2.4z' +
    'M9.6 2.4a3.7 3.7 0 1 1 0 7.4 3.7 3.7 0 1 1 0-7.4z' +
    'M9.6 7.6a3.7 3.7 0 1 1 0 7.4 3.7 3.7 0 1 1 0-7.4z' +
    'M9.6 12.8a3.7 3.7 0 1 1 0 7.4 3.7 3.7 0 1 1 0-7.4z',
  play: 'M8 4.4 19.4 12 8 19.6z',
  stop: 'M6.4 6.4h11.2v11.2H6.4z',
  edit:
    'M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25z' +
    'M20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z',
  scissors:
    'M2.4 6.2a3.8 3.8 0 1 0 7.6 0 3.8 3.8 0 0 0-7.6 0z' +
    'M4.4 6.2a1.8 1.8 0 1 1 3.6 0 1.8 1.8 0 0 1-3.6 0z' +
    'M2.4 17.8a3.8 3.8 0 1 0 7.6 0 3.8 3.8 0 0 0-7.6 0z' +
    'M4.4 17.8a1.8 1.8 0 1 1 3.6 0 1.8 1.8 0 0 1-3.6 0z' +
    'M8.9 8.8l13.1 11.3c.7.6.3 1.6-.6 1.5l-11.3-9.6z' +
    'M8.9 15.2L22 3.9c.7-.6.3-1.6-.6-1.5l-11.3 9.6z',
  /* Help-sheet gesture glyphs: a touch ring, a filling timer, squeeze
     chevrons, a four-way move and a loupe. */
  tap:
    'M12 2.4a9.6 9.6 0 1 0 0 19.2 9.6 9.6 0 0 0 0-19.2zM12 5.4a6.6 6.6 0 1 1 0 13.2 6.6 6.6 0 0 1 0-13.2z' +
    'M12 9.6a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8z',
  hold:
    'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 4.8a7.2 7.2 0 1 1 0 14.4 7.2 7.2 0 0 1 0-14.4z' +
    'M12 12V4.8a7.2 7.2 0 0 1 6.2 10.8z',
  pinch: 'M9.6 5.4 4.8 12l4.8 6.6-1.9 1.4L2 12l5.7-8zM14.4 5.4 19.2 12l-4.8 6.6 1.9 1.4L22 12l-5.7-8z',
  drag: 'M12 1.8 15.6 5.6h-2.4v5h5V8.4L22.2 12l-3.8 3.6v-2.4h-5v5h2.4L12 22.2l-3.6-3.6h2.4v-5h-5v2.4L1.8 12l3.8-3.6v2.4h5v-5H8.4z',
  zoom:
    'M10.4 2.4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM10.4 5a5.4 5.4 0 1 1 0 10.8 5.4 5.4 0 0 1 0-10.8z' +
    'M16.1 14.8l5 5-1.7 1.7-5-5z',
  help: 'M12 2.2a9.8 9.8 0 1 0 0 19.6 9.8 9.8 0 0 0 0-19.6zM12 6.4c-2 0-3.6 1.3-3.6 3h2.4c0-.5.5-.9 1.2-.9s1.2.4 1.2 1c0 1.5-2.6 1.7-2.6 3.9v.8h2.4c0-1.3 2.6-1.9 2.6-4.7 0-1.9-1.6-3.1-3.6-3.1zM10.8 15.9h2.4v2.5h-2.4z',
};

/** The loop icon's center pip — its own node so .is-on can paint it red. */
const LOOP_DOT = 'M12 9.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5z';

const EVENODD = new Set(['kick', 'cowbell', 'rimshot', 'bass', 'room', 'loop', 'erase', 'scissors', 'tap', 'hold', 'zoom', 'help']);
const FILLED = new Set(Object.keys(PATHS));

function svgEl(name) {
  return document.createElementNS('http://www.w3.org/2000/svg', name);
}

/** Oval head, straight stem, one flag: an eighth note, not a scribble. */
function drawEighthNote(svg) {
  const head = svgEl('ellipse');
  head.setAttribute('cx', '8.2');
  head.setAttribute('cy', '17.2');
  head.setAttribute('rx', '4.35');
  head.setAttribute('ry', '3.15');
  head.setAttribute('transform', 'rotate(-28 8.2 17.2)');
  head.setAttribute('fill', 'currentColor');
  const stem = svgEl('rect');
  stem.setAttribute('x', '11.05');
  stem.setAttribute('y', '3.15');
  stem.setAttribute('width', '2.15');
  stem.setAttribute('height', '14.35');
  stem.setAttribute('rx', '0.35');
  stem.setAttribute('fill', 'currentColor');
  const flag = svgEl('path');
  flag.setAttribute('fill', 'currentColor');
  flag.setAttribute('d', 'M13.2 3.2c3.5.35 6.1 2.15 7.3 4.85-2.35-.55-4.55-1.15-7.3-1.45V3.2z');
  svg.append(head, stem, flag);
}

export function chipIcon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ico');
  if (id === 'notes') {
    drawEighthNote(svg);
    return svg;
  }
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[id] || PATHS.synth);
  if (FILLED.has(id) || !PATHS[id]) {
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', EVENODD.has(id) ? 'evenodd' : 'nonzero');
  } else {
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2.4');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
  }
  svg.append(path);
  if (id === 'loop') {
    const dot = svgEl('path');
    dot.setAttribute('d', LOOP_DOT);
    dot.setAttribute('fill', 'currentColor');
    dot.classList.add('rec-dot');
    svg.append(dot);
  }
  return svg;
}

/** Icon plus a label that is allowed to wrap. `detail` is the second line. */
export function paintIconButton(button, iconId, label, detail) {
  button.classList.add('has-icon');
  const text = document.createElement('span');
  text.className = 'chip-label';
  text.append(document.createTextNode(label));
  if (detail) {
    const small = document.createElement('small');
    small.textContent = detail;
    text.append(small);
  }
  button.replaceChildren(chipIcon(iconId), text);
}

/** Replace the words on an icon button without dropping the icon. */
export function setIconLabel(button, label, detail) {
  const text = button?.querySelector('.chip-label');
  if (!text) {
    if (button) button.textContent = label;
    return;
  }
  text.replaceChildren(document.createTextNode(label));
  if (detail) {
    const small = document.createElement('small');
    small.textContent = detail;
    text.append(small);
  }
}
```


## `src/ui/help.js` — 71 lines

```js
/**
 * The help sheet's content, kept as data so new topics slot in without
 * touching markup: each section is a titled list of { icon, keys, text }
 * rows — an existing chip icon, a short gesture tag, one line of what it
 * does. main.js renders this into #help-body once; the sheet itself lives
 * outside the cloned screens so it survives view resets.
 */
import { chipIcon } from './icons.js';

export const HELP_SECTIONS = [
  {
    title: 'Tap or hold',
    items: [
      { icon: 'erase', keys: 'tap · hold', text: 'Tap clears your loop — a held press clears every loop.' },
      { icon: 'bars', keys: 'tap · hold', text: 'Tap resizes the loop. Holding while it grows copies the bars in play into the new ones — notes and drums alike.' },
      { icon: 'prev', keys: 'hold', text: 'The back arrow leaves the session on a hold — or on two quick taps.' },
      { icon: 'undo', keys: 'hold', text: 'Undo and redo light up the notes they would touch while held.' },
      { icon: 'sampler', keys: 'hold', text: 'A pad’s SOLO mutes everything else while held; gate pads play for as long as you press.' },
      { icon: 'bass', keys: 'auto', text: 'The Bass card’s AUTO writes a bass line into your loop from the chords everyone plays — tap again to re-roll. Its notes show and delete like your own.' },
      { icon: 'detail', keys: 'hold', text: 'On the FX pad, holding right of the first lane catches stutter — ¼ to 1/32 picks the rate.' },
      { icon: 'cutoff', keys: 'drag', text: 'On that pad, height rides the filter: up cuts lows, down cuts highs, the middle bypasses.' },
    ],
  },
  {
    title: 'Note roll',
    items: [
      { icon: 'tap', keys: 'tap', text: 'An empty cell writes a note. Tapping a note deletes it.' },
      { icon: 'drag', keys: 'drag', text: 'A strip moves it; its right edge resizes it.' },
      { icon: 'edit', keys: 'select', text: '“select and move”: drag a box over notes to pick them, then drag any one to move them all.' },
      { icon: 'pinch', keys: 'pinch', text: 'Two fingers zoom. One finger on empty space scrolls the tape.' },
      { icon: 'zoom', keys: 'wheel', text: 'Ctrl+scroll zooms at the cursor; Shift+scroll slides sideways.' },
    ],
  },
  {
    title: 'Drum grid',
    items: [
      { icon: 'tap', keys: 'tap', text: 'A cell toggles a hit.' },
      { icon: 'pinch', keys: 'pinch', text: 'Pinch or Ctrl+scroll zooms; a drag scrolls the grid.' },
      { icon: 'bars', keys: 'hold', text: 'Advanced → Loop: holding a longer size stamps the pattern across the added bars.' },
    ],
  },
];

/** Fill #help-body once — the markup never changes between opens. */
export function renderHelp(body) {
  if (!body || body.children.length) return;
  for (const section of HELP_SECTIONS) {
    const block = document.createElement('section');
    block.className = 'help-sec';
    const title = document.createElement('h3');
    title.className = 'help-sec__title';
    title.textContent = section.title;
    const list = document.createElement('ul');
    list.className = 'help-list';
    for (const item of section.items) {
      const row = document.createElement('li');
      row.className = 'help-item';
      row.append(chipIcon(item.icon));
      const keys = document.createElement('span');
      keys.className = 'help-item__keys';
      keys.textContent = item.keys;
      const text = document.createElement('span');
      text.className = 'help-item__text';
      text.textContent = item.text;
      row.append(keys, text);
      list.append(row);
    }
    block.append(title, list);
    body.append(block);
  }
}
```


## `src/ui/install-share.js` — 109 lines

```js
/**
 * Role screen extras: the "Install App to Home Screen" button and a QR
 * that shares this page's URL. The QR library loads lazily from the same
 * CDN the host screen uses.
 */

const QR_SRC = 'https://cdn.jsdelivr.net/gh/davidshimjs/qrcodejs@master/qrcode.min.js';

function loadQrLibrary() {
  return new Promise((resolve, reject) => {
    if (globalThis.QRCode) {
      resolve(globalThis.QRCode);
      return;
    }
    const script = document.createElement('script');
    script.src = QR_SRC;
    script.async = true;
    script.onload = () => resolve(globalThis.QRCode);
    script.onerror = () => reject(new Error('QR library failed to load'));
    document.head.append(script);
  });
}

function isAppleTouch() {
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function isInstalled() {
  return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

async function renderShareQr(box) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  // Same trick as the host QR: the CDN script can take seconds, so the box
  // shows a spinner instead of sitting blank.
  box.classList.add('qr-loading');
  box.textContent = 'QR';
  try {
    const QRCode = await loadQrLibrary();
    box.classList.remove('qr-loading');
    box.replaceChildren();
    new QRCode(box, {
      text: url.toString(),
      width: 132,
      height: 132,
      colorDark: '#1c140c',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.M,
    });
    // qrcode.js swaps its canvas for a data-URI <img> only after an async
    // probe that can stall; do the swap synchronously so the canvas never
    // leaks through at its native size.
    const canvas = box.querySelector('canvas');
    if (canvas) {
      const img = document.createElement('img');
      img.src = canvas.toDataURL('image/png');
      img.alt = 'Scan me!';
      box.replaceChildren(img);
    }
  } catch {
    box.classList.remove('qr-loading');
    box.textContent = url.toString();
  }
}

export function initRoleExtras() {
  const installBtn = document.getElementById('btn-install');
  const installHint = document.getElementById('install-hint');
  const qrBox = document.getElementById('role-qr');
  if (!installBtn || !qrBox) return;

  let deferredPrompt = null;

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installBtn.textContent = 'Installed';
  });

  if (isInstalled()) {
    installBtn.textContent = 'Installed';
  } else if (isAppleTouch()) {
    installHint.textContent = 'On iPhone/iPad: Share → Add to Home Screen.';
    installHint.hidden = false;
  }

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt = null;
      return;
    }
    installHint.textContent = isAppleTouch()
      ? 'On iPhone/iPad: Share → Add to Home Screen.'
      : 'Open the browser menu and choose «Install app» / «Add to Home Screen».';
    installHint.hidden = false;
  });

  renderShareQr(qrBox);
}
```


## `style.css` — 3981 lines

```css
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

* {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

html,
body {
  margin: 0;
  min-height: 100%;
  max-width: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: 'Trebuchet MS', 'Segoe UI', sans-serif;
  -webkit-text-size-adjust: 100%;
  -webkit-tap-highlight-color: transparent;
  overscroll-behavior-x: none;
  overflow-x: hidden;
}

body {
  overflow-x: hidden;
  overflow-y: auto;
  touch-action: pan-y;
}

body[data-view='role'] {
  height: auto;
  min-height: 100%;
}

body[data-view='host'],
body[data-view='controller'] {
  position: relative;
  width: 100%;
  min-height: 100%;
  height: auto;
  overflow-x: hidden;
  overflow-y: auto;
  user-select: none;
  -webkit-user-select: none;
}

.screen {
  min-height: 100%;
  display: none;
}

.screen:not([hidden]) {
  display: flex;
  flex-direction: column;
}

/* ---------- Экран выбора роли ---------- */

.screen--center {
  align-items: center;
  justify-content: center;
  gap: 32px;
  padding: 32px 20px 24px;
  overflow-y: auto;
  background:
    radial-gradient(circle at 8% 12%, rgb(var(--sun-rgb) / 0.55) 0 64px, transparent 66px),
    radial-gradient(circle at 92% 88%, rgb(var(--plant-rgb) / 0.5) 0 78px, transparent 80px),
    var(--bg);
}

.brand {
  text-align: center;
  max-width: 640px;
}

.brand__dot {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 24px var(--accent);
  margin-bottom: 18px;
}

.brand__title {
  margin: 0 0 10px;
  font-size: clamp(30px, 6vw, 46px);
  letter-spacing: -0.02em;
}

.brand__subtitle {
  margin: 0;
  color: var(--text-dim);
  font-size: 16px;
  line-height: 1.5;
}

.role-grid {
  display: grid;
  gap: 18px;
  width: min(880px, 100%);
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
}

.role-card {
  background: var(--bg-elevated);
  border: 3px solid var(--ink);
  border-radius: 20px;
  padding: 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.role-card h2 {
  margin: 0;
  font-size: 22px;
}

.role-card p {
  margin: 0;
  color: var(--text-dim);
  line-height: 1.5;
  flex: 1;
}

.role-lite {
  min-height: 44px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--text-dim);
}

.role-lite input[type='checkbox'] {
  width: 26px;
  height: 26px;
}

.role-footnote {
  color: var(--text-dim);
  font-size: 13px;
  text-align: center;
  margin: 0;
  opacity: 0.8;
}

.role-disclosure {
  width: min(520px, 100%);
}

#ai-disclosure.fx-sheet {
  align-items: center;
}

.disclosure-card p {
  margin: 0;
  color: var(--text-dim);
  line-height: 1.55;
}

.share-block {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  width: min(880px, 100%);
}

.share-block__install {
  width: min(520px, 100%);
}

.share-block__hint {
  margin: -6px 0 0;
  color: var(--text-dim);
  font-size: 13px;
  text-align: center;
}

.share-block__text {
  margin: 6px 0 0;
  color: var(--text-dim);
  font-size: 15px;
  text-align: center;
}

.share-block__qr {
  background: #fff;
  padding: 8px;
  border: 3px solid var(--ink);
  border-radius: 12px;
  line-height: 0;
  color: var(--on-accent);
}

/* The role-screen QR paints at 132px — claim that square up front so the
   card doesn't jump when the image lands. */
.share-block__qr.qr-loading {
  width: 154px;
  height: 154px;
}

.share-block__qr img,
.share-block__qr canvas,
.share-block__qr table {
  display: block;
}

/* While the QR library downloads, the box shows a spinner instead of a
   blank white square — the QR used to pop in with no hint it was coming.
   Every QR box is a white card, so the spinner and label use --on-accent:
   the light --ink ring read as a static blank on white. */
.qr-loading {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 56px;
  padding: 10px;
  line-height: 1.2;
  color: var(--on-accent);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.qr-loading::before {
  content: '';
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 3px solid rgb(28 20 12 / 0.15);
  border-top-color: var(--on-accent);
  animation: splash-spin 0.8s linear infinite;
}

/* A slow sweep crosses the placeholder — the card keeps moving even if the
   spinner stalls, so a cold connect never looks frozen. */
.qr-loading::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(105deg, transparent 32%, rgb(28 20 12 / 0.1) 50%, transparent 68%);
  animation: qr-sweep 1.6s ease-in-out infinite;
}

@keyframes qr-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(100%); }
}

/* Session placeholders pulse until the real code/link land — together with
   the QR sweep the header clearly reads as "still loading". */
.is-pending {
  animation: pending-pulse 1.4s ease-in-out infinite;
}

@keyframes pending-pulse {
  50% { opacity: 0.35; }
}

.join-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.join-form__label {
  font-size: 13px;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}

.join-form__input {
  height: var(--tap);
  border-radius: var(--radius);
  border: 1px solid var(--line);
  background: var(--bg-elevated);
  border-width: 3px;
  color: var(--text);
  font-size: 28px;
  letter-spacing: 0.4em;
  text-align: center;
  text-transform: uppercase;
  font-weight: 600;
}

.join-form__input:focus {
  outline: 2px solid var(--accent-dim);
}

.join-form__error {
  margin: 0;
  color: var(--danger);
  font-size: 14px;
}

/* ---------- Кнопки ---------- */

.btn,
.chip,
.step,
.mix-flag,
[role='button'] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: inherit;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
  -webkit-user-select: none;
  user-select: none;
  /* Taps still fire; a drag starts a scroll instead of eating the gesture.
     Real gesture surfaces (pad, roll keys/notes, sampler pads, sliders,
     .step) re-declare none/pan-y below. */
  touch-action: pan-x pan-y;
}

.btn:disabled,
.btn[aria-disabled='true'],
.chip[aria-disabled='true'],
.step[aria-disabled='true'],
.mix-flag[aria-disabled='true'],
[role='button'][aria-disabled='true'] {
  opacity: 0.45;
  cursor: not-allowed;
  pointer-events: none;
}

.pad,
.pad__canvas,
.roll__note,
.roll__key,
input[type='range'] {
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
  -webkit-user-select: none;
  user-select: none;
  touch-action: none;
}

.btn {
  border: 3px solid var(--ink);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  color: var(--ink);
  font-size: 16px;
  font-weight: 600;
  padding: 8px 14px;
  min-height: 44px;
  height: auto;
  white-space: normal;
  overflow: visible;
  text-align: center;
  line-height: 1.15;
  cursor: pointer;
  transition: transform 0.08s ease, background 0.15s ease, opacity 0.15s ease;
}

.btn:active {
  transform: scale(0.97);
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Busy state while a CDN script downloads (e.g. Tone.js before host entry). */
.btn.is-loading {
  gap: 10px;
}

.btn.is-loading::after {
  content: '';
  width: 16px;
  height: 16px;
  flex: none;
  border-radius: 50%;
  border: 3px solid rgb(var(--ink-rgb) / 0.18);
  border-top-color: var(--ink);
  animation: splash-spin 0.8s linear infinite;
}

.btn--primary,
.btn.is-on {
  background: var(--sun);
  color: var(--on-accent);
}

/* The Rec button's pip glows red only while a take is open. */
.btn.is-on .rec-dot {
  fill: var(--danger);
}

.btn--ghost {
  background: transparent;
  border-color: var(--line);
}

.btn--xl {
  min-height: var(--tap);
  height: auto;
  font-size: 17px;
}

.btn--sm {
  height: 34px;
  font-size: 13px;
  padding: 0 12px;
}

.btn--icon {
  width: 44px;
  padding: 0;
  font-size: 20px;
  background: transparent;
  border-color: var(--line);
}

.btn.has-icon {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: auto;
  max-width: 100%;
  height: auto;
  min-height: 56px;
  padding: 8px 10px;
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
}

.btn.has-icon .ico {
  width: 26px;
  height: 26px;
}

.btn.has-icon .chip-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: visible;
  text-overflow: clip;
  white-space: normal;
  font-size: inherit;
  line-height: 1.15;
}

.roll-actions .btn.has-icon,
.fx-sheet__card > .btn.has-icon,
.seq-pages .btn.has-icon {
  width: 100%;
}

.chip {
  min-height: 48px;
  height: auto;
  padding: 6px 10px;
  border-radius: 18px;
  border: 3px solid var(--ink);
  background: var(--bg-elevated);
  color: var(--ink);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.15;
  white-space: normal;
  overflow: visible;
  text-align: center;
  cursor: pointer;
}

.chip.is-picked {
  box-shadow: inset 0 -5px 0 var(--sun);
}

.chip.is-on {
  background: var(--chip, var(--sun));
  color: var(--on-accent);
}

.chip.has-swatch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.chip.has-swatch::before {
  content: '';
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  border-radius: 4px;
  background: var(--chip, var(--sun));
  border: 2px solid var(--ink);
}

.chip.has-swatch.has-icon {
  flex-direction: column;
  gap: 2px;
}

.chip.has-swatch.has-icon::before {
  width: 10px;
  height: 10px;
}

.chip.is-on.has-swatch::before {
  background: var(--bg-elevated);
}

.ico {
  width: 28px;
  height: 28px;
  display: block;
  flex: 0 0 auto;
}

.chip-label {
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 100%;
  font-size: 13px;
  line-height: 1.1;
  text-align: center;
  white-space: normal;
  overflow: visible;
}

.chip-label small {
  font-size: 11px;
  font-weight: 700;
}

.chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.chips--scroll {
  flex-wrap: nowrap;
  overflow-x: auto;
  scrollbar-width: none;
}

.chips--scroll::-webkit-scrollbar {
  display: none;
}

.chips__label {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-dim);
  width: 100%;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-size: 13px;
  color: var(--text-dim);
  white-space: nowrap;
}

.pill[data-state='online'] {
  color: var(--accent);
  border-color: var(--accent-dim);
}

.pill[data-state='error'] {
  color: var(--danger);
  border-color: var(--danger);
}

/* "connecting…" pulses so a cold backend wake-up reads as progress, not a
   frozen label. */
.pill[data-state='pending'] {
  color: var(--accent-dim);
  border-color: var(--accent-dim);
  animation: pending-pulse 1.4s ease-in-out infinite;
}

/* ---------- Экран хоста ---------- */

.screen--host {
  position: relative;
  min-height: 100%;
  height: auto;
  overflow: visible;
  padding: 0;
}

.host-app {
  min-height: 100%;
  height: auto;
  display: flex;
  flex-direction: column;
  overflow: visible;
}

/* Portrait phone: .host-tools is display:contents, so its children become
   flex items here and can order themselves between the header and the pad. */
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

.topbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--line);
  z-index: 5;
}

.qr-card {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
  cursor: pointer;
  border-radius: 12px;
}

.qr-card:active {
  filter: brightness(0.94);
}

.qr-card:focus-visible {
  outline: 3px solid var(--ink);
  outline-offset: 2px;
}

/* Phones squeeze the header QR below scanning size, so the card is a button:
   one tap opens the share sheet with a big code. */
.qr-card__invite {
  display: none;
}

/* The stamp wrapper anchors the expand badge to the QR's corner — the badge
   is the "tap to enlarge" hint a plain thumbnail doesn't have. */
.qr-card__stamp {
  position: relative;
  flex: 0 0 auto;
}

.qr-card__zoom {
  position: absolute;
  right: -6px;
  bottom: -6px;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--sun);
  color: var(--on-accent);
  border: 2px solid var(--bg-panel);
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
  opacity: 0;
  transform: scale(0.5);
  transition: opacity 0.25s ease, transform 0.25s ease;
  pointer-events: none;
}

/* Only a painted QR earns the badge — over the loading spinner it's noise. */
.qr-card__stamp:has(#host-qr img) .qr-card__zoom {
  opacity: 1;
  transform: scale(1);
}

#host-qr {
  background: #fff;
  padding: 4px;
  border-radius: 10px;
  line-height: 0;
  flex: 0 0 auto;
  color: var(--on-accent);
}

/* The loading placeholder holds the final stamp size from first paint —
   no collapsed sliver, no layout jump when the QR lands. */
#host-qr.qr-loading {
  width: 80px;
  height: 80px;
  line-height: 1.2;
}

/* qrcode.js paints a <canvas> first and swaps it for an <img>. Size the
   canvas too: if the swap stalls, a native-size canvas blows the header
   past the viewport. */
#host-qr img,
#host-qr canvas,
#host-qr table {
  width: 72px !important;
  height: 72px !important;
  display: block;
}

.qr-card__meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.topbar__status {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.topbar__actions {
  display: flex;
  flex-direction: row;
  gap: 6px;
  flex: 0 0 auto;
}

.topbar__actions .btn {
  height: 44px;
  padding: 0 12px;
  font-size: 15px;
}

.topbar__actions .btn.has-icon {
  height: 44px;
  min-height: 44px;
  max-height: 44px;
  gap: 6px;
  padding: 0 12px;
}

.topbar__actions .btn.has-icon .ico {
  width: 18px;
  height: 18px;
}

.export-hint {
  margin: 0;
  color: var(--text-dim);
  font-size: 14px;
}

#export-repeats {
  width: 100%;
  min-height: 52px;
  border: 3px solid var(--ink);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--ink);
  font: inherit;
  font-size: 22px;
  font-weight: 800;
  padding: 0 12px;
}

.roll__key {
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.topbar__eyebrow {
  margin: 0;
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}

.topbar__code {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.16em;
  color: var(--accent);
  line-height: 1.1;
}

.topbar__link {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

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

/* Holding the clear button arms the all-loops wipe. */
.play-bar .btn--icon.is-arming,
.btn--icon.is-arming {
  background: rgba(196, 81, 44, 0.28);
  border-color: #c4512c;
  animation: clear-arm 0.6s linear forwards;
}

@keyframes clear-arm {
  from { box-shadow: inset 0 0 0 0 rgba(196, 81, 44, 0.7); }
  to { box-shadow: inset 0 0 0 26px rgba(196, 81, 44, 0.7); }
}

/* Holding a length control on a grow arms the copy: same timed fill as
   clear-all, but amber — it duplicates bars, it destroys nothing. */
.is-arming--dup {
  background: rgb(var(--sun-rgb) / 0.22);
  border-color: var(--sun);
  animation: dup-arm 0.6s linear forwards;
}

@keyframes dup-arm {
  from { box-shadow: inset 0 0 0 0 rgb(var(--sun-rgb) / 0.6); }
  to { box-shadow: inset 0 0 0 30px rgb(var(--sun-rgb) / 0.6); }
}

.play-bar .chip-label {
  font-size: 15px;
}

/* Narrow phones: Notes/Chords and Rec were clipping at the chip edges, so
   the mode pair takes its own row — second, right above the pad. */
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

/* In the export sheet the format name is the action button, not a label. */
.export-format .inst-carousel__name {
  cursor: pointer;
  justify-content: center;
}

.drum-sec__row {
  display: flex;
  align-items: stretch;
  gap: 8px;
}

.drum-sec__mix {
  flex: 0 0 112px;
}

.drum-sec__open {
  flex: 1 1 auto;
  min-width: 0;
}

.host-pad {
  border-radius: 0;
  border-left: none;
  border-right: none;
}

.pad-stage {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  min-width: 0;
}

/* Must out-specify `.pad { height: 100% }` — otherwise the pad collapses to
   the canvas's intrinsic bitmap height and the grid stripes end early. */
.pad-stage .host-pad {
  flex: 0 0 auto;
  height: 56vh;
  min-height: 300px;
}

.pad-mode {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: var(--bg-panel);
  border: 3px solid var(--ink);
  border-radius: 14px;
  touch-action: pan-y;
}

.pad-stage .pad-mode {
  border-radius: 0;
  border-left: none;
  border-right: none;
  border-top: none;
}

.pad-mode__chips {
  display: flex;
  flex: 1 1 auto;
  gap: 6px;
}

.pad-mode__chips .chip {
  flex: 1 1 0;
  min-width: 76px;
  min-height: 48px;
  padding: 6px 16px;
  font-weight: 800;
  gap: 8px;
}

.pad-mode__chips .chip .ico {
  width: 20px;
  height: 20px;
}

.pad-mode__chips .chip .chip-label {
  font-size: inherit;
}

/* Portrait: contents, not a box — the tempo panel lifts above the play-bar
   with flex order while every other child stays below the pad. */
.host-tools {
  display: contents;
  min-width: 0;
}

.host-tools > * {
  border-top: 1px solid rgb(var(--ink-rgb) / 0.28);
  padding: 10px;
  min-width: 0;
}

.host-tools > :first-child {
  border-top: none;
}

.tool-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: stretch;
}

.tool-row .chip {
  flex: 1 1 72px;
  min-width: 0;
  min-height: 52px;
  height: auto;
  padding: 6px 6px;
}

/* Preset chips keep a readable minimum and wrap onto as many rows as the
   width allows — a squeezed single row clipped every label to letters. */
.drum-presets .chip {
  flex: 1 1 84px;
  min-width: 0;
  padding-left: 2px;
  padding-right: 2px;
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tool-row__label {
  flex: 0 0 auto;
  align-self: center;
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}

.tool-block__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.tool-block__head h2 {
  margin: 0;
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}

.tool-block__head .tool-row {
  flex: 1;
  justify-content: flex-end;
}

.tool-block__head .chip {
  flex: 0 1 auto;
  min-height: 40px;
}

.root-picker {
  display: none;
  align-items: center;
  gap: 8px;
}

.root-picker .chip {
  flex: 0 0 72px;
  min-height: 48px;
  font-size: 20px;
}

#root-name {
  flex: 1;
  text-align: center;
  font-size: 28px;
  font-weight: 700;
  letter-spacing: 0.12em;
}

.host-tools .chips--roots {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 6px;
}

.host-tools .chips--roots .chip {
  width: 100%;
  min-height: 44px;
  padding: 0;
}

@media (max-width: 899px) {
  .host-tools .root-picker {
    display: flex;
  }

  .host-tools .chips--roots {
    display: none;
  }
}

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

.effect-row {
  display: flex;
  gap: 6px;
  min-width: 0;
}

.effect-row > .tool-row {
  flex: 1;
  min-width: 0;
}

.seq-pages {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin-top: 4px;
}

.seq-page {
  width: 100%;
  min-height: 44px;
}

#btn-drums {
  min-height: 52px;
  padding: 6px 10px;
  font-size: 17px;
  font-weight: 800;
}

@media (max-width: 899px) {
  .topbar {
    min-width: 0;
    /* Slimmer header chrome keeps the QR, code and Invite label on the row. */
    gap: 6px;
    padding-left: 8px;
    padding-right: 8px;
  }

  /* On a phone only the room code stays: every status is already surfaced
     elsewhere (sound overlay, disabled Play), and the pills overflowed the
     header onto the code. */
  .topbar__eyebrow,
  .topbar__link,
  #host-socket-status,
  #host-audio-status,
  #host-peers,
  #drum-source {
    display: none;
  }

  .topbar__status {
    flex-wrap: wrap;
  }

  .qr-card__meta {
    overflow: hidden;
  }

  .qr-card__invite {
    display: inline-block;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent-dim);
    white-space: nowrap;
  }

  #host-qr img,
  #host-qr canvas,
  #host-qr table {
    width: 56px !important;
    height: 56px !important;
  }

  #host-qr.qr-loading {
    width: 64px;
    height: 64px;
  }

  .topbar__code {
    font-size: 18px;
    letter-spacing: 0.1em;
  }

  .topbar__actions .btn {
    height: 40px;
    padding: 0 10px;
    font-size: 13px;
    white-space: nowrap;
  }

  .pill {
    height: 24px;
    font-size: 11px;
    flex: 0 0 auto;
  }

  .host-tools {
    padding-left: 8px;
    padding-right: 8px;
  }

}

/* Tight phones (≈420px and under): the stamp shrinks a notch and buttons
   squeeze so the QR, code and Invite label all stay visible on one row. */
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
  .topbar__actions .btn--icon {
    width: 38px;
  }

  .topbar__actions {
    gap: 4px;
  }

  .topbar__actions .btn {
    padding: 0 7px;
    font-size: 12px;
  }
}

/* Narrow phones: a slimmer quiet zone lets the invite QR keep its width —
   at 28px padding it clamped well below the intended 72vw. */
@media (max-width: 560px) {
  .share-qr {
    padding: 16px;
  }

  .share-qr.qr-loading {
    width: calc(var(--qr-edge) + 38px);
  }
}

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

  #host-qr img,
  #host-qr canvas,
  #host-qr table {
    width: 104px !important;
    height: 104px !important;
  }

  #host-qr.qr-loading {
    width: 112px;
    height: 112px;
  }

  .topbar__actions .btn {
    height: 48px;
    font-size: 16px;
    padding: 0 16px;
  }

  .topbar__code {
    font-size: 28px;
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
    grid-row: 3;
    min-height: 0;
    overflow-y: auto;
    border-left: 1px solid var(--line);
    overscroll-behavior: contain;
  }

  /* Same two columns for the guest screen. */
  #controller-screen:not([hidden]) {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(380px, 0.9fr);
    grid-template-rows: auto auto minmax(0, 1fr);
    height: 100dvh;
  }

  .controller-bar {
    grid-column: 1 / -1;
    grid-row: 1;
  }

  #controller-play-bar {
    grid-column: 1 / -1;
    grid-row: 2;
  }

  .pad-wrap {
    grid-column: 1;
    grid-row: 3;
    height: auto;
    min-height: 0;
    max-height: none;
    padding-bottom: 12px;
  }

  .controller-foot {
    grid-column: 2;
    grid-row: 3;
    min-height: 0;
    max-height: none;
    overflow-y: auto;
    border-left: 1px solid var(--line);
    overscroll-behavior: contain;
    padding-bottom: 12px;
  }
}

.sequencer {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  /* Steps start after the sticky label column: label width + row gap. */
  --seq-label-w: 132px;
}

.seq-tape {
  position: relative;
  min-width: 0;
  overflow: auto;
  /* The grid pans and pinch-zooms manually — the browser must not steal the gesture. */
  touch-action: none;
  overscroll-behavior: contain;
}

.seq-gridlines {
  position: absolute;
  top: 0;
  bottom: 0;
  left: var(--seq-label-w, 132px);
  width: 0;
  pointer-events: none;
  z-index: 1;
}

.seq-beatline,
.seq-barline {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 0;
  pointer-events: none;
}

.seq-beatline {
  border-left: 1px solid rgb(var(--ink-rgb) / 0.34);
  transform: translateX(-0.5px);
}

.seq-barline {
  border-left: 4px solid var(--ink);
  transform: translateX(-2px);
}

.seq-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: max-content;
  min-height: 48px;
}

.seq-ruler__marks,
.seq-row__steps {
  display: flex;
  gap: 3px;
  width: max-content;
}

.seq-ruler {
  height: 28px;
  align-items: flex-end;
}

.seq-ruler-spacer {
  height: 28px;
}

.seq-ruler__bar {
  flex: 0 0 auto;
  font-size: 14px;
  font-weight: 800;
  line-height: 1;
}

.seq-row__label {
  position: sticky;
  left: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 128px;
  flex: 0 0 128px;
  height: 48px;
  padding: 0 6px;
  background: var(--bg-elevated);
  border-right: 2px solid var(--ink);
  color: var(--ink);
  font-weight: 800;
  font-size: 15px;
  white-space: nowrap;
}

.seq-row__label .ico {
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
}

.seq-row__short {
  display: none;
}

/* Taps write cells; drags on cells pan the tape manually — no native scroll. */
.seq-row__steps .step {
  touch-action: none;
}

.seq-scroll {
  display: block;
  box-sizing: border-box;
  width: calc(100% - var(--seq-label-w, 132px) - 4px);
  margin: 8px 4px 0 var(--seq-label-w, 132px);
  min-height: 18px;
  height: 18px;
}

.seq-scroll.is-empty {
  visibility: hidden;
}

.step {
  width: 44px;
  height: 48px;
  min-height: 48px;
  flex: 0 0 44px;
}

.roll {
  width: 100%;
  max-height: 46vh;
  min-height: 180px;
  overflow: auto;
  overscroll-behavior: contain;
  /* One finger pans both axes, two fingers pinch-zoom — handled in JS. */
  touch-action: none;
  border: 3px solid var(--ink);
  border-radius: 16px;
  background: var(--bg-elevated);
  scroll-padding-top: 26px;
}

.roll__sheet {
  display: grid;
  position: relative;
}

.roll__corner {
  position: sticky;
  top: 0;
  left: 0;
  z-index: 5;
  background: var(--bg-panel);
  border-right: 2px solid var(--ink);
  border-bottom: 2px solid var(--ink);
}

.roll__keys {
  position: sticky;
  left: 0;
  z-index: 4;
  background: var(--bg-panel);
  border-right: 2px solid var(--ink);
}

.roll__key {
  position: absolute;
  left: 0;
  right: 0;
  height: 28px;
  display: flex;
  align-items: center;
  padding-left: 4px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.roll__key.is-c {
  font-weight: 800;
}

.roll__key.is-sharp {
  color: rgb(var(--ink-rgb) / 0.55);
  background: rgb(var(--ink-rgb) / 0.06);
}

.roll__key.is-blocked {
  opacity: 0.38;
  color: rgb(var(--ink-rgb) / 0.4);
}

.roll__row {
  position: absolute;
  left: 0;
  right: 0;
  height: 28px;
  background: var(--bg-elevated);
  border-bottom: 1px solid rgb(var(--ink-rgb) / 0.16);
  pointer-events: none;
  z-index: 0;
}

.roll__row.is-blocked {
  background:
    repeating-linear-gradient(-45deg, transparent 0 7px, rgb(var(--ink-rgb) / 0.06) 7px 9px),
    var(--row-blocked);
  border-bottom: none;
}

.roll__ruler {
  position: sticky;
  top: 0;
  /* Above every strip — a dragged or selected note slides under the ruler. */
  z-index: 4;
  height: 26px;
  background: var(--bg-panel);
  border-bottom: 2px solid var(--ink);
}

.roll__bar {
  position: absolute;
  top: 2px;
  font-size: 13px;
  font-weight: 700;
  padding-left: 6px;
}

.roll__beat {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgb(var(--ink-rgb) / 0.22);
  transform: translateX(-50%);
  pointer-events: none;
  z-index: 1;
}

.roll__beat--bar {
  width: 2px;
  background: rgb(var(--ink-rgb) / 0.55);
}

.roll__grid {
  position: relative;
  background: var(--bg-elevated);
  /* Strips stay inside the note field — a drag or a wrap-around tail never
     paints over the time ruler or the keys column. */
  overflow: hidden;
}

.roll__empty {
  margin: 12px;
  font-size: 16px;
  pointer-events: none;
}

.roll__note.is-selected {
  outline: 3px solid var(--ink);
  outline-offset: 1px;
  z-index: 3;
}

.roll__note.is-remote {
  border-style: dashed;
  opacity: 0.78;
}

.roll__note.is-undo-preview {
  outline: 3px solid rgb(var(--sun-rgb) / 0.9);
  outline-offset: 1px;
  z-index: 3;
}

.roll__marquee {
  position: absolute;
  z-index: 5;
  border: 2px solid var(--ink);
  background: rgba(224, 161, 46, 0.28);
  pointer-events: none;
}

.roll__note {
  position: absolute;
  z-index: 2;
  justify-content: flex-start;
  height: 22px;
  border: 2px solid var(--ink);
  border-radius: 7px;
  color: var(--text-on-color);
  font-size: 12px;
  font-weight: 700;
  text-align: left;
  padding: 0 18px 0 4px;
  touch-action: none;
  overflow: hidden;
  white-space: nowrap;
}

.roll__resize {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 22px;
  touch-action: none;
  z-index: 1;
}

.roll__resize::before {
  content: '';
  position: absolute;
  top: 3px;
  bottom: 3px;
  right: 4px;
  width: 4px;
  border-radius: 2px;
  background: var(--bg-elevated);
}

/* Rows squeezed past readable height: keep the strip, drop the caption. */
.roll__note.is-tiny {
  font-size: 0;
  padding: 0 6px 0 2px;
  border-width: 1px;
  border-radius: 4px;
}

/* Vertical zoom scrollbar: a zero-size grid item pinned by sticky top/right
   to the scrollport corner — the thumb's edges stretch the row height. */
.roll__vscroll {
  grid-column: 1 / -1;
  grid-row: 1 / -1;
  justify-self: end;
  align-self: start;
  width: 0;
  height: 0;
  position: sticky;
  top: 0;
  right: 0;
  z-index: 8;
  pointer-events: none;
}

.roll__vtrack {
  position: absolute;
  top: 0;
  right: 0;
  width: 17px;
  background: rgb(var(--ink-rgb) / 0.1);
  border-left: 1px solid rgb(var(--ink-rgb) / 0.18);
  pointer-events: auto;
}

.roll__vthumb {
  position: absolute;
  right: 2px;
  width: 13px;
  border-radius: 6px;
  background: rgb(var(--ink-rgb) / 0.42);
  cursor: grab;
  pointer-events: auto;
  touch-action: none;
}

.roll__vthumb:active {
  cursor: grabbing;
  background: rgb(var(--ink-rgb) / 0.6);
}

.roll__vgrip {
  position: absolute;
  left: 0;
  right: 0;
  height: 9px;
  cursor: ns-resize;
}

.roll__vgrip--top {
  top: 0;
}

.roll__vgrip--bottom {
  bottom: 0;
}

.roll__vgrip::after {
  content: '';
  position: absolute;
  left: 3px;
  right: 3px;
  height: 2px;
  border-radius: 1px;
  background: rgb(var(--ink-rgb) / 0.75);
}

.roll__vgrip--top::after {
  top: 2px;
}

.roll__vgrip--bottom::after {
  bottom: 2px;
}

/* Touch zooms by pinch — the grip edges are too small for fingers. */
@media (pointer: coarse) {
  .roll__vscroll {
    display: none;
  }
}

.roll__playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 2px;
  background: #c4512c;
  transform: translateX(-50%);
  pointer-events: none;
  z-index: 4;
}

.roll-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.roll-actions .btn {
  min-height: 56px;
  font-size: 18px;
}

.note-tape {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 72px;
}

.note-tape__empty {
  margin: 0;
  font-size: 16px;
}

.note-card {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 64px;
  height: auto;
  padding: 8px 12px;
  border-radius: 16px;
  border: 3px solid var(--ink);
  background: var(--bg-elevated);
  color: var(--ink);
  font-weight: 700;
  text-align: left;
  white-space: normal;
  line-height: 1.2;
}

.note-card .chip-label {
  flex: 1;
  min-width: 0;
}

.note-card__x {
  flex: 0 0 auto;
  padding: 6px 8px;
  border-radius: 10px;
  background: var(--sun);
}

.step {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  height: 44px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg-elevated);
  border-width: 3px;
  padding: 0;
  cursor: pointer;
  color: var(--ink);
  font-size: 18px;
  font-weight: 700;
}

.step[data-beat='true'] {
  background: var(--bg-panel);
}

.step[data-bar='true'] {
  box-shadow: none;
}

.step.is-on {
  background: var(--sun);
  border-color: var(--ink);
  color: var(--on-accent);
}

.step.is-triplet {
  background: var(--warn);
  border-color: var(--ink);
}

.step.is-playing {
  outline: 2px solid var(--warn);
  outline-offset: 1px;
}

.seq-row[data-track] { --row-soft: color-mix(in srgb, var(--row) 20%, var(--bg-elevated)); }
.seq-row[data-track='kick'] { --row: #c4473a; }
.seq-row[data-track='snare'] { --row: #e0a12e; }
.seq-row[data-track='hat'] { --row: #2f8f55; }
.seq-row[data-track='openhat'] { --row: #1c7c88; }
.seq-row[data-track='clap'] { --row: #e07a3d; }
.seq-row[data-track='tom'] { --row: #7a4ea3; }
.seq-row[data-track='cowbell'] { --row: #3a6ea5; }
.seq-row[data-track='rimshot'] { --row: #c14f8f; }

.seq-row[data-track] .seq-row__label {
  background: var(--row-soft);
  color: var(--ink);
  box-shadow: inset 7px 0 0 var(--row);
}

.seq-row[data-track] .step,
.seq-row[data-track] .step[data-beat='true'] {
  background: var(--row-soft);
  border: 3px solid var(--ink);
  color: var(--ink);
}

.seq-row[data-track] .step.is-on {
  background: var(--row);
  border-color: var(--ink);
  color: var(--text-on-color);
}

.seq-row[data-track='snare'] .step.is-on {
  color: var(--on-accent);
}

.seq-row[data-track] .step.is-triplet {
  background: var(--ink);
  color: var(--row-soft);
  border-color: var(--ink);
}

/* Repeat mode: cells past the source bars are mirror copies. */
.seq-row[data-track] .step.is-mirror {
  border-style: dashed;
}

.seq-ruler__bar.is-mirror {
  opacity: 0.55;
}

.seq-hint {
  margin: 2px 0 6px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  opacity: 0.65;
}

/* Big tappable checkbox row that opens the advanced drum controls. */
.adv-check {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 52px;
  font-weight: 800;
  font-size: 16px;
  touch-action: manipulation;
  cursor: pointer;
}

.adv-check input[type='checkbox'] {
  width: 30px;
  height: 30px;
  flex: 0 0 auto;
  margin: 0;
  accent-color: var(--ink);
}

.drum-adv {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px;
  border: 3px solid var(--ink);
  border-radius: 16px;
  background: var(--bg-elevated);
}

.drum-adv[hidden] {
  display: none;
}

.drum-pitch {
  margin: 0;
}

.event-log {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 34px;
  overflow: hidden;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--text-dim);
}

.event-log li b {
  color: var(--accent);
  font-weight: 600;
}

/* ---------- Экран контроллера ---------- */

.screen--controller {
  position: relative;
  min-height: 100dvh;
  height: auto;
  overflow: visible;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  gap: 0;
  touch-action: pan-y;
  user-select: none;
  -webkit-user-select: none;
}

.controller-bar,
.controller-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  flex: 0 0 auto;
}

.controller-bar__modes {
  margin-left: auto;
  display: flex;
  gap: 8px;
}

.controller-foot {
  flex-direction: column;
  align-items: stretch;
  gap: 0;
  padding-bottom: 12px;
}

.controller-foot > * {
  border-top: 1px solid rgb(var(--ink-rgb) / 0.28);
  padding-top: 10px;
  padding-bottom: 10px;
}

.pad-wrap {
  flex: 0 0 auto;
  height: 56vh;
  min-height: 280px;
  padding: 0 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pad-wrap > .pad {
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
}

.pad {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: 20px;
  border: 1px solid var(--line);
  background:
    linear-gradient(180deg, rgb(var(--plant-rgb) / 0.18) 0%, transparent 42%),
    var(--bg-elevated);
  border: 4px solid var(--ink);
  overflow: hidden;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.pad__canvas {
  position: relative;
  z-index: 2;
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.pad__pulse {
  position: absolute;
  left: 50%;
  top: 50%;
  z-index: 1;
  width: min(52%, 240px);
  aspect-ratio: 1;
  border-radius: 50%;
  pointer-events: none;
  background: radial-gradient(circle, rgba(255, 220, 130, 0.55) 0%, rgb(var(--sun-rgb) / 0.3) 46%, rgb(var(--sun-rgb) / 0) 76%);
  filter: blur(30px);
  opacity: 0;
  transform: translate(-50%, -50%);
  animation-name: none;
}

.pad.is-pulsing .pad__pulse {
  animation-name: pad-beat;
  animation-duration: calc(var(--beat-seconds, 0.625s) * 4);
  animation-timing-function: linear;
  animation-iteration-count: infinite;
  animation-delay: var(--pulse-delay, 0s);
}

/* While a take is open the pad heart burns red-pink instead of sun —
   the same beat-locked pulse, so recording reads at a glance. */
.pad.is-recording .pad__pulse {
  background: radial-gradient(circle, rgba(255, 105, 152, 0.6) 0%, rgba(255, 64, 118, 0.3) 46%, rgba(255, 64, 118, 0) 76%);
  animation-name: pad-beat;
  animation-duration: calc(var(--beat-seconds, 0.625s) * 4);
  animation-timing-function: linear;
  animation-iteration-count: infinite;
  animation-delay: var(--pulse-delay, 0s);
}

@keyframes pad-beat {
  0% { opacity: 0.94; transform: translate(-50%, -50%) scale(0.9); }
  9% { opacity: 0.28; transform: translate(-50%, -50%) scale(1.06); }
  20% { opacity: 0.06; transform: translate(-50%, -50%) scale(1.12); }
  25% { opacity: 0.5; transform: translate(-50%, -50%) scale(0.92); }
  34% { opacity: 0.16; transform: translate(-50%, -50%) scale(1.04); }
  45% { opacity: 0.04; transform: translate(-50%, -50%) scale(1.1); }
  50% { opacity: 0.5; transform: translate(-50%, -50%) scale(0.92); }
  59% { opacity: 0.16; transform: translate(-50%, -50%) scale(1.04); }
  70% { opacity: 0.04; transform: translate(-50%, -50%) scale(1.1); }
  75% { opacity: 0.5; transform: translate(-50%, -50%) scale(0.92); }
  84% { opacity: 0.16; transform: translate(-50%, -50%) scale(1.04); }
  95% { opacity: 0; transform: translate(-50%, -50%) scale(1.1); }
  100% { opacity: 0; transform: translate(-50%, -50%) scale(1.1); }
}

.pad__hint {
  position: absolute;
  inset: auto 10px 10px;
  z-index: 2;
  margin: 0;
  text-align: center;
  color: var(--text-dim);
  font-size: 13px;
  line-height: 1.2;
  pointer-events: none;
  transition: opacity 0.2s ease;
}

.pad.is-active .pad__hint,
.pad.is-locked .pad__hint {
  opacity: 0;
}

.pad.is-locked {
  pointer-events: none;
}

.bar-readout {
  position: absolute;
  top: 12px;
  left: 14px;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  pointer-events: none;
}

.bar-label {
  margin: 0;
  font-size: clamp(28px, 6vw, 52px);
  font-weight: 800;
  letter-spacing: -0.03em;
  line-height: 1;
  text-shadow: 3px 3px 0 var(--bg-elevated);
}

.beat-dots {
  display: flex;
  gap: 10px;
}

.beat-dot {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  box-sizing: border-box;
  background: var(--bg-elevated);
  border: 3px solid var(--ink);
}

.beat-dot.is-on {
  background: var(--ink);
}

.harmony-label {
  position: absolute;
  inset: 0 12% 8%;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  font-size: clamp(40px, 9vw, 84px);
  font-weight: 700;
  letter-spacing: -0.04em;
  line-height: 0.95;
  text-align: center;
  pointer-events: none;
  text-shadow: 3px 3px 0 var(--bg-elevated);
}

.y-zones {
  position: absolute;
  top: 12px;
  right: 10px;
  bottom: 12px;
  z-index: 2;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  pointer-events: none;
  color: var(--text-dim);
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.y-zones span.is-active {
  color: var(--ink);
  font-weight: 700;
  text-shadow: 0 0 10px rgb(var(--sun-rgb) / 0.9);
}

/* ---------- Sampler pads ---------- */

/* The grid replaces the touchpad surface; it must win over [hidden]. */
.sampler {
  position: absolute;
  inset: 0;
  z-index: 3;
}

.sampler[hidden] {
  display: none;
}

/* License strip — the pad's own hint owns the top; this sits in the
   12px bottom padding of the grid, under the last pad row. */
.sampler-note {
  position: absolute;
  bottom: 1px;
  left: 12px;
  right: 12px;
  margin: 0;
  text-align: center;
  font-size: 9px;
  line-height: 1;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--danger);
  pointer-events: none;
}

.sampler-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  grid-template-rows: repeat(3, minmax(0, 1fr));
  gap: 8px;
  width: 100%;
  height: 100%;
  padding: 12px;
  padding-top: 44px;
  box-sizing: border-box;
}

.sampler-pad {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  border: 3px solid var(--ink);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--ink);
  font: inherit;
  font-weight: 800;
  font-size: clamp(13px, 3.4vw, 18px);
  letter-spacing: 0.04em;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  cursor: pointer;
  transition:
    transform 0.06s ease,
    background 0.06s ease,
    color 0.06s ease,
    box-shadow 0.06s ease;
}

.sampler-pad__badge {
  font-size: 11px;
  font-weight: 700;
  color: rgb(var(--ink-rgb) / 0.6);
  min-height: 13px;
}

/* Gate pads: a soft pill at the bottom hints that the sound lasts only
   while the pad is held — a quick tap would otherwise look broken. */
.sampler-pad__hold {
  position: absolute;
  left: 50%;
  bottom: 6px;
  transform: translateX(-50%);
  padding: 1px 7px 2px;
  border-radius: 999px;
  background: rgba(124, 83, 184, 0.32);
  color: #e4d7f7;
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.12em;
  line-height: 1.4;
  pointer-events: none;
}

.sampler-pad--empty {
  background: rgb(var(--ink-rgb) / 0.05);
  border-style: dashed;
  border-color: rgb(var(--ink-rgb) / 0.35);
  opacity: 0.55;
  cursor: default;
}

/* Held finger: the pad sinks and lights — the classic sampler look. */
.sampler-pad.is-lit {
  background: #7c53b8;
  color: var(--text-on-color);
  transform: scale(0.95);
  box-shadow: inset 0 3px 0 rgba(0, 0, 0, 0.22);
}

.sampler-pad.is-lit .sampler-pad__badge {
  color: rgba(255, 246, 228, 0.85);
}

.sampler-pad.is-lit .sampler-pad__hold {
  background: rgba(255, 246, 228, 0.22);
  color: var(--text-on-color);
}

/* Amber SOLO: light pill + dark text keeps the hint readable. */
.sampler-pad--solo.is-lit .sampler-pad__hold {
  background: rgba(255, 246, 228, 0.35);
  color: var(--on-accent);
}

/* Trigger flash from loop playback or remote hits — lighter than the hold. */
.sampler-pad.is-hit:not(.is-lit) {
  background: var(--sampler-hit);
}

.sampler-pad--solo {
  background: var(--ink);
  color: var(--bg);
}

.sampler-pad--solo.is-lit {
  background: #e0a12e;
  color: var(--on-accent);
}

.sampler-pad.is-bump {
  animation: pad-bump 0.16s ease;
}

@keyframes pad-bump {
  0% { transform: scale(1); }
  40% { transform: scale(0.94); }
  100% { transform: scale(1); }
}

/* Tune mode: tunable pads get a violet ring; the dragged pad stays raised. */
.sampler.is-editing .sampler-pad--sample {
  box-shadow: inset 0 0 0 2px rgba(124, 83, 184, 0.55);
}

.sampler.is-editing .sampler-pad.is-editing {
  border-color: #7c53b8;
  box-shadow:
    inset 0 0 0 2px #7c53b8,
    0 4px 0 rgb(var(--shadow-rgb) / 0.3);
}

/* Edit mode: the selected pad keeps its ring, the rest stay plain tappable
   pickers — every tap re-aims the editor panel. */

/* Edit mode's erase handle: a corner ✕ on every sample pad. It is a real
   element (not ::after) so taps are hit-tested separately from the pad's
   tuning drag — and the grid ignores it mid-gesture. */
.sampler-pad__x {
  display: none;
  position: absolute;
  top: -9px;
  right: -9px;
  width: 30px;
  height: 30px;
  border-radius: 9px;
  border: 3px solid #c4512c;
  background: var(--bg-elevated);
  color: #c4512c;
  font-size: 17px;
  font-weight: 900;
  line-height: 24px;
  text-align: center;
  cursor: pointer;
  touch-action: none;
  box-shadow: 0 2px 0 rgb(var(--shadow-rgb) / 0.28);
  z-index: 2;
}

/* The ✕ only shows on pads that actually hold recorded hits — an empty
   pad has nothing to wipe, so it stays clean for tuning. */
.sampler.is-editing .sampler-pad--sample.has-hits .sampler-pad__x {
  display: block;
}

.sampler-pad__x:active {
  background: #c4512c;
  color: var(--text-on-color);
}

.sampler-pad.is-erase {
  animation: pad-erase 0.22s ease;
}

/* The sampler edit button carries only the pencil — it covers both the
   tune drag and the hit wipe, so no ✕ needed. */
.sample-edit-btn .ico {
  width: 20px;
  height: 20px;
}

@media (max-width: 480px) {
  .sample-edit-btn .chip-label {
    display: none;
  }
}

@keyframes pad-erase {
  0% { background: var(--bg-elevated); }
  40% { background: #c4512c; color: var(--text-on-color); transform: scale(0.94); }
  100% { background: var(--bg-elevated); }
}

/* The pad can never record while an edit layer is up — Rec reads as off. */
.btn.is-off {
  opacity: 0.38;
}

/* ---------- Sample editor panel ----------
   Fixed overlay that rides over the tools column in landscape/desktop and
   docks as a bottom sheet in portrait. Lives outside .pad (which clips) so
   quiet-touch can reach its buttons and sliders. */
/* Portrait (default): a plain block right below the pad — it scrolls with
   the page and can never cover a cell. Landscape/desktop docks it inside
   the tools column (sticky at its top) via the media query below; the JS
   remounts the node on the same breakpoint. */
.sampler-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px calc(14px + env(safe-area-inset-right)) 14px calc(14px + env(safe-area-inset-left));
  background: var(--bg-elevated);
  border: 4px solid var(--ink);
  border-left: none;
  border-right: none;
}

/* Ordered like the pad block, later in the DOM → lands right under it. The
   pad-mode strip already carries the divider border — no double line. */
.host-app > .sampler-editor {
  order: 4;
  border-top: none;
}

.sampler-editor[hidden] {
  display: none;
}

/* Sample picker: ◀ name ▶ — tapping the name auditions the pick. */
.sampler-editor__carousel {
  display: flex;
  align-items: stretch;
  gap: 8px;
  flex: 0 0 auto;
}

.sampler-editor__arrow {
  flex: 0 0 52px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}

.sampler-editor__arrow .ico {
  width: 22px;
  height: 22px;
}

.sampler-editor__name {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 52px;
  border: 3px solid var(--ink);
  border-radius: 12px;
  background: var(--sun);
  color: var(--on-accent);
  font-weight: 800;
  font-size: 18px;
  letter-spacing: 0.06em;
  cursor: pointer;
  transition: transform 0.08s ease;
}

.sampler-editor__name:active {
  transform: scale(0.97);
}

/* Sampler violet on the slider tracks, same family as the pad rings. */
.sampler-editor .fx-slider {
  --chip: #7c53b8;
  flex: 0 0 auto;
}

.sampler-editor .fx-slider input[type='range']:disabled {
  opacity: 0.4;
  pointer-events: none;
}

/* Reset | Done sit on one bottom row — Done reads as the primary action. */
.sampler-editor__actions {
  display: flex;
  gap: 8px;
  flex: 0 0 auto;
}

.sampler-editor__actions > * {
  flex: 1 1 0;
  min-width: 0;
}

/* Wide portrait: a centered card instead of an edge-to-edge strip. */
@media (orientation: portrait) and (min-width: 600px) {
  .sampler-editor {
    width: min(560px, calc(100vw - 24px));
    margin: 0 auto;
    border: 4px solid var(--ink);
    border-radius: 20px;
  }
}

/* Short landscape screens: compress the panel so Reset/Done stay inside. */
@media (orientation: landscape) and (max-height: 560px) {
  .sampler-editor {
    gap: 6px;
  }

  .sampler-editor__name,
  .sampler-editor__arrow {
    min-height: 40px;
  }

  .sampler-editor__arrow {
    flex-basis: 40px;
  }

  .sampler-editor .fx-slider {
    font-size: 13px;
  }

  .sampler-editor .fx-slider input[type='range'] {
    height: 36px;
  }

  .sampler-editor .fx-slider input[type='range']::-webkit-slider-runnable-track {
    height: 20px;
  }

  .sampler-editor .fx-slider input[type='range']::-webkit-slider-thumb {
    width: 32px;
    height: 32px;
    margin-top: -8px;
  }

  .sampler-editor .btn {
    min-height: 40px;
  }

  .sampler-editor .btn.has-icon {
    min-height: 40px;
  }
}

/* Landscape phone or desktop: the tools column sits right of the pad — the
   editor is its first item, pinned to the column's top by position: sticky
   while the rest of the tools scroll underneath. It never covers the pad,
   so the pad keeps filling its side of the grid. */
@media (min-width: 1024px) and (min-height: 640px), (orientation: landscape) and (max-height: 560px) and (pointer: coarse) {
  .sampler-editor {
    position: sticky;
    top: 6px;
    z-index: 6;
    flex: 0 0 auto;
    margin: 8px;
    border: 4px solid var(--ink);
    border-radius: 20px;
    box-shadow: -6px 0 0 rgb(var(--shadow-rgb) / 0.25);
    padding: 12px 14px 14px;
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  /* As the column's new first child it would lose its top border to the
     `.host-tools > :first-child` cleanup — put the frame back. */
  .host-tools > .sampler-editor:first-child {
    border-top: 4px solid var(--ink);
  }
}

/* In sampler mode the pad's note chrome would sit on top of the pads. */
.pad.is-sampler .bar-readout,
.pad.is-sampler .harmony-label,
.pad.is-sampler .y-zones {
  display: none;
}

/* The hint moves up top, over the empty first pad row. */
.pad.is-sampler .pad__hint {
  inset: 8px 10px auto;
}

/* Lane rows in the note roll: pad names instead of pitch labels. */
.roll__key--lane {
  justify-content: center;
  padding-left: 0;
  color: #7c53b8;
  font-size: 12px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

/* Collapsible settings sections: the head always shows the current value,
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

/* Compact button living inside a section head, next to the current value —
   Edit notes for the instruments section. */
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

/* The selected card fills with its instrument colour, but the frame stays
   the plain black border every card has — colour lives only inside. */
.inst-card.is-on {
  background: color-mix(in srgb, var(--inst, #e2b43a) 30%, var(--bg-elevated));
}

/* The card is the frame; the name inside stays plain text with a swatch.
   Selection is the card's gold ring, so the pick keeps no fill either. */
.inst-card__pick,
.inst-card__pick.is-on {
  width: 100%;
  min-height: 56px;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

/* The pick chip stays transparent when the card is on, so the generic
   is-on rule that dims a swatch onto --bg-elevated would erase the
   instrument colour here — the square keeps --chip inside cards. */
.inst-card .chip.is-on.has-swatch::before {
  background: var(--chip, var(--sun));
}

.inst-card__mix {
  gap: 6px;
}

/* MORE keeps the plain beige button look even on the tinted selected card —
   the ghost background would otherwise pick up the instrument colour. */
.inst-card__more {
  width: 100%;
  min-height: 48px;
  background: var(--bg-elevated);
}

/* AUTO (bass card) shares MORE's plain look — it is an action, not a toggle:
   each tap rolls a new line into the loop. */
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
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.master-repeat__label {
  font-size: 20px;
  font-weight: 800;
}

.key-pill {
  font-weight: 700;
}

.splash {
  position: fixed;
  z-index: 8;
  left: 0;
  right: 0;
  bottom: 0;
  top: 96px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgb(var(--bg-rgb) / 0.92);
}

.splash--guest {
  top: 64px;
}

.splash--full {
  top: 0;
  z-index: 60;
}

.splash__card {
  width: min(440px, 100%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
  background: var(--bg-elevated);
  border: 4px solid var(--ink);
  border-radius: 20px;
  padding: 24px 20px;
}

.splash__card h2 {
  margin: 0;
  font-size: 24px;
}

.splash__card p {
  margin: 0;
  color: var(--text-dim);
  line-height: 1.45;
}

.splash__error {
  color: var(--danger) !important;
  font-weight: 600;
}

.splash__spinner {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  border: 4px solid rgba(255, 255, 255, 0.14);
  border-top-color: var(--accent);
  animation: splash-spin 0.8s linear infinite;
}

.splash .btn {
  width: 100%;
}

@keyframes splash-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (min-width: 900px) {
  .splash {
    top: 132px;
  }
}

@media (max-height: 920px) {
  .event-log {
    display: none;
  }
}

#btn-erase-notes,
#controller-erase {
  grid-column: 1 / -1;
}

.fx-sheet {
  position: fixed;
  inset: 0;
  z-index: 7;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 12px;
  background: rgb(var(--bg-rgb) / 0.72);
}

.fx-sheet--stage {
  align-items: stretch;
  justify-content: stretch;
  padding: 0;
  background: var(--bg);
}

.fx-sheet--stage .fx-sheet__card {
  width: 100%;
  max-width: none;
  height: 100%;
  max-height: 100%;
  border: 0;
  border-radius: 0;
  padding: 8px 8px calc(8px + env(safe-area-inset-bottom));
  /* The card itself scrolls when the header stack (presets, Advanced panel)
     outgrows the screen — the grid keeps a floor so it never collapses. */
  overflow-x: hidden;
  overflow-y: auto;
  min-height: 0;
}

.fx-sheet--stage .roll {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
  height: auto;
}

.fx-sheet--stage .sequencer {
  flex: 1 1 auto;
  /* Rows must stay tappable even when the Advanced panel eats the height —
     below the floor the card scrolls instead of the tape vanishing. */
  min-height: 280px;
}

.fx-sheet--stage .seq-tape {
  flex: 1 1 auto;
  height: 100%;
  max-height: 100%;
}

.stage-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.stage-head h2 {
  margin: 0;
  flex: 1 1 auto;
  min-width: 0;
  font-size: 22px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stage-head .btn {
  min-height: 48px;
  min-width: 88px;
}

@media (max-width: 400px) {
  .stage-head .btn {
    min-width: 64px;
  }
}

.stage-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex: 0 0 auto;
}

.select-move {
  flex: 1 1 100%;
  height: auto;
  max-height: none;
  min-height: 44px;
  white-space: normal;
  font-size: 16px;
}

.select-move.is-on,
#host-notes-sheet .stage-bar .select-move.is-on,
#controller-notes-sheet .stage-bar .select-move.is-on {
  background: var(--sun);
  color: var(--on-accent);
  border-color: var(--ink);
}

.stage-bar .btn,
.stage-bar .btn.has-icon,
#host-notes-sheet .stage-bar .btn,
#controller-notes-sheet .stage-bar .btn {
  flex: 1 1 0;
  width: auto;
  min-width: 0;
  min-height: 44px;
  height: 44px;
  max-height: 44px;
  padding: 0 6px;
  font-size: 14px;
  overflow: hidden;
}

/* Icon over a short label beats a wrapped word at 44px. */
.stage-bar .btn.has-icon {
  flex-direction: column;
  gap: 0;
  padding: 2px;
}

.stage-bar .btn.has-icon .ico {
  width: 16px;
  height: 16px;
}

.stage-bar .btn .chip-label {
  font-size: 11px;
  line-height: 1.15;
  white-space: nowrap;
}

#host-notes-sheet .stage-bar .select-move,
#controller-notes-sheet .stage-bar .select-move {
  flex: 1 1 100%;
  width: 100%;
  height: auto;
  max-height: none;
  min-height: 48px;
  font-size: 16px;
  white-space: normal;
}

.fx-sheet__card {
  width: min(560px, 100%);
  max-height: 100%;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg-elevated);
  border: 4px solid var(--ink);
  border-radius: 20px;
  padding: 16px;
}

.fx-sheet__card h2 {
  margin: 0;
  font-size: 22px;
}

/* Invite sheet: the header QR is too small to scan on a phone, so the
   full-size code lives here on a white card with a wide quiet zone. */
#host-share-sheet.fx-sheet {
  align-items: center;
  /* Above the "Sound is off" splash: a scanned QR must never hide under it. */
  z-index: 9;
}

.fx-sheet__card.share-sheet {
  align-items: center;
  text-align: center;
}

/* Help sheet: one card for every topic section, icon rows kept sparse. */
.help-card {
  gap: 12px;
}

.help-card .stage-head {
  flex: 0 0 auto;
}

.help-body {
  overflow-y: auto;
  min-height: 0;
}

.help-sec + .help-sec {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 2px solid rgb(var(--ink-rgb) / 0.14);
}

.help-sec__title {
  margin: 0 0 6px;
  font-size: 13px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}

.help-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.help-item {
  display: grid;
  grid-template-columns: 26px 64px 1fr;
  align-items: center;
  gap: 10px;
}

.help-item .ico {
  width: 22px;
  height: 22px;
  color: var(--sun);
}

.help-item__keys {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--accent);
  border: 1.5px solid rgb(var(--sun-rgb) / 0.45);
  border-radius: 8px;
  padding: 3px 0;
  text-align: center;
}

.help-item__text {
  font-size: 14px;
  line-height: 1.35;
  color: var(--text);
}

.share-qr {
  /* The QR edge is a var so the box, the painted image and the loading
     placeholder all agree on the same size. */
  --qr-edge: min(72vw, 60dvh, 320px);
  background: #fff;
  padding: 28px;
  border: 3px solid var(--ink);
  border-radius: 16px;
  line-height: 0;
  color: var(--on-accent);
  /* Edge + padding could outgrow the card on a narrow phone — clamp instead
     of letting the QR clip under the card's overflow. */
  max-width: 100%;
}

#host-qr-big img,
#host-qr-big canvas,
#host-qr-big table {
  width: var(--qr-edge) !important;
  max-width: 100%;
  /* Square source: auto height keeps the aspect when max-width clamps. */
  height: auto !important;
  aspect-ratio: 1;
  display: block;
}

/* Same trick as the header stamp: the loading box pre-claims the painted
   size so the sheet doesn't reflow when the QR lands. */
.share-qr.qr-loading {
  width: calc(var(--qr-edge) + 62px);
  max-width: 100%;
  aspect-ratio: 1;
  line-height: 1.2;
}

.share-sheet__code {
  margin: 0;
  font-size: 34px;
  font-weight: 800;
  letter-spacing: 0.18em;
  color: var(--accent-dim);
  line-height: 1.1;
}

.share-sheet__link {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  color: var(--text-dim);
  word-break: break-all;
  user-select: text;
  -webkit-user-select: text;
}

.fx-sliders {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.fx-slider {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-weight: 700;
}

.fx-slider__group {
  margin: 6px 0 0;
  font-size: 13px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.fx-slider input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 48px;
  background: transparent;
}

.fx-slider input[type='range']::-webkit-slider-runnable-track {
  height: 28px;
  background: var(--chip, var(--sun));
  border: 3px solid var(--ink);
  border-radius: 999px;
}

.fx-slider input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 44px;
  height: 44px;
  margin-top: -11px;
  border-radius: 12px;
  background: var(--bg-elevated);
  border: 3px solid var(--ink);
}

.fx-slider--octave span {
  font-size: 22px;
}

.fx-slider--octave input[type='range'] {
  height: 68px;
}

.fx-slider--octave input[type='range']::-webkit-slider-runnable-track {
  height: 36px;
}

.fx-slider--octave input[type='range']::-webkit-slider-thumb {
  width: 58px;
  height: 58px;
  margin-top: -14px;
}

@media (max-height: 740px) {
  .controller-foot .chip,
  .inst-card__more {
    min-height: 52px;
  }
}

.pad.host-pad {
  border-radius: 0;
  border-left: none;
  border-right: none;
}

.controller-bar {
  flex-wrap: wrap;
  min-height: 56px;
}

#controller-transport {
  margin-left: auto;
}

#controller-transport .ico {
  margin: 0 auto;
}

#controller-transport.is-on {
  box-shadow: 0 0 0 2px var(--sun), 0 0 16px var(--sun);
}

.controller-bar .chip,
.controller-foot .chip {
  min-height: 52px;
  height: auto;
  font-size: 14px;
}

.controller-bar__modes .chip {
  min-width: 76px;
}

#controller-status,
#controller-key {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

#controller-status {
  max-width: 42vw;
}

.controller-foot .chips--roots {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 6px;
  width: 100%;
}

.controller-foot .chips--roots .chip {
  width: 100%;
  min-height: 48px;
  padding: 0 2px;
}

.chips--scales {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  width: 100%;
  gap: 6px;
}

.chips--scales .chip {
  width: 100%;
}

/* Phone lying on its side: a compact header + play bar + pad in the left
   column, the settings sections in a scrollable right column. pointer:coarse
   keeps a short desktop window out of this layout. */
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

  /* Moved into the play-bar in landscape: Back, Play, Rec, the mode chips
     and the sampler Edit all read as square icon buttons — the row stays
     airy and nothing clips. 44px squares keep the whole row visible. */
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
    flex: 0 0 44px;
    width: 44px;
    min-width: 44px;
    padding: 0;
    margin-left: 0;
  }

  .play-bar__modes {
    flex: 0 0 auto;
    gap: 4px;
  }

  .play-bar__modes .chip {
    flex: 0 0 44px;
    width: 44px;
    min-width: 44px;
    padding: 0;
  }

  .play-bar__modes .chip .chip-label,
  .play-bar #btn-transport .chip-label,
  .play-bar #controller-transport .chip-label,
  .play-bar #btn-loop .chip-label,
  .play-bar #controller-loop .chip-label,
  .play-bar #host-sample-edit .chip-label,
  .play-bar #controller-sample-edit .chip-label {
    display: none;
  }

  /* Narrow side column: instruments read as a plain list there. The Edit
     notes head button goes icon-only so the fold chevron stays on screen. */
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

  /* The tempo strip stacks in the narrow column: loop length on its own
     row, then the BPM chips wrapped under it. */
  .host-app .tempo-panel {
    flex-wrap: wrap;
  }

  .host-app .tempo-panel__bars {
    flex: 1 1 100%;
    min-width: 0;
  }

  .host-app .tempo-panel__bpm {
    flex: 1 1 100%;
    flex-wrap: nowrap;
  }

  .host-app .tempo-panel__bpm .chip {
    flex: 1 1 0;
    min-width: 0;
    min-height: 44px;
  }

  /* Guest screen: same split. The controller bar (session name, key pill)
     is portrait-only — Play and Back are moved into the play-bar by JS. */
  .screen--controller:not([hidden]) {
    display: grid;
    grid-template-columns: minmax(0, 7fr) minmax(240px, 3fr);
    grid-template-rows: auto minmax(0, 1fr);
    height: 100dvh;
    min-height: 0;
    overflow: hidden;
  }

  .controller-bar {
    display: none;
  }

  #controller-play-bar {
    grid-column: 1;
    grid-row: 1;
  }

  .pad-wrap {
    grid-column: 1;
    grid-row: 2;
    height: auto;
    min-height: 0;
    max-height: none;
    padding: 0 8px 8px;
  }

  .controller-foot {
    grid-column: 2;
    grid-row: 1 / -1;
    min-height: 0;
    max-height: none;
    overflow-y: auto;
    border-left: 1px solid var(--line);
    overscroll-behavior: contain;
    padding-bottom: 12px;
  }

  .controller-foot > :first-child {
    border-top: none;
  }

  .controller-foot .chip,
  .pad-mode__chips .chip,
  .seq-page,
  .btn.has-icon {
    min-height: 44px;
    height: auto;
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
  }

  /* Slimmer pad-mode row buys the pad extra height while staying tappable. */
  .pad-mode {
    padding: 3px 8px;
  }

  .pad-mode__chips .chip {
    min-height: 40px;
    min-width: 64px;
    padding: 3px 10px;
  }

  .tool-block,
  .sequencer,
  .seq-tape,
  .seq-labels,
  .roll,
  .fx-row {
    min-width: 0;
    max-width: 100%;
  }

  /* Stage sheets: chrome shrinks so the editor grid owns the space. */
  .fx-sheet--stage .fx-sheet__card {
    gap: 6px;
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
  }

  .fx-sheet--stage .inst-carousel__arrow {
    flex-basis: 40px;
    min-width: 40px;
    min-height: 40px;
  }

  .fx-sheet--stage .inst-carousel__name {
    min-height: 40px;
  }

  .fx-sheet--stage .stage-head .btn {
    min-height: 40px;
    min-width: 64px;
  }

  #host-notes-sheet .stage-bar .btn,
  #controller-notes-sheet .stage-bar .btn,
  .fx-sheet--stage .stage-bar .btn {
    min-height: 40px;
    height: 40px;
    max-height: 40px;
  }

  #host-notes-sheet .stage-bar .select-move,
  #controller-notes-sheet .stage-bar .select-move {
    flex: 1 1 0;
    width: auto;
    min-height: 40px;
    font-size: 13px;
  }

  /* Stage sheets split like the host screen: the editor grid owns the left
     column at full height, its controls ride a right rail. The editor is
     sticky so an open Advanced panel scrolls only the rail. */
  .fx-sheet--stage .fx-sheet__card {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(196px, 30%);
    column-gap: 10px;
  }

  .fx-sheet--stage .fx-sheet__card > * {
    grid-column: 2;
    min-width: 0;
    align-self: start;
  }

  .fx-sheet--stage .roll,
  .fx-sheet--stage .sequencer {
    grid-column: 1;
    grid-row: 1 / -1;
    position: sticky;
    top: 0;
    height: calc(100dvh - 12px - env(safe-area-inset-bottom));
    min-height: 0;
    max-height: none;
  }

  #host-notes-sheet .fx-sheet__card,
  #controller-notes-sheet .fx-sheet__card {
    grid-template-rows: min-content minmax(0, 1fr);
  }

  #host-drums-sheet .fx-sheet__card,
  #controller-drums-sheet .fx-sheet__card {
    grid-template-rows: repeat(5, min-content) minmax(0, 1fr);
  }

  .fx-sheet--stage .stage-head {
    flex-wrap: wrap;
  }

  .fx-sheet--stage .stage-bar {
    align-content: flex-start;
  }

  /* The rail is ~1/3 of the card: buttons go two-up, the mode toggle keeps
     a full row. These must restate the id-scoped portrait flex values. */
  #host-notes-sheet .stage-bar .btn,
  #controller-notes-sheet .stage-bar .btn,
  .fx-sheet--stage .stage-bar .btn {
    flex: 1 1 40%;
  }

  #host-notes-sheet .stage-bar .select-move,
  #controller-notes-sheet .stage-bar .select-move {
    flex: 1 1 100%;
  }

  .splash {
    top: 0;
    padding: 8px;
  }
}

/* Any short landscape window: keep the sheets usable — two-column invite,
   capped note roll, tighter cards. */
@media (orientation: landscape) and (max-height: 560px) {
  .fx-sheet {
    padding: 8px;
  }

  .fx-sheet__card {
    max-height: calc(100dvh - 16px);
    overflow: auto;
  }

  /* Sideways invite: stack the QR beside the code, link, and Done —
     a tall single column would push them below the fold. */
  .fx-sheet__card.share-sheet {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    column-gap: 16px;
    align-items: center;
  }

  .fx-sheet__card.share-sheet h2,
  .fx-sheet__card.share-sheet .seq-hint {
    grid-column: 1 / -1;
  }

  .share-qr {
    grid-row: 3 / span 3;
    padding: 16px;
    --qr-edge: min(30vw, 52dvh, 320px);
  }

  .share-qr.qr-loading {
    width: calc(var(--qr-edge) + 38px);
  }

  .roll {
    max-height: min(40dvh, 210px);
    min-height: 112px;
  }

  .fx-sheet.fx-sheet--stage {
    padding: 0;
  }

  .fx-sheet--stage .fx-sheet__card {
    max-height: 100%;
    overflow-x: hidden;
    overflow-y: auto;
  }

  .fx-sheet--stage .roll {
    max-height: none;
    min-height: 0;
  }

  .fx-sheet--stage .sequencer {
    min-height: 200px;
  }
}

@media (max-width: 899px) {
  .seq-row__label {
    width: 128px;
    flex-basis: 128px;
    font-size: 13px;
  }
}

/* Small screens: short voice names, narrow label column, more room for steps. */
@media (max-width: 640px) {
  .sequencer {
    --seq-label-w: 60px;
  }

  .seq-row__label {
    width: 56px;
    flex-basis: 56px;
    gap: 4px;
    padding: 0 4px;
    font-size: 12px;
  }

  .seq-row__label .ico {
    width: 16px;
    height: 16px;
  }

  .seq-row__name {
    display: none;
  }

  .seq-row__short {
    display: inline;
  }
}

.seq-tape.edge-left,
.roll.edge-left {
  box-shadow: inset 14px 0 0 -9px rgb(var(--shadow-rgb) / 0.85), inset 28px 0 18px -14px rgb(var(--shadow-rgb) / 0.35);
}

.seq-tape.edge-right,
.roll.edge-right {
  box-shadow: inset -14px 0 0 -9px rgb(var(--shadow-rgb) / 0.85), inset -28px 0 18px -14px rgb(var(--shadow-rgb) / 0.35);
}

.seq-tape.edge-left.edge-right,
.roll.edge-left.edge-right {
  box-shadow:
    inset 14px 0 0 -9px rgb(var(--shadow-rgb) / 0.85),
    inset -14px 0 0 -9px rgb(var(--shadow-rgb) / 0.85),
    inset 28px 0 18px -14px rgb(var(--shadow-rgb) / 0.35),
    inset -28px 0 18px -14px rgb(var(--shadow-rgb) / 0.35);
}

.host-tools.edge-top,
.controller-foot.edge-top {
  box-shadow: inset 0 14px 0 -9px rgb(var(--shadow-rgb) / 0.85), inset 0 28px 18px -14px rgb(var(--shadow-rgb) / 0.35);
}

.host-tools.edge-bottom,
.controller-foot.edge-bottom {
  box-shadow: inset 0 -14px 0 -9px rgb(var(--shadow-rgb) / 0.85), inset 0 -28px 18px -14px rgb(var(--shadow-rgb) / 0.35);
}

.host-tools.edge-top.edge-bottom,
.controller-foot.edge-top.edge-bottom {
  box-shadow:
    inset 0 14px 0 -9px rgb(var(--shadow-rgb) / 0.85),
    inset 0 -14px 0 -9px rgb(var(--shadow-rgb) / 0.85),
    inset 0 28px 18px -14px rgb(var(--shadow-rgb) / 0.35),
    inset 0 -28px 18px -14px rgb(var(--shadow-rgb) / 0.35);
}

body.page-edge-top::before,
body.page-edge-bottom::after {
  content: '';
  position: fixed;
  left: 0;
  right: 0;
  height: 22px;
  z-index: 6;
  pointer-events: none;
}

body.page-edge-top::before {
  top: 0;
  background: linear-gradient(to bottom, rgb(var(--shadow-rgb) / 0.4), transparent);
}

body.page-edge-bottom::after {
  bottom: 0;
  background: linear-gradient(to top, rgb(var(--shadow-rgb) / 0.4), transparent);
}
```
