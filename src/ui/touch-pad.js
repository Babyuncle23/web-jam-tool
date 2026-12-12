/**
 * XY touch pad — guest devices (and the host monitor, in read-only mode).
 * Pointer Events only, so a mouse, a pen and up to N fingers behave the same.
 * Coordinates are normalised: x ∈ [0,1] left→right, y ∈ [0,1] bottom→top.
 */

import { CHORD_ZONE_EDGES } from '../audio/synth.js';
import { FX_PAD_DIVISIONS, FX_DUB_DIVISIONS } from '../audio/effects.js';

/** ~45 Hz is the cap: finer than the ear or the eye needs, far cheaper than 60. */
const THROTTLE_MS = 22;

/** Below this the move is inaudible and invisible, so it never leaves the device. */
const MIN_DELTA = 0.002;

/** Milliseconds between the OS's pointer stamp and the handler running — the
 * input lag a capture stamp must price in. Read off the event's own
 * timeStamp so a queued handler counts its whole wait; epoch-style stamps
 * (legacy engines) read negative → 0, and an 80 ms cap keeps a pathological
 * backlog from back-dating a tap past the take it belongs to. */
export function inputLagMs(event) {
  const stamp = event?.timeStamp;
  if (!Number.isFinite(stamp)) return 0;
  return Math.min(80, Math.max(0, performance.now() - stamp));
}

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
  /** X-zone count for the crossing bypass (0 = off): a finger crossing a
   * zone edge emits immediately instead of waiting out the throttle. */
  #zoneCount = 0;
  #lastZone = new Map();
  /** @type {Map<number, { x: number, y: number }>} */
  #pointers = new Map();
  #bound = {};
  /** Geometry cache: listeners only invalidate, the rect re-reads lazily. */
  #rect = null;
  #rectObserver = null;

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

    // No getBoundingClientRect inside scroll: handlers only drop the cache,
    // the rect is re-measured at the next gesture (or read) instead.
    this.#bound.invalidate = () => {
      this.#rect = null;
    };
    this.#rectObserver = new ResizeObserver(this.#bound.invalidate);
    this.#rectObserver.observe(this.#element);
    window.addEventListener('resize', this.#bound.invalidate, { passive: true });
    window.addEventListener('orientationchange', this.#bound.invalidate, { passive: true });
    // capture — the pad can sit inside a nested scroller, scroll doesn't bubble.
    window.addEventListener('scroll', this.#bound.invalidate, { passive: true, capture: true });
    // Pinch-zoom / visual-viewport pans shift clientX without a window resize.
    window.visualViewport?.addEventListener('resize', this.#bound.invalidate, { passive: true });
    window.visualViewport?.addEventListener('scroll', this.#bound.invalidate, { passive: true });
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
      this.#handlers.onEnd?.({ id: String(pointerId), ...point, type: 'up', lagMs: 0 });
    }
  }

  /** Live throttle retune — the Lite rig uses it for a coarser move rate. */
  setThrottleMs(ms) {
    this.#throttleMs = Math.max(1, Number(ms) || THROTTLE_MS);
  }

  /**
   * Arm the zone-crossing bypass: with n > 0 the X axis is split into n
   * zones, and a move that lands in a different zone than the last emitted
   * one fires #emitMove on the spot, dropping any pending throttle timer.
   * The FX pad uses it so a division edge re-taps the roll at pointer rate.
   */
  setZoneBypassCount(n) {
    this.#zoneCount = Math.max(0, Math.floor(Number(n) || 0));
    if (!this.#zoneCount) this.#lastZone.clear();
  }

  #zoneOf(point) {
    return Math.min(this.#zoneCount - 1, Math.max(0, Math.floor(point.x * this.#zoneCount)));
  }

  toNormalised(event) {
    const rect = (this.#rect ??= this.#element.getBoundingClientRect());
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
    // One fresh read per gesture start: the element can shift without
    // resizing (a sibling bar inserting above it) and no scroll/resize
    // event fires for that, so a cached rect would silently skew the
    // hit zones. The move path keeps using this rect, so forced reflows
    // stay limited to pointerdown.
    this.#rect = this.#element.getBoundingClientRect();
    const point = { ...this.toNormalised(event), direction: 'down' };
    this.#pointers.set(event.pointerId, point);
    this.#lastSent.set(event.pointerId, performance.now());
    this.#lastPoint.set(event.pointerId, point);
    this.#lastDirection.set(event.pointerId, 'down');
    if (this.#zoneCount) this.#lastZone.set(event.pointerId, this.#zoneOf(point));
    this.#handlers.onStart?.({ id: String(event.pointerId), ...point, type: 'down', lagMs: inputLagMs(event) });
  }

  #onMove(event) {
    if (!this.#pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = { ...this.toNormalised(event), lagMs: inputLagMs(event) };
    this.#pointers.set(event.pointerId, point);
    if (!this.#hasMoved(event.pointerId, point)) return;

    // A zone edge outranks the throttle window — drop the pending emit so
    // the crossing lands now, not one slot late.
    if (this.#zoneCount) {
      const zone = this.#zoneOf(point);
      const last = this.#lastZone.get(event.pointerId);
      if (last !== undefined && zone !== last) {
        clearTimeout(this.#pendingTimer.get(event.pointerId));
        this.#pendingTimer.delete(event.pointerId);
        this.#pendingPoint.delete(event.pointerId);
        this.#emitMove(event.pointerId, point);
        return;
      }
    }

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
    if (this.#zoneCount) this.#lastZone.set(pointerId, this.#zoneOf(payload));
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
    this.#handlers.onEnd?.({ id: String(event.pointerId), ...point, type: 'up', lagMs: inputLagMs(event) });
  }

  #forget(pointerId) {
    clearTimeout(this.#pendingTimer.get(pointerId));
    this.#pointers.delete(pointerId);
    this.#lastSent.delete(pointerId);
    this.#lastPoint.delete(pointerId);
    this.#lastDirection.delete(pointerId);
    this.#lastZone.delete(pointerId);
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
      this.#handlers.onEnd?.({ id: String(pointerId), ...point, type: 'up', lagMs: 0 });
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
    this.#rectObserver?.disconnect();
    window.removeEventListener('resize', this.#bound.invalidate);
    window.removeEventListener('orientationchange', this.#bound.invalidate);
    window.removeEventListener('scroll', this.#bound.invalidate, { capture: true });
    for (const pointerId of [...this.#pointers.keys()]) {
      const point = this.#pointers.get(pointerId);
      this.#forget(pointerId);
      this.#handlers.onEnd?.({ id: String(pointerId), ...point, type: 'up', lagMs: 0 });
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
  /** FX pad sub-mode: 'roll' (stutter×filter), 'grit' (crush×wah), 'dub'. */
  #fxMode = 'roll';
  #frame = null;
  #glow = null;
  /** Cue mode repaints the finger warmth cyan — private practice reads
   *  differently at a glance. Rebuilt on toggle, zero per-frame cost. */
  #cue = false;
  #grid = null;
  #size = { width: 0, height: 0 };
  #resizeTimer = null;
  #onResize;
  /** Cap on devicePixelRatio — lite paints fewer pixels per frame. 0/∞ = native. */
  #maxRatio;
  /** The constructor's cap — setLite dips below it, never above. */
  #baseMaxRatio;
  /** Lite: flat finger dot, baked note layer, ~30 fps paint cap. */
  #lite;
  #marksLayer = null;
  #paintTimer = null;
  #lastPaint = 0;
  /** Covered pad (fullscreen sheet / SMP grid): no repaints, one on uncover. */
  #paused = false;
  #dirty = false;
  /** Scale-label rail config — pure metadata from padScaleColumns(). */
  #scaleGrid = { columns: [], dimmed: false, visible: false };
  /** Per-column label geometry kept from #buildGrid for the touch highlight. */
  #labelMeta = [];
  #labelFontSize = 11;

  constructor(canvas, { columns = 12, maxRatio = 0, lite = false } = {}) {
    this.#canvas = canvas;
    // NB: no desynchronized hint — on mobile GPUs the low-latency path can
    // render the overlay opaque black instead of compositing it.
    this.#ctx = canvas.getContext('2d');
    this.#columns = columns;
    this.#lite = Boolean(lite);
    this.#maxRatio = Number(maxRatio) > 0 ? Number(maxRatio) : Infinity;
    this.#baseMaxRatio = this.#maxRatio;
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

  /** Which FX mapping the pad draws while #mode === 'fx'. */
  setFxMode(mode) {
    const next = ['grit', 'dub'].includes(mode) ? mode : 'roll';
    if (next === this.#fxMode) return;
    this.#fxMode = next;
    this.#buildGrid();
    this.#schedule();
  }

  /**
   * The bottom rail of scale labels, baked into the grid layer. `columns`
   * comes from padScaleColumns() — the renderer keeps no music theory.
   * `dimmed` drops the whole layer to 0.65× (Chords, except bass);
   * `visible: false` wipes it for SMP/FX.
   */
  setScaleGrid({ columns, dimmed, visible } = {}) {
    const list = Array.isArray(columns) ? columns.slice(0, this.#columns) : [];
    const next = {
      columns: list,
      dimmed: Boolean(dimmed),
      visible: visible !== false && list.length > 0,
    };
    const prev = this.#scaleGrid;
    if (
      prev.visible === next.visible &&
      prev.dimmed === next.dimmed &&
      prev.columns.length === next.columns.length &&
      prev.columns.every((col, i) => col.label === list[i].label && col.role === list[i].role)
    ) {
      return;
    }
    this.#scaleGrid = next;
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
    const previousRatio = this.#ratio();
    this.#lite = next;
    // Lite caps the backing store at 1.5× — the marks layer bakes in both
    // modes now, so only a real ratio change needs a rebuild.
    this.#maxRatio = next ? Math.min(this.#baseMaxRatio, 1.5) : this.#baseMaxRatio;
    if (!next && !this.#glow) this.#buildGlow();
    if (this.#ratio() !== previousRatio) this.resize();
    else this.#schedule();
  }

  /** Swap the warm glow for the cyan cue palette. Lite mode skips the sprite
   *  (it draws flat dots) — only its fills recolor. */
  setCueMode(cue) {
    const next = Boolean(cue);
    if (next === this.#cue) return;
    this.#cue = next;
    if (!this.#lite) this.#buildGlow();
    this.#schedule();
  }

  /**
   * A fullscreen sheet (Notes/Drums) or the SMP grid hides the pad entirely:
   * scheduled work just marks the canvas dirty, and uncovering repaints once.
   */
  setPaused(paused) {
    const next = Boolean(paused);
    if (next === this.#paused) return;
    this.#paused = next;
    if (next) {
      if (this.#frame) cancelAnimationFrame(this.#frame);
      this.#frame = null;
      clearTimeout(this.#paintTimer);
      this.#paintTimer = null;
      this.#dirty = true;
      return;
    }
    if (!this.#dirty) return;
    this.#dirty = false;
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
    const cue = this.#cue;
    const gradient = ctx.createRadialGradient(GLOW_RADIUS, GLOW_RADIUS, 2, GLOW_RADIUS, GLOW_RADIUS, GLOW_RADIUS);
    gradient.addColorStop(0, cue ? 'rgba(18, 181, 203, 0.95)' : 'rgba(242, 193, 75, 0.95)');
    gradient.addColorStop(1, cue ? 'rgba(18, 181, 203, 0)' : 'rgba(242, 193, 75, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = cue ? '#9ef0fb' : '#fff6e4';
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
    this.#labelMeta = [];
    if (this.#mode === 'fx') {
      this.#paintFxGrid(ctx, width, height);
      this.#grid = canvas;
      return;
    }
    const columnWidth = width / this.#columns;
    const labels = this.#scaleGrid.visible ? this.#scaleGrid.columns : [];
    // Tonic columns get a soft full-height tint before the separator lines,
    // so the 1px grid strokes stay crisp on top of it.
    ctx.fillStyle = 'rgba(242, 193, 75, 0.08)';
    for (let i = 0; i < labels.length; i += 1) {
      if (labels[i]?.role === 'root') ctx.fillRect(columnWidth * i, 0, columnWidth, height);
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
    this.#paintScaleLabels(ctx, width, height, columnWidth, labels);
    this.#grid = canvas;
  }

  /**
   * The 20px label rail along the bottom edge: tonic names in bold gold with
   * an octave number and a small underline tick, fifths in bright cream,
   * the rest dimmer — a three-level hierarchy so the key reads at a glance.
   * Narrow columns shrink the font so 'F#4' still fits on a 320px phone.
   */
  #paintScaleLabels(ctx, width, height, columnWidth, labels) {
    if (!labels.length) return;
    const fontSize = Math.max(9.5, Math.min(11, Math.floor(columnWidth * 0.34)));
    this.#labelFontSize = fontSize;
    const STYLE = {
      root: { weight: 700, fill: 'rgba(242, 193, 75, 0.85)' },
      fifth: { weight: 600, fill: 'rgba(242, 236, 216, 0.65)' },
      step: { weight: 500, fill: 'rgba(242, 236, 216, 0.42)' },
    };
    ctx.save();
    if (this.#scaleGrid.dimmed) ctx.globalAlpha = 0.65;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (let i = 0; i < labels.length; i += 1) {
      const col = labels[i];
      const style = STYLE[col?.role] ?? STYLE.step;
      const x = columnWidth * (i + 0.5);
      ctx.font = `${style.weight} ${fontSize}px system-ui, sans-serif`;
      ctx.fillStyle = style.fill;
      ctx.fillText(col.label, x, height - 10);
      if (col.role === 'root') ctx.fillRect(x - 6, height - 6, 12, 2);
      this.#labelMeta[i] = { x, label: col.label, weight: style.weight };
    }
    ctx.restore();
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

    if (this.#fxMode === 'grit') {
      // Continuous X: a clean→grit ramp instead of zone lines.
      const ramp = ctx.createLinearGradient(0, 0, width, 0);
      ramp.addColorStop(0, 'rgba(242, 193, 75, 0)');
      ramp.addColorStop(1, 'rgba(242, 193, 75, 0.2)');
      ctx.fillStyle = ramp;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = 'rgba(214, 205, 176, 0.78)';
      ctx.font = '800 16px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('clean', 12, height - 62);
      ctx.textAlign = 'right';
      ctx.fillText('grit', width - 12, height - 62);
      ctx.fillStyle = 'rgba(214, 205, 176, 0.5)';
      ctx.font = '700 11px system-ui, sans-serif';
      ctx.fillText('wah +', width - 10, 16);
      ctx.fillText('open', width - 10, mid - 6);
      ctx.fillText('wah −', width - 10, height - 14);
      return;
    }

    const divisions = this.#fxMode === 'dub' ? FX_DUB_DIVISIONS : FX_PAD_DIVISIONS;
    const labels = this.#fxMode === 'dub' ? ['—', '1/4', '1/8', '3/16', '1/16'] : null;
    const zones = divisions.length;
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
      // Zone 0 has no slices — it is the filter-only lane. Roll zones get
      // 1, 2, 4, 8 slices: the right edge reads as the fastest cut.
      const slices = this.#fxMode === 'dub' || z === 0 ? 0 : 2 ** (z - 1);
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
      const label = labels ? labels[z] : divisions[z] ? `1/${divisions[z].replace('n', '')}` : '—';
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
   * The note dots bake into an offscreen canvas: a busy loop used to cost a
   * stroke+fill per dot on every repaint, now it is one blit in both modes.
   * Rebuilt only when the marks or the size change; halos stay dynamic.
   */
  #buildMarksLayer() {
    this.#marksLayer = null;
    const { width, height } = this.#size;
    if (width < 1 || height < 1 || !this.#marks.length) return;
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
    if (this.#paused) {
      this.#dirty = true;
      return;
    }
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
        const divisions = this.#fxMode === 'dub' ? FX_DUB_DIVISIONS : FX_PAD_DIVISIONS;
        if (this.#fxMode === 'grit') {
          // Continuous X: the finger's position is the amount — a soft line.
          ctx.fillStyle = 'rgba(242, 193, 75, 0.34)';
          ctx.fillRect(point.x * width - 2, 0, 4, height);
        } else {
          const zones = divisions.length;
          const zone = Math.min(zones - 1, Math.max(0, Math.floor(point.x * zones)));
          ctx.fillStyle = 'rgba(242, 193, 75, 0.24)';
          ctx.fillRect(zone * (width / zones), 0, width / zones, height);
        }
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
      ctx.fillStyle = this.#cue ? 'rgba(18, 181, 203, 0.22)' : 'rgba(242, 193, 75, 0.24)';
      ctx.fillRect(column * columnWidth, 0, columnWidth, height);
      // The held column's label re-reads in bright ink over the finger tint —
      // one fillText per finger, same weight as the baked label: no halo.
      const meta = this.#labelMeta[column];
      if (meta) {
        ctx.globalAlpha = 1;
        ctx.font = `${meta.weight} ${this.#labelFontSize}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#fff6e4';
        ctx.fillText(meta.label, meta.x, height - 10);
      }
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
        ctx.fillStyle = this.#cue ? 'rgba(18, 181, 203, 0.3)' : 'rgba(242, 193, 75, 0.3)';
        ctx.fill();
      }
      // The base dots are baked into #marksLayer above.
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
        ctx.strokeStyle = this.#cue ? 'rgba(18, 181, 203, 0.9)' : 'rgba(242, 193, 75, 0.9)';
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
        ctx.fillStyle = this.#cue ? 'rgba(18, 181, 203, 0.4)' : 'rgba(242, 193, 75, 0.4)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.fillStyle = this.#cue ? '#9ef0fb' : '#fff6e4';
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
