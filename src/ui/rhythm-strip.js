/**
 * Docked 1D rhythm strip — the loop as a row of editable time clusters.
 *
 * DOM (sibling directly above `.pad` inside `.pad-stage`/`.pad-wrap`):
 *
 *   .rhythm-strip            flush top border + rounded top corners
 *     .rhythm-strip__ruler   bar compartments + numbers + beat/16th ticks
 *     .rhythm-strip__track   overflow:hidden, touch-action:none, pointer veto
 *       .rhythm-strip__carrier   the ONLY animated leaf — CSS translateX
 *                                -100% → 0 over --loop-seconds, ::after = 2px
 *                                playhead. Retuned via --loop-delay.
 *       .rhythm-strip__cluster   full-width layer per start step; visible
 *                                .cluster__seg parts positioned inside
 *   .strip-overlay           pointer-events:none layer over the stage —
 *     .strip-capsule           mini action capsule (below the strip, unclipped)
 *     .strip-badge             floating drag tooltip
 *
 * Gesture grammar on the track (single PointerEvent controller):
 *   tap < 300 ms / < 6 px     select cluster → capsule (◀ ▶ − Len + 🗑)
 *   drag |dx| > 6 px          live shift on the grid, damped
 *                             (stepDragPx = max(stepPx, 14)), wrap seam
 *   hold ≥ 320 ms             pulse + vibrate; then horizontal = duration
 *   hold + Δy < −36           swipe-delete (--danger trash on the cluster)
 *   tap empty / pad touch     dismiss selection, never creates notes
 *
 * Views feed own-player notes via setData() and drive the playhead with
 * tick() from the transport paint path. Hard-Lite writes zero DOM per
 * step — only the carrier animation runs on the compositor.
 */
import { pressable } from './quiet-touch.js';
import { sampleMode } from '../audio/sampler.js';
import { wrapSegments, noteDuration } from './note-roll.js';
import { INSTRUMENT_COLORS, storedInstrument } from '../audio/synth.js';

const TAP_MS = 300;
const HOLD_MS = 320;
const MOVE_SLOP = 6;
const HOLD_SLOP = 8;
const HIT_PX = 22;
const STEP_DRAG_FLOOR = 14; // damping floor px/step (4 bars @ 320px ≈ 4.6px)
const DELETE_DY = -36;
const DELETE_CANCEL_DY = -20;
const DRIFT_MS = 45;
const SUBLANES = 2;
const LANE_TOP = [15, 30];
const LANE_H = 13;

function posLabel(step) {
  const bar = Math.floor(step / 16) + 1;
  const beat = Math.floor((step % 16) / 4) + 1;
  return `${bar}.${beat}.${(step % 4) + 1}`;
}

/** A `@@` slide segment resizes only through the voice's tail: no sibling
 * segment may start exactly where this one ends. */
function isTailSegment(notes, note) {
  if (!note.voiceId.includes('@@')) return true;
  const base = note.voiceId.split('@@')[0];
  return !notes.some(
    (other) =>
      other.voiceId !== note.voiceId &&
      other.voiceId.split('@@')[0] === base &&
      other.step === Math.round(note.endStep),
  );
}

function noteResizable(notes, note) {
  if (storedInstrument(note.instrument) === 'sampler') {
    return sampleMode(note.sample) === 'gate';
  }
  return isTailSegment(notes, note);
}

