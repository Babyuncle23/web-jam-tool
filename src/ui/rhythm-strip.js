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
 *                                playhead. Phase steered via WAAPI
 *                                Animation.currentTime (never --loop-delay).
 *       .rhythm-strip__cluster   full-width layer per start step; visible
 *                                .cluster__seg parts positioned inside
 *     .strip-row2              expanded-only overlay row (bars 3-4) laid over
 *                              the top of .pad — same inset, own ruler+track
 *     .strip-expand            ⌄/⌃ handle, only when the loop is 4 bars
 *   .strip-overlay           pointer-events:none layer over the stage —
 *     .strip-capsule           mini action capsule (below the strip, unclipped)
 *     .strip-badge             floating drag tooltip
 *
 * Gesture grammar on the track (single PointerEvent controller):
 *   tap < 300 ms / < 6 px     select cluster → capsule (◀ ▶ − Len + trash)
 *   drag |dx| > 6 px          live shift, 1:1 pointer→step mapping anchored at
 *                             the grab point; outer 8 px edge-magnet snaps to
 *                             the first/last step; wrap seam
 *   hold ≥ 320 ms             pulse + vibrate; then horizontal = duration
 *   hold + Δy < −36           swipe-delete (danger trash on the cluster)
 *   tap empty / pad touch     dismiss selection, never creates notes
 *   ⌄ handle or Δy > 14 px    expand 4-bar loop into 2 stacked rows
 *
 * Views feed own-player notes via setData(); `canEdit(note)` marks owners
 * read-only (peer notes paint desaturated and skip the hit test). tick()
 * drives the playhead from the transport paint path. Hard-Lite writes zero
 * DOM per step — only the carrier animation runs on the compositor.
 */
import { pressable } from './quiet-touch.js';
import { chipIcon } from './icons.js';
import { sampleMode } from '../audio/sampler.js';
import { wrapSegments, noteDuration } from './note-roll.js';
import { INSTRUMENT_COLORS, storedInstrument } from '../audio/synth.js';

const TAP_MS = 300;
const HOLD_MS = 320;
const MOVE_SLOP = 6;
const HOLD_SLOP = 8;
const HIT_PX = 22;
const DELETE_DY = -36;
const DELETE_CANCEL_DY = -20;
const DRIFT_MS = 45;
/** Single uniform band every cluster paints in. */
const ROW_TOP = 15;
const ROW_H = 18;
/** Steps per row when a 4-bar loop expands into 2 stacked rows. */
const ROW_STEPS = 32;
/** Edge-magnet width: a finger parked in the outer margin pins the
 * boundary step so edge drags reliably reach step 0 / steps-1. */
const EDGE_PX = 8;
/** Handle pull distance (px) that expands/collapses the 2-row view. */
const EXPAND_DY = 14;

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

/** Row-local runs of a (possibly wrapping) span. Expanded mode splits at the
 * 31|32 row seam so each piece paints inside exactly one row. */
function rowPieces(step, duration, steps, expanded) {
  if (!expanded || steps <= ROW_STEPS) return null;
  const pieces = [];
  let row = -1;
  let start = 0;
  let len = 0;
  for (let i = 0; i < duration; i += 1) {
    const s = (step + i) % steps;
    const r = Math.floor(s / ROW_STEPS);
    if (r !== row) {
      if (len) pieces.push({ row, start, len });
      row = r;
      start = s % ROW_STEPS;
      len = 1;
    } else {
      len += 1;
    }
  }
  if (len) pieces.push({ row, start, len });
  pieces.forEach((piece, i) => {
    /* 'main' keeps wrapSegments' vocabulary: an ordinary single-piece note
       is NOT a seam cut — only real head/body/tail pieces square corners. */
    piece.part = pieces.length === 1 ? 'main' : i === 0 ? 'head' : i === pieces.length - 1 ? 'tail' : 'body';
  });
  return pieces;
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
  const makeRuler = () => {
    const el = document.createElement('div');
    el.className = 'rhythm-strip__ruler';
    el.setAttribute('aria-hidden', 'true');
    const ticks16 = document.createElement('div');
    ticks16.className = 'strip-ticks strip-ticks--16';
    const ticks4 = document.createElement('div');
    ticks4.className = 'strip-ticks strip-ticks--4';
    const bars = document.createElement('div');
    bars.className = 'strip-bars';
    el.append(ticks16, ticks4, bars);
    return { el, bars };
  };
  const ruler1 = makeRuler();
  const barsEl = ruler1.bars;
  const track = document.createElement('div');
  track.className = 'rhythm-strip__track';
  const carrierEl = document.createElement('div');
  carrierEl.className = 'rhythm-strip__carrier';
  carrierEl.setAttribute('aria-hidden', 'true');
  track.appendChild(carrierEl);
  /* Live overlay: still-open takes grow here on the compositor — between
     the carrier line (below) and the committed clusters (above). */
  const liveEl = document.createElement('div');
  liveEl.className = 'strip-live';
  liveEl.setAttribute('aria-hidden', 'true');
  track.appendChild(liveEl);
  /* Expanded-only second row: absolute overlay across the pad's top — the
   * strip's own box never grows, so scrollH and .pad-mode never shift. */
  const row2 = document.createElement('div');
  row2.className = 'strip-row2';
  row2.hidden = true;
  const ruler2 = makeRuler();
  const barsEl2 = ruler2.bars;
  const track2 = document.createElement('div');
  track2.className = 'rhythm-strip__track rhythm-strip__track--r2';
  const carrierEl2 = document.createElement('div');
  carrierEl2.className = 'rhythm-strip__carrier';
  carrierEl2.setAttribute('aria-hidden', 'true');
  track2.appendChild(carrierEl2);
  const liveEl2 = document.createElement('div');
  liveEl2.className = 'strip-live strip-live--r2';
  liveEl2.setAttribute('aria-hidden', 'true');
  track2.appendChild(liveEl2);
  row2.append(ruler2.el, track2);
  const expand = pressable('strip-expand');
  expand.type = 'button';
  expand.hidden = true;
  expand.setAttribute('aria-label', 'Expand the loop into two rows');
  expand.textContent = '⌄';
  strip.append(ruler1.el, track, row2, expand);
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
    ['del', null, 'Delete cluster'],
  ]) {
    const btn = pressable('strip-cap-btn' + (act === 'del' ? ' strip-cap-btn--danger' : ''));
    btn.dataset.act = act;
    btn.setAttribute('aria-label', label);
    if (act === 'del') btn.replaceChildren(chipIcon('trash'));
    else btn.textContent = glyph;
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
    expand.hidden = view.steps !== 64 || gate.readonly;
    if (gate.padActive) {
      dismiss();
      setExpanded(false);
    }
  };
  new MutationObserver(syncGate).observe(pad, {
    attributes: true,
    attributeFilter: ['class'],
  });
  pad.addEventListener('pointerdown', () => {
    dismiss();
    setExpanded(false);
  }, true);
  /* The step timer must not flip classes in a hidden tab — it rearms from
     the next tick once visible again. */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && stepTimer) { clearTimeout(stepTimer); stepTimer = 0; }
  });

  let view = { notes: [], steps: 16, mode: 'notes', instrument: null, canEdit: null, live: [], liveClock: null };
  let clusters = [];
  let clustersByStep = new Map(); // step → cluster — O(1) is-playing lookup
  let expanded = false;
  let selectedRef = null; // {key, ids}
  let drag = null;
  let pendingView = null;
  let lastLitCluster = null;
  let lastLitBar = null;
  let carrier = { running: false, seconds: 1, steps: 16, anchorStep: 0, anchorAt: 0, parked: -1 };
  let lastNotesSig = '';
  let lastLiveSig = '';
  let liveAnims = []; // WAAPI animations driving the live overlay pieces
  let stepTimer = 0; // audible step-boundary timer for is-playing/is-bar-on

  /** The transform for a loop-local (possibly fractional) step — one
   * formula shared by the parked path's row mapping. */
  function positionCarriers(local) {
    const row = expanded ? Math.floor(local / span()) : 0;
    const t = `translateX(${(((local % span()) / span()) - 1) * 100}%)`;
    carrierEl.style.transform = expanded ? (row === 0 ? t : 'translateX(-101%)') : t;
    carrierEl2.style.transform = expanded && row === 1 ? t : 'translateX(-101%)';
  }

  /** Steps painted across one row's width. */
  const span = () => (expanded ? ROW_STEPS : view.steps);
  const stepPx = () => (track.clientWidth || 1) / Math.max(1, span());
  const vibrate = (ms) => navigator.vibrate?.(ms);
  const rowOfY = (clientY) => {
    if (!expanded) return 0;
    const top = strip.getBoundingClientRect().top;
    return clientY - strip.offsetHeight - top > 0 ? 1 : 0;
  };

  function setExpanded(next) {
    const want = Boolean(next) && view.steps === 64;
    if (want === expanded) return;
    // Re-anchor the playhead mid-flight instead of parking it until the
    // next tick — on guests a collapse could hold the carrier dark for
    // up to four steps. The keyframes change with .is-expanded but the
    // anchor basis (global step over the full loop) stays identical, so
    // carrying the implied position across keeps the sweep continuous.
    const now = performance.now();
    const stepMs = (carrier.seconds / Math.max(1, carrier.steps)) * 1000;
    const implied = carrier.running ? carrier.anchorStep + (now - carrier.anchorAt) / stepMs : null;
    expanded = want;
    strip.classList.toggle('is-expanded', expanded);
    row2.hidden = !expanded;
    expand.textContent = expanded ? '⌃' : '⌄';
    expand.setAttribute('aria-label', expanded ? 'Collapse to one row' : 'Expand the loop into two rows');
    carrier.parked = -1;
    render();
    syncLive();
    if (implied != null) {
      const pos = ((implied % carrier.steps) + carrier.steps) % carrier.steps;
      strip.style.setProperty('--loop-seconds', `${carrier.seconds}s`);
      strip.classList.add('is-running');
      // The animation's keyframes changed with .is-expanded — re-anchor
      // the same global phase on the new sweep.
      applyPhase(pos, true);
      carrier.anchorStep = pos;
      carrier.anchorAt = now;
    } else {
      carrier.running = false;
      strip.classList.remove('is-running', 'is-driven');
    }
  }

  /* Expand handle: tap toggles, a pull beyond 14px expands/collapses. */
  let expandDrag = null;
  expand.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    try { expand.setPointerCapture(event.pointerId); } catch { /* synthetic pointers */ }
    expandDrag = { y0: event.clientY, moved: false };
  });
  expand.addEventListener('pointermove', (event) => {
    if (!expandDrag) return;
    const dy = event.clientY - expandDrag.y0;
    if (dy > EXPAND_DY) { setExpanded(true); expandDrag.moved = true; }
    else if (dy < -EXPAND_DY) { setExpanded(false); expandDrag.moved = true; }
  });
  const endExpand = (event) => {
    if (!expandDrag) return;
    const moved = expandDrag.moved;
    expandDrag = null;
    if (!moved && event.type === 'pointerup') setExpanded(!expanded);
  };
  expand.addEventListener('pointerup', endExpand);
  expand.addEventListener('pointercancel', endExpand);
  expand.addEventListener('click', (event) => event.stopPropagation());

  function eachEl(c, fn) {
    for (const el of c.els) if (el) fn(el);
  }

  /** One cluster's visible segments at (possibly temporary) step+duration. */
  function paintCluster(c, step = c.step, duration = c.duration) {
    const px = stepPx();
    const trash = (el) => {
      let icon = el.querySelector('.cluster__trash');
      if (!icon) {
        icon = document.createElement('i');
        icon.className = 'cluster__trash';
        icon.setAttribute('aria-hidden', 'true');
        icon.appendChild(chipIcon('trash'));
      }
      return icon;
    };
    const pieces = rowPieces(step, duration, view.steps, expanded)
      ?? wrapSegments({ step }, duration, view.steps).map((s) => ({ ...s, row: 0 }));
    if (expanded) {
      // A drag can push the note into a row this cluster had no element
      // for at render time — create it lazily so the piece stays visible.
      for (const row of new Set(pieces.map((p) => p.row))) {
        if (c.els[row]) continue;
        const el = document.createElement('div');
        el.className = 'rhythm-strip__cluster';
        el.dataset.step = String(c.step);
        el.dataset.key = c.key;
        el._row = row;
        el.style.setProperty('--strip-z', String(10 + Math.max(0, 64 - c.duration)));
        el.style.setProperty('--cluster-color', INSTRUMENT_COLORS[view.instrument] || 'var(--sun)');
        if (!c.resizable) el.classList.add('is-fixed');
        if (c.readonly) el.classList.add('is-readonly');
        c.els[row] = el;
        (row ? track2 : track).appendChild(el);
        if (!c.el) c.el = el;
      }
    }
    for (const part of c.els) {
      if (!part) continue;
      part.textContent = '';
      part.style.top = `${ROW_TOP}px`;
      part.style.height = `${ROW_H}px`;
      const grip = (el, piecePx, isLast) => {
        // Desktop ew-resize grip on the tail edge — only where the painted
        // piece is wide enough not to swallow a plain drag.
        if (!isLast || !c.resizable || c.readonly || piecePx < 14) return;
        const handle = document.createElement('i');
        handle.className = 'cluster__grip';
        handle.setAttribute('aria-hidden', 'true');
        el.appendChild(handle);
      };
      // Every run that lands in this row — a wrap can produce two pieces
      // in the same row, and a mid-drag shift may introduce a row that
      // existed only as the other half before.
      const mine = pieces.filter((p) => p.row === part._row);
      if (!mine.length) { part.hidden = true; continue; }
      part.hidden = false;
      for (const piece of mine) {
        const seg = document.createElement('i');
        seg.className = `cluster__seg cluster__seg--${piece.part}`;
        seg.style.left = `${piece.start * px + 1}px`;
        seg.style.width = `${Math.max(6, piece.len * px - 2)}px`;
        grip(seg, piece.len * px, piece === pieces[pieces.length - 1]);
        part.appendChild(seg);
      }
      part.style.setProperty('--hx', `${mine[0].start * px}px`);
      part.appendChild(trash(part));
    }
  }

  /** Group notes into start-step clusters and (re)paint the track. */
  function render() {
    const { notes, steps } = view;
    strip.style.setProperty('--steps', String(steps));
    // Expanded rows carry their own 32-step tick density.
    ruler1.el.style.setProperty('--steps', expanded ? String(ROW_STEPS) : String(steps));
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
    const rowBars = expanded ? 2 : 0;
    if (barsEl2.childElementCount !== rowBars) {
      barsEl2.textContent = '';
      for (let b = 0; b < rowBars; b += 1) {
        const el = document.createElement('div');
        el.className = 'strip-bar';
        const num = document.createElement('span');
        num.textContent = String(b + 3);
        el.appendChild(num);
        barsEl2.appendChild(el);
      }
      lastLitBar = null;
    }
    // Expanded: the first row's ruler only labels bars 1-2 of the half width.
    for (const [i, el] of [...barsEl.children].entries()) {
      el.hidden = expanded && i >= 2;
    }
    const canEdit = view.canEdit || (() => true);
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
          readonly: !at.every((n) => canEdit(n)),
          key: `${step}|${at.map((n) => n.voiceId).sort().join(',')}`,
          els: [],
          el: null,
        };
      });
    track.querySelectorAll('.rhythm-strip__cluster').forEach((el) => el.remove());
    track2.querySelectorAll('.rhythm-strip__cluster').forEach((el) => el.remove());
    const color = INSTRUMENT_COLORS[view.instrument] || 'var(--sun)';
    for (const c of next) {
      const rows = expanded ? [...new Set(rowPieces(c.step, c.duration, view.steps, true).map((p) => p.row))] : [0];
      for (const row of rows.length ? rows : [0]) {
        const el = document.createElement('div');
        el.className = 'rhythm-strip__cluster';
        el.dataset.step = String(c.step);
        el.dataset.key = c.key;
        el._row = row;
        el.style.setProperty('--strip-z', String(10 + Math.max(0, 64 - c.duration)));
        el.style.setProperty('--cluster-color', color);
        if (!c.resizable) el.classList.add('is-fixed');
        if (c.readonly) el.classList.add('is-readonly');
        c.els[row] = el;
        (row ? track2 : track).appendChild(el);
      }
      c.el = c.els.find(Boolean) ?? null;
      paintCluster(c);
    }
    clusters = next;
    clustersByStep = new Map(next.map((c) => [c.step, c]));
    expand.hidden = view.steps !== 64 || gate.readonly;
    if (selectedRef) {
      const found = clusters.find((c) => c.ids.some((id) => selectedRef.ids.includes(id)));
      selectedRef = found ? { key: found.key, ids: found.ids } : null;
      for (const c of clusters) eachEl(c, (el) => el.classList.toggle('is-selected', c.key === selectedRef?.key));
      syncCapsule();
    }
    lastLitCluster = null;
  }

  /* ---------- selection + capsule ---------- */

  const selected = () => clusters.find((c) => c.key === selectedRef?.key) ?? null;

  function select(c) {
    selectedRef = c ? { key: c.key, ids: c.ids } : null;
    for (const k of clusters) eachEl(k, (el) => el.classList.toggle('is-selected', k === c));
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
    const cx = (c.step % span()) * px + (Math.min(c.duration, 4) * px) / 2;
    // Overlay coordinates: the capsule positions inside .strip-overlay, so
    // the strip's own offset inside the stage counts too (the guest's
    // .pad-wrap pads it 12px).
    capsule.style.left = `${Math.min(Math.max(0, cx - w / 2), Math.max(0, track.clientWidth - w)) + track.offsetLeft + strip.offsetLeft}px`;
    /* Expanded: the capsule always docks below row 2 — a row-1 selection
       would otherwise land inside row 2's band and get covered. */
    capsule.classList.toggle('strip-capsule--row2', expanded);
  }

  function showBadge(text, x) {
    badge.hidden = false;
    badge.textContent = text;
    const w = badge.offsetWidth || 80;
    // x arrives track-relative — rebase it onto the overlay (stage) space.
    const off = track.offsetLeft + strip.offsetLeft;
    const max = Math.max(0, overlay.clientWidth - w - off);
    badge.style.left = `${Math.min(Math.max(0, x - w / 2), max) + off}px`;
    badge.style.top = expanded ? `${strip.offsetHeight + 4}px` : '2px';
  }

  capsule.addEventListener('click', (event) => {
    const btn = event.target.closest('.strip-cap-btn');
    const c = selected();
    if (!btn || !c || c.readonly) return;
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

  /** Nearest-cluster hit test within ±22px; shorter clusters win ties.
   * Walks the same painted pieces the track draws (wrap heads AND tails,
   * expanded row runs), so a wrapped note's tail is as grabbable as its
   * head. Returns {c, grab} — grab is the pointer's offset in step units
   * into the cluster's own timeline. Read-only (peer) clusters paint but
   * never grab the pointer. */
  function hitTest(x, row = 0) {
    const px = stepPx();
    let best = null;
    let bestD = HIT_PX;
    for (const c of clusters) {
      if (c.readonly) continue;
      const pieces = expanded
        ? (rowPieces(c.step, c.duration, view.steps, true) ?? [])
        : wrapSegments({ step: c.step }, c.duration, view.steps);
      for (const piece of pieces) {
        const prow = expanded ? piece.row ?? 0 : 0;
        if (prow !== row) continue;
        const start = piece.start * px;
        const end = start + piece.len * px;
        const d = x < start ? start - x : x > end ? x - end : 0;
        if (d < bestD || (d === bestD && best && c.duration < best.c.duration)) {
          // The piece's row-local start maps back to a cluster offset, so a
          // grab on a wrapped tail piece anchors the drag mid-cluster, not
          // at the seam.
          const pieceStart = expanded ? prow * span() + piece.start : piece.start;
          const off = (((pieceStart - c.step) % view.steps) + view.steps) % view.steps;
          best = { c, grab: off + x / px - piece.start };
          bestD = d;
        }
      }
    }
    return best;
  }

  const shownStep = (d) => (((d.baseStep + d.applied) % view.steps) + view.steps) % view.steps;
  const shownDur = (d) => Math.max(1, Math.min(view.steps - 1, d.baseDur + d.resizeApplied));

  /** Pointer→step, 1:1 anchored at the grab point (no damping floor), with a
   * soft 8px edge-magnet so boundary steps stay reachable. The magnet only
   * bites INSIDE the track — a pointer dragged past an edge keeps counting
   * raw steps, so the seam wraps in both directions and shownStep's mod
   * lands the cluster where the finger points. */
  function stepFromPoint(d, event) {
    const rect = track.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const px = stepPx();
    const row = rowOfY(event.clientY);
    if (x >= 0 && x <= EDGE_PX) return row * span();
    if (x <= rect.width && x >= rect.width - EDGE_PX) return row * span() + span() - 1;
    return Math.round(x / px - d.grab) + row * span();
  }

  strip.addEventListener('pointerdown', (event) => {
    if (gate.locked || gate.padActive || gate.readonly) return;
    if (event.target.closest('.strip-expand')) return;
    if (event.button != null && event.button !== 0) return;
    const rect = track.getBoundingClientRect();
    const row = rowOfY(event.clientY);
    const hit = hitTest(event.clientX - rect.left, row);
    const cluster = hit?.c ?? null;
    // Desktop resize: pressing a painted grip goes straight to the resize
    // phase, skipping the tap/hold grammar entirely.
    const gripResize =
      event.pointerType === 'mouse' &&
      Boolean(event.target.closest?.('.cluster__grip')) &&
      Boolean(cluster?.resizable);
    try { strip.setPointerCapture(event.pointerId); } catch { /* synthetic pointers */ }
    drag = {
      id: `d${event.pointerId}t${Math.round(event.timeStamp)}`,
      pointerId: event.pointerId,
      x0: event.clientX,
      y0: event.clientY,
      t0: event.timeStamp,
      cluster,
      phase: gripResize ? 'resize' : 'pending', // pending → move | hold | resize | swipe-delete
      applied: 0,
      resizeApplied: 0,
      baseStep: cluster?.step ?? 0,
      baseDur: cluster?.duration ?? 1,
      /* Grab point inside the cluster, in step units — keeps the block glued
       * 1:1 to the finger instead of re-anchoring to its start edge. Comes
       * from the hit-tested piece, so a wrapped tail anchors mid-cluster. */
      grab: hit?.grab ?? 0,
      holdTimer: null,
    };
    if (gripResize) {
      eachEl(cluster, (el) => el.classList.add('is-dragging'));
      strip.classList.add('is-dragging');
      select(cluster);
      showBadge(`Len: ${drag.baseDur}`, event.clientX - rect.left);
    } else if (cluster) {
      drag.holdTimer = setTimeout(() => {
        if (drag?.phase !== 'pending') return;
        drag.phase = 'hold';
        eachEl(drag.cluster, (el) => el.classList.add('is-held'));
        vibrate(15);
        showBadge(posLabel(shownStep(drag)), event.clientX - rect.left);
      }, HOLD_MS);
    }
  });

  strip.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const d = drag;
    const dx = event.clientX - d.x0;
    const dy = event.clientY - d.y0;
    const px = stepPx();
    const rect = track.getBoundingClientRect();
    const trackX = event.clientX - rect.left;

    if (d.phase === 'pending') {
      if (Math.abs(dx) > MOVE_SLOP && d.cluster) {
        clearTimeout(d.holdTimer);
        d.phase = 'move';
        eachEl(d.cluster, (el) => el.classList.add('is-dragging'));
        strip.classList.add('is-dragging');
        select(d.cluster);
      } else if (Math.abs(dx) > HOLD_SLOP || Math.abs(dy) > HOLD_SLOP) {
        clearTimeout(d.holdTimer);
        d.phase = 'empty-pan';
        return;
      }
    }
    if (d.phase === 'move') {
      /* Shortest signed delta mod the loop: a grab on a wrapped tail sits a
       * whole loop away from the head, so the raw want can start at ±steps;
       * folding into (−steps/2, +steps/2] keeps the drag 1:1 and the badge
       * delta honest. */
      const half = view.steps / 2;
      const raw = stepFromPoint(d, event) - d.baseStep;
      const want = (((raw % view.steps) + view.steps + half) % view.steps) - half;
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
        eachEl(d.cluster, (el) => el.classList.remove('is-danger'));
        showBadge(posLabel(shownStep(d)), trackX);
      } else {
        eachEl(d.cluster, (el) => el.classList.add('is-danger'));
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
      eachEl(d.cluster, (el) => el.classList.remove('is-dragging', 'is-held', 'is-danger'));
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
  strip.addEventListener('pointerup', endDrag);
  strip.addEventListener('pointercancel', endDrag);

  /* ---------- live overlay (open takes) ---------- */

  /** Tear down every live piece + its animations. */
  function clearLive() {
    for (const anim of liveAnims) { try { anim.cancel(); } catch { /* already finished */ } }
    liveAnims = [];
    liveEl.textContent = '';
    liveEl2.textContent = '';
    lastLiveSig = '';
  }

  /**
   * Reconcile the open-take overlay. Each take's full loop capacity is
   * split into the same pieces the cluster painter uses (rowPieces /
   * wrapSegments — 1-row, 2-row and wrap come for free). Every piece runs
   * ONE scaleX animation whose delay chain mirrors the pieces' layout, so
   * the bar grows on the compositor with zero rAF and zero DOM churn:
   *
   *   baseWaitMs  — press captured during anticipation: the bar waits at
   *                 scaleX(0) until the playhead crosses attackAbs.
   *   initElapsed — how much of the take already elapsed (≥ 0 always;
   *                 negative currentTime is never written — Safari-safe).
   *
   * fill:'both' saturates at scaleX(1) → a hold ≥ loopSteps saturates the
   * whole strip instead of resetting to a nub.
   */
  function syncLive() {
    const takes = view.live ?? [];
    const clock = view.liveClock;
    const running = clock?.running !== false;
    if (!takes.length || !running) {
      clearLive();
      return;
    }
    const stepMs = clock?.stepMs;
    const posNow = clock?.posNow;
    const stepMsSafe = Number.isFinite(stepMs) && stepMs > 0 ? stepMs : 500;
    // Take-set + geometry signature — only real changes rebuild pieces.
    const sig = [
      view.steps, expanded, Math.round(stepMsSafe),
      ...takes.map((t) => `${t.id}>${t.segId}@${t.step}<${t.attackAbs}:${t.kind}:${t.instrument ?? ''}`),
    ].join('|');
    if (sig === lastLiveSig) return;
    lastLiveSig = sig;
    clearLive();
    lastLiveSig = sig;

    const px = stepPx();
    const L = view.steps;
    const canAnimate = typeof liveEl.animate === 'function' && Number.isFinite(posNow);
    const spanMs = Math.max(1, L) * stepMsSafe;
    for (const take of takes) {
      /* A step outside [0,L) — a loop shrunk mid-hold or a guest grid still
         on the host's old length — makes wrapSegments emit a ~full-width
         tail after a 1-step delay. Fold it back into the painted range. */
      const takeStep = ((Math.round(Number(take.step) || 0) % L) + L) % L;
      const pieces =
        rowPieces(takeStep, L, L, expanded)
        ?? wrapSegments({ step: takeStep }, L, L).map((s) => ({ ...s, row: 0 }));
      // 1-step anticipation nub: pulses on the quantized target step until
      // the growing bar passes over it (pending state visually covered).
      const nub = document.createElement('i');
      nub.className = 'strip-live__nub is-pending';
      nub.dataset.take = String(take.id);
      const nubRow = expanded ? Math.floor(takeStep / ROW_STEPS) : 0;
      nub.style.top = `${ROW_TOP}px`;
      nub.style.height = `${ROW_H}px`;
      nub.style.left = `${(expanded ? takeStep % ROW_STEPS : takeStep) * px + 1}px`;
      nub.style.width = `${Math.max(6, px - 2)}px`;
      (nubRow ? liveEl2 : liveEl).appendChild(nub);
      /* A non-finite or bogus attackAbs (wire echo, stale take) reads as
         "just pressed" — never seek the pieces into a bogus elapsed. The
         elapsed is also capped at one full strip so a stale take saturates
         instead of writing an unbounded currentTime. */
      const attackAbs = Number(take.attackAbs);
      const elapsedSteps = Number.isFinite(posNow) && Number.isFinite(attackAbs) ? posNow - attackAbs : 0;
      const baseWaitMs = Math.min(spanMs, Math.max(0, -elapsedSteps * stepMsSafe));
      const initElapsedMs = Math.min(spanMs, Math.max(0, elapsedSteps * stepMsSafe));
      let cumPrev = 0;
      for (const piece of pieces) {
        const seg = document.createElement('i');
        seg.className = `strip-live__seg strip-live__seg--${piece.part}`;
        seg.style.top = `${ROW_TOP}px`;
        seg.style.height = `${ROW_H}px`;
        seg.style.left = `${piece.start * px + 1}px`;
        seg.style.width = `${Math.max(6, piece.len * px - 2)}px`;
        (piece.row ? liveEl2 : liveEl).appendChild(seg);
        if (!canAnimate) {
          // No clock (guest pre-sync): safe static nub only — never NaN.
          seg.style.transform = 'scaleX(0)';
        } else {
          const anim = seg.animate(
            [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
            {
              duration: Math.max(20, piece.len * stepMsSafe),
              delay: baseWaitMs + cumPrev * stepMsSafe,
              fill: 'both',
              easing: 'linear',
            },
          );
          anim.currentTime = initElapsedMs;
          liveAnims.push(anim);
        }
        cumPrev += piece.len;
      }
    }
  }

  /* ---------- audible step-boundary timer ---------- */

  /** Flip is-playing/is-bar-on for the step that is sounding right now. */
  function litAt(local) {
    const n = Math.max(1, carrier.steps || view.steps);
    const at = ((Math.floor(local) % n) + n) % n;
    const hit = clustersByStep.get(at) ?? null;
    if (hit !== lastLitCluster) {
      if (lastLitCluster) eachEl(lastLitCluster, (el) => el.classList.remove('is-playing'));
      if (hit) eachEl(hit, (el) => el.classList.add('is-playing'));
      lastLitCluster = hit;
    }
    if (at % 16 === 0) {
      const bar = expanded && at >= 32
        ? barsEl2.children[Math.floor(at / 16) - 2] ?? null
        : barsEl.children[Math.floor(at / 16)] ?? null;
      if (bar !== lastLitBar) {
        lastLitBar?.classList.remove('is-bar-on');
        bar?.classList.add('is-bar-on');
        lastLitBar = bar;
      }
    }
  }

  /**
   * One self-restarting setTimeout aligned to the NEXT whole-step
   * boundary on the audible clock — replaces the rAF-frame is-playing
   * updates. Dies on stop/hidden; rearms from any tick while running.
   */
  function armStepTimer() {
    if (stepTimer || opts.hardLite() || !carrier.running) return;
    const stepMs = (carrier.seconds / Math.max(1, carrier.steps)) * 1000;
    const local = carrier.anchorStep + (performance.now() - carrier.anchorAt) / stepMs;
    const wait = Math.max(20, (1 - (local % 1)) * stepMs);
    stepTimer = setTimeout(() => {
      stepTimer = 0;
      if (!carrier.running) return;
      const now = carrier.anchorStep + (performance.now() - carrier.anchorAt) / stepMs;
      litAt(now);
      armStepTimer();
    }, wait);
  }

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
    if (view.steps !== 64) setExpanded(false);
    // Closed-note signature — a held finger's moves/holds change ONLY the
    // live overlay, so the whole cluster DOM must not rebuild for them.
    const canEdit = view.canEdit || (() => true);
    const sig = [
      view.steps, expanded, view.mode, view.instrument,
      ...view.notes
        .map((n) => `${n.voiceId}@${n.step}>${n.endStep}:${n.instrument}:${n.sample ?? ''}:${!canEdit(n)}`)
        .sort(),
    ].join('|');
    if (swapped || sig !== lastNotesSig) {
      lastNotesSig = sig;
      render();
    }
    syncLive();
  }

  /**
   * Called from the transport paint path every sixteenth. The carrier is
   * the only compositor leaf: --loop-seconds is rewritten only on start,
   * tempo change, or steps change; phase moves via Animation.currentTime.
   * Expanded mode runs a second carrier whose keyframes only sweep during
   * the loop's second half. Full/Soft-Lite flash the attacked cluster +
   * active bar; Hard-Lite writes nothing per step. Returns the raw phase
   * gap in steps (implied − step) so wire-driven callers can track a
   * latency estimate; null when the carrier isn't running.
   */
  /**
   * The carriers' CSS keyframe animations, captured once .is-running is on.
   * getAnimations() can lag one style flush right after the class lands —
   * the offsetWidth read forces it so the first tick never misses.
   */
  function carrierAnims() {
    let anims = carrierEl.getAnimations?.() ?? [];
    if (!anims.length && strip.classList.contains('is-running')) {
      void carrierEl.offsetWidth;
      anims = carrierEl.getAnimations?.() ?? [];
    }
    const second = expanded ? (carrierEl2.getAnimations?.() ?? []) : [];
    return [...anims, ...second];
  }

  /**
   * Seek the running keyframe sweep to `posSteps` (loop-local) via
   * Animation.currentTime — the honest WAAPI phase write. No
   * animation-delay rewrites (they double-count elapsed sweep time on
   * mobile compositors) and no inline transform (a running animation
   * would beat it). Only a >10ms circular drift — or an explicit retune —
   * writes, so steady-state costs zero DOM mutations.
   */
  function applyPhase(posSteps, force = false) {
    const n = Math.max(1, carrier.steps);
    const loopMs = carrier.seconds * 1000;
    const pMs = ((((posSteps % n) + n) % n) / n) * loopMs;
    for (const anim of carrierAnims()) {
      const have = ((anim.currentTime ?? 0) % loopMs + loopMs) % loopMs;
      let drift = Math.abs(have - pMs);
      if (drift > loopMs / 2) drift = loopMs - drift;
      if (force || drift > 10) anim.currentTime = pMs;
    }
  }

  function tick({ step, running, beatSeconds, steps, frac = 0, slackMs = DRIFT_MS, drivePos = null }) {
    const n = Math.max(1, steps || view.steps);
    const loopS = Math.max(0.25, (n * beatSeconds) / 4);
    if (running) {
      const stepMs = (loopS / n) * 1000;
      const now = performance.now();
      // `frac` = how far into `step` the clock already is at this instant —
      // negative when the callback fires early. Anchoring at `step + frac`
      // instead of the callback moment removes the lead/lag the carrier
      // used to inherit from delivery jitter (audio draw calls on the host,
      // delayed pulse packets on the guest).
      const at = step + frac;
      let implied = carrier.anchorStep + (now - carrier.anchorAt) / stepMs;
      if (drivePos != null) {
        /* Driven mode: the CSS sweep keeps running on the compositor and
           the caller's clock re-anchors it via currentTime — no rAF on
           the main thread, no inline transforms, no delay writes. The
           retune needs a tolerance: a duration write mid-flight re-reads
           the animation fraction and glitches the playhead for a frame,
           so sub-1.5% loop changes (PLL trim noise) must not rewrite it —
           the >10ms phase gate absorbs the rate slack instead. */
        const retune = !carrier.running || carrier.steps !== n
          || Math.abs(carrier.seconds - loopS) > Math.max(0.02, carrier.seconds * 0.015);
        carrier = { running: true, seconds: loopS, steps: n, anchorStep: drivePos, anchorAt: now, parked: -1 };
        strip.classList.add('is-running', 'is-driven');
        carrierEl.style.transform = '';
        carrierEl2.style.transform = '';
        // The DOM var must track a retune too — without this write the CSS
        // sweep keeps its stale duration (e.g. a 16-step default on the
        // guest before host:state lands) and free-runs at the wrong rate,
        // so every anchor write yanks the playhead.
        if (retune) strip.style.setProperty('--loop-seconds', `${loopS}s`);
        applyPhase(drivePos, retune);
        implied = drivePos;
      } else {
        const drift = Math.abs(implied - at) * stepMs;
        if (!carrier.running || carrier.steps !== n || drift > slackMs
          || Math.abs(carrier.seconds - loopS) > Math.max(0.02, carrier.seconds * 0.015)) {
          carrier = { running: true, seconds: loopS, steps: n, anchorStep: at, anchorAt: now, parked: -1 };
          strip.classList.remove('is-driven');
          strip.style.setProperty('--loop-seconds', `${loopS}s`);
          strip.classList.add('is-running');
          applyPhase(at, true);
        }
      }
      if (!opts.hardLite()) {
        litAt(at);
        armStepTimer();
      }
      return implied - step;
    }
    if (carrier.running || carrier.parked !== step) {
      carrier = { ...carrier, running: false, parked: step };
      if (stepTimer) { clearTimeout(stepTimer); stepTimer = 0; }
      strip.classList.remove('is-running', 'is-driven');
      const local = step % n;
      positionCarriers(((local % n) + n) % n);
    }
    return null;
  }

  function destroy() {
    clearTimeout(drag?.holdTimer);
    if (stepTimer) { clearTimeout(stepTimer); stepTimer = 0; }
    clearLive();
    strip.remove();
    overlay.remove();
  }

  syncGate();
  return {
    el: strip,
    overlay,
    setData,
    setExpanded,
    tick,
    dismiss,
    destroy,
    get clusters() {
      return clusters;
    },
    get expanded() {
      return expanded;
    },
  };
}