export function createRhythmStrip(stageEl, options = {}) {
  const opts = {
    hardLite: () => false,
    onShift: () => {}, // (voiceIds, delta, dragId)
    onResize: () => {}, // (voiceIds, duration, dragId)
    onRemove: () => {}, // (voiceIds)
    ...options,
  };
  const pad = stageEl.querySelector('.pad');

  const strip = document.createElement('div');
  strip.className = 'rhythm-strip';
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Loop rhythm');
  const ruler = document.createElement('div');
  ruler.className = 'rhythm-strip__ruler';
  ruler.setAttribute('aria-hidden', 'true');
  const ticks16 = document.createElement('div');
  ticks16.className = 'strip-ticks strip-ticks--16';
  const ticks4 = document.createElement('div');
  ticks4.className = 'strip-ticks strip-ticks--4';
  const barsEl = document.createElement('div');
  barsEl.className = 'strip-bars';
  ruler.append(ticks16, ticks4, barsEl);
  const track = document.createElement('div');
  track.className = 'rhythm-strip__track';
  const carrierEl = document.createElement('div');
  carrierEl.className = 'rhythm-strip__carrier';
  carrierEl.setAttribute('aria-hidden', 'true');
  track.appendChild(carrierEl);
  const hint = document.createElement('div');
  hint.className = 'rhythm-strip__hint';
  hint.setAttribute('aria-hidden', 'true');
  hint.textContent = 'Tap Rec to record';
  strip.append(ruler, track, hint);
  pad.before(strip);

  const overlay = document.createElement('div');
  overlay.className = 'strip-overlay';
  const capsule = document.createElement('div');
  capsule.className = 'strip-capsule';
  capsule.hidden = true;
  const capShrink = pressable('strip-cap-btn');
  capShrink.dataset.act = 'shrink';
  capShrink.setAttribute('aria-label', 'Shorten cluster by one 1/16');
  capShrink.textContent = '−';
  const capGrow = pressable('strip-cap-btn');
  capGrow.dataset.act = 'grow';
  capGrow.setAttribute('aria-label', 'Lengthen cluster by one 1/16');
  capGrow.textContent = '+';
  for (const [act, glyph, label] of [
    ['back', '◀', 'Shift cluster back one 1/16'],
    ['fwd', '▶', 'Shift cluster forward one 1/16'],
    ['del', '🗑', 'Delete cluster'],
  ]) {
    const btn = pressable('strip-cap-btn' + (act === 'del' ? ' strip-cap-btn--danger' : ''));
    btn.dataset.act = act;
    btn.setAttribute('aria-label', label);
    btn.textContent = glyph;
    capsule.appendChild(btn);
  }
  capsule.insertBefore(capGrow, capsule.querySelector('[data-act="del"]'));
  capsule.insertBefore(capShrink, capGrow);
  const badge = document.createElement('div');
  badge.className = 'strip-badge';
  badge.hidden = true;
  overlay.append(capsule, badge);
  stageEl.appendChild(overlay);

  /* Pad state mirroring: locked (pre-audio), active (finger on pad) and
     cue read-only all arrive as classes on `.pad` — observe instead of
     wiring call sites. The strip itself always stays rendered (0 shift). */
  const gate = { locked: true, padActive: false, readonly: false };
  const syncGate = () => {
    gate.locked = pad.classList.contains('is-locked');
    gate.padActive = pad.classList.contains('is-active');
    gate.readonly = pad.classList.contains('is-cue');
    strip.classList.toggle('is-locked', gate.locked);
    strip.classList.toggle('is-pad-active', gate.padActive);
    strip.classList.toggle('is-readonly', gate.readonly);
    if (gate.padActive) dismiss();
  };
  new MutationObserver(syncGate).observe(pad, {
    attributes: true,
    attributeFilter: ['class'],
  });
  pad.addEventListener('pointerdown', () => dismiss(), true);

  let view = { notes: [], steps: 16, mode: 'notes', instrument: null };
  let clusters = [];
  let selectedRef = null; // {key, ids}
  let drag = null;
  let pendingView = null;
  let lastLitCluster = null;
  let lastLitBar = null;
  let carrier = { running: false, seconds: 1, steps: 16, anchorStep: 0, anchorAt: 0, parked: -1 };

  const stepPx = () => (track.clientWidth || 1) / Math.max(1, view.steps);
  const dragPx = () => Math.max(stepPx(), STEP_DRAG_FLOOR);
  const vibrate = (ms) => navigator.vibrate?.(ms);

  /** One cluster's visible segments at (possibly temporary) step+duration. */
  function paintCluster(c, step = c.step, duration = c.duration) {
    const px = stepPx();
    c.el.textContent = '';
    for (const seg of wrapSegments({ step }, duration, view.steps)) {
      const part = document.createElement('i');
      part.className = `cluster__seg cluster__seg--${seg.part}`;
      part.style.left = `${seg.start * px}px`;
      part.style.width = `${Math.max(6, seg.len * px - 1)}px`;
      c.el.appendChild(part);
    }
    c.el.style.setProperty('--hx', `${step * px}px`);
    c.el.style.top = `${LANE_TOP[c.lane] ?? LANE_TOP[0]}px`;
    c.el.style.height = `${LANE_H}px`;
  }

  /** Group notes into start-step clusters and (re)paint the track. */
  function render() {
    const { notes, steps } = view;
    strip.style.setProperty('--steps', String(steps));
    const bars = Math.ceil(steps / 16);
    strip.dataset.bars = String(bars);
    if (barsEl.childElementCount !== bars) {
      barsEl.textContent = '';
      for (let b = 0; b < bars; b += 1) {
        const el = document.createElement('div');
        el.className = 'strip-bar';
        const num = document.createElement('span');
        num.textContent = String(b + 1);
        el.appendChild(num);
        barsEl.appendChild(el);
      }
      lastLitBar = null;
    }
    const byStep = new Map();
    for (const note of notes) {
      if (!byStep.has(note.step)) byStep.set(note.step, []);
      byStep.get(note.step).push(note);
    }
    const next = [...byStep.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([step, at]) => {
        const duration = Math.max(...at.map((n) => noteDuration(n, steps)));
        const resizeIds = at.filter((n) => noteResizable(notes, n)).map((n) => n.voiceId);
        return {
          step,
          duration,
          ids: at.map((n) => n.voiceId),
          resizeIds,
          resizable: resizeIds.length > 0,
          key: `${step}|${at.map((n) => n.voiceId).sort().join(',')}`,
          lane: 0,
          el: null,
        };
      });
    /* Sublanes: overlapping clusters stack, shorter ones paint on top. */
    next.forEach((c, i) => {
      const end = c.step + c.duration;
      for (const other of next.slice(0, i)) {
        if (c.step < other.step + other.duration && end > other.step) {
          c.lane = Math.min(SUBLANES - 1, other.lane + 1);
        }
      }
    });
    track.querySelectorAll('.rhythm-strip__cluster').forEach((el) => el.remove());
    const color = INSTRUMENT_COLORS[view.instrument] || 'var(--sun)';
    for (const c of next) {
      const el = document.createElement('div');
      el.className = 'rhythm-strip__cluster';
      el.dataset.step = String(c.step);
      el.dataset.key = c.key;
      el.style.setProperty('--strip-z', String(10 + Math.max(0, 64 - c.duration)));
      el.style.setProperty('--cluster-color', color);
      if (!c.resizable) el.classList.add('is-fixed');
      c.el = el;
      paintCluster(c);
      track.appendChild(el);
    }
    clusters = next;
    hint.hidden = clusters.length > 0 || view.mode === 'fx';
    if (selectedRef) {
      const found = clusters.find((c) => c.ids.some((id) => selectedRef.ids.includes(id)));
      selectedRef = found ? { key: found.key, ids: found.ids } : null;
      for (const c of clusters) c.el.classList.toggle('is-selected', c.key === selectedRef?.key);
      syncCapsule();
    }
    lastLitCluster = null;
  }

  /* ---------- selection + capsule ---------- */

  const selected = () => clusters.find((c) => c.key === selectedRef?.key) ?? null;

  function select(c) {
    selectedRef = c ? { key: c.key, ids: c.ids } : null;
    for (const k of clusters) k.el.classList.toggle('is-selected', k === c);
    syncCapsule();
  }

  function dismiss() {
    if (!drag) select(null);
  }

  function syncCapsule() {
    const c = selected();
    capsule.hidden = !c;
    if (!c) return;
    capShrink.hidden = !c.resizable;
    capGrow.hidden = !c.resizable;
    const px = stepPx();
    const w = capsule.offsetWidth || 230;
    const cx = c.step * px + (Math.min(c.duration, 4) * px) / 2;
    capsule.style.left = `${Math.min(Math.max(0, cx - w / 2), Math.max(0, track.clientWidth - w))}px`;
  }

  function showBadge(text, x) {
    badge.hidden = false;
    badge.textContent = text;
    const w = badge.offsetWidth || 80;
    const max = overlay.clientWidth - w;
    badge.style.left = `${Math.min(Math.max(0, x - w / 2), Math.max(0, max))}px`;
    badge.style.top = '2px';
  }

  capsule.addEventListener('click', (event) => {
    const btn = event.target.closest('.strip-cap-btn');
    const c = selected();
    if (!btn || !c) return;
    const tag = `cap|${c.ids.join(',')}`;
    if (btn.dataset.act === 'back') opts.onShift(c.ids, -1, tag);
    else if (btn.dataset.act === 'fwd') opts.onShift(c.ids, +1, tag);
    else if (btn.dataset.act === 'del') {
      opts.onRemove(c.ids);
      select(null);
    } else {
      const next = c.duration + (btn.dataset.act === 'grow' ? 1 : -1);
      if (c.resizable && next >= 1 && next <= view.steps - 1) {
        opts.onResize(c.resizeIds, next, tag);
      }
    }
  });

  /* ---------- gesture state machine ---------- */

  /** Nearest-cluster hit test within ±22px; shorter clusters win ties. */
  function hitTest(x) {
    const px = stepPx();
    let best = null;
    let bestD = HIT_PX;
    for (const c of clusters) {
      const start = c.step * px;
      const end = start + c.duration * px;
      const d = x < start ? start - x : x > end ? x - end : 0;
      if (d < bestD || (d === bestD && best && c.duration < best.duration)) {
        best = c;
        bestD = d;
      }
    }
    return best;
  }

  const shownStep = (d) => (d.baseStep + d.applied + view.steps * 4) % view.steps;
  const shownDur = (d) => Math.max(1, Math.min(view.steps - 1, d.baseDur + d.resizeApplied));

  track.addEventListener('pointerdown', (event) => {
    if (gate.locked || gate.padActive || gate.readonly) return;
    if (event.button != null && event.button !== 0) return;
    const rect = track.getBoundingClientRect();
    const cluster = hitTest(event.clientX - rect.left);
    track.setPointerCapture(event.pointerId);
    drag = {
      id: `d${event.pointerId}t${Math.round(event.timeStamp)}`,
      pointerId: event.pointerId,
      x0: event.clientX,
      y0: event.clientY,
      t0: event.timeStamp,
      cluster,
      phase: 'pending', // pending → move | hold | resize | swipe-delete
      applied: 0,
      resizeApplied: 0,
      baseStep: cluster?.step ?? 0,
      baseDur: cluster?.duration ?? 1,
      holdTimer: null,
    };
    if (cluster) {
      drag.holdTimer = setTimeout(() => {
        if (drag?.phase !== 'pending') return;
        drag.phase = 'hold';
        cluster.el.classList.add('is-held');
        vibrate(15);
        showBadge(posLabel(shownStep(drag)), cluster.step * stepPx());
      }, HOLD_MS);
    }
  });

  track.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const d = drag;
    const dx = event.clientX - d.x0;
    const dy = event.clientY - d.y0;
    const px = dragPx();
    const trackX = event.clientX - track.getBoundingClientRect().left;

    if (d.phase === 'pending') {
      if (Math.abs(dx) > MOVE_SLOP && d.cluster) {
        clearTimeout(d.holdTimer);
        d.phase = 'move';
        d.cluster.el.classList.add('is-dragging');
        strip.classList.add('is-dragging');
        select(d.cluster);
      } else if (Math.abs(dx) > HOLD_SLOP || Math.abs(dy) > HOLD_SLOP) {
        clearTimeout(d.holdTimer);
        d.phase = 'empty-pan';
        return;
      }
    }
    if (d.phase === 'move') {
      const want = Math.round(dx / px);
      const delta = want - d.applied;
      if (delta) {
        d.applied = want;
        opts.onShift(d.cluster.ids, delta, d.id);
        paintCluster(d.cluster, shownStep(d), d.baseDur);
        vibrate(8);
      }
      showBadge(`${posLabel(shownStep(d))}${d.applied ? ` (${d.applied > 0 ? '+' : ''}${d.applied})` : ''}`, trackX);
      return;
    }
    if (d.phase === 'hold' && dy < DELETE_DY) d.phase = 'swipe-delete';
    if (d.phase === 'resize' && dy < DELETE_DY) d.phase = 'swipe-delete';
    if (d.phase === 'swipe-delete') {
      if (dy > DELETE_CANCEL_DY) {
        d.phase = 'hold';
        d.cluster.el.classList.remove('is-danger');
        showBadge(posLabel(shownStep(d)), trackX);
      } else {
        d.cluster.el.classList.add('is-danger');
        showBadge('Release to delete', trackX);
        return;
      }
    }
    if (d.phase === 'hold') {
      if (d.cluster.resizable && Math.abs(dx) > HOLD_SLOP) d.phase = 'resize';
      else return;
    }
    if (d.phase === 'resize') {
      const want = Math.round(dx / px);
      const delta = want - d.resizeApplied;
      if (delta) {
        d.resizeApplied = want;
        opts.onResize(d.cluster.resizeIds, shownDur(d), d.id);
        paintCluster(d.cluster, d.baseStep, shownDur(d));
        vibrate(8);
      }
      showBadge(`Len: ${shownDur(d)}`, trackX);
    }
  });

  function endDrag(event) {
    if (!drag || (event.pointerId != null && event.pointerId !== drag.pointerId)) return;
    clearTimeout(drag.holdTimer);
    const d = drag;
    drag = null;
    strip.classList.remove('is-dragging');
    badge.hidden = true;
    if (d.cluster) {
      d.cluster.el.classList.remove('is-dragging', 'is-held', 'is-danger');
      if (d.phase === 'swipe-delete') {
        opts.onRemove(d.cluster.ids);
        select(null);
      } else if (
        d.phase === 'hold' || d.phase === 'move' || d.phase === 'resize' ||
        event.timeStamp - d.t0 < TAP_MS
      ) {
        // Release after hold/drag → forgiving capsule; a plain tap selects too.
        select(d.cluster);
      }
    } else if (event.timeStamp - d.t0 < TAP_MS) {
      select(null); // quick tap on empty track clears selection
    }
    if (pendingView) {
      const next = pendingView;
      pendingView = null;
      setData(next);
    }
  }
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  /* ---------- data + playhead ---------- */

  function setData(data) {
    if (drag) {
      pendingView = data;
      return;
    }
    const swapped = data.mode !== view.mode || data.instrument !== view.instrument;
    view = data;
    if (swapped) {
      selectedRef = null;
      capsule.hidden = true;
    }
    render();
  }

  /**
   * Called from the transport paint path every sixteenth. The carrier is
   * the only compositor leaf: --loop-seconds/--loop-delay are rewritten
   * only on start/stop, tempo change, steps change, or >45ms phase drift.
   * Full/Soft-Lite additionally flash the attacked cluster + active bar;
   * Hard-Lite writes nothing per step.
   */
  function tick({ step, running, beatSeconds, steps }) {
    const n = Math.max(1, steps || view.steps);
    const loopS = Math.max(0.25, (n * beatSeconds) / 4);
    if (running) {
      const stepMs = (loopS / n) * 1000;
      const now = performance.now();
      const implied = carrier.anchorStep + (now - carrier.anchorAt) / stepMs;
      const drift = Math.abs(implied - step) * stepMs;
      if (!carrier.running || carrier.seconds !== loopS || carrier.steps !== n || drift > DRIFT_MS) {
        carrier = { running: true, seconds: loopS, steps: n, anchorStep: step, anchorAt: now, parked: -1 };
        carrierEl.style.transform = '';
        strip.style.setProperty('--loop-seconds', `${loopS}s`);
        strip.style.setProperty('--loop-delay', `${(-step * loopS) / n}s`);
        strip.classList.add('is-running');
      }
      if (!opts.hardLite()) {
        const local = step % n;
        const hit = clusters.find((c) => c.step === local) ?? null;
        if (hit !== lastLitCluster) {
          lastLitCluster?.el.classList.remove('is-playing');
          hit?.el.classList.add('is-playing');
          lastLitCluster = hit;
        }
        if (local % 16 === 0) {
          const bar = barsEl.children[Math.floor(local / 16)] ?? null;
          if (bar !== lastLitBar) {
            lastLitBar?.classList.remove('is-bar-on');
            bar?.classList.add('is-bar-on');
            lastLitBar = bar;
          }
        }
      }
    } else if (carrier.running || carrier.parked !== step) {
      carrier = { ...carrier, running: false, parked: step };
      strip.classList.remove('is-running');
      carrierEl.style.transform = `translateX(${((step / n) - 1) * 100}%)`;
    }
  }

  function destroy() {
    clearTimeout(drag?.holdTimer);
    strip.remove();
    overlay.remove();
  }

  syncGate();
  return {
    el: strip,
    overlay,
    setData,
    tick,
    dismiss,
    destroy,
    get clusters() {
      return clusters;
    },
  };
}
