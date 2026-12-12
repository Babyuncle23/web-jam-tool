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
/* Touch fingers need taller rows than a mouse does: on coarse pointers the
   row floor is 18px so a pinch-out never shrinks strips below a fat-finger
   target; pointer:fine desktops keep the compact 10px overview. */
const ROW_MIN = window.matchMedia?.('(pointer: coarse)').matches ? 18 : 10;
const ROW_MAX = 64;

/** Row height — variable like stepPx: pinch and the scrollbar grips set it. */
function rowSize(scrollEl) {
  const px = Number(scrollEl?.__rowPx);
  return px >= ROW_MIN && px <= ROW_MAX ? px : ROW_PX;
}
const RULER_PX = 26;
export const ROLL_KEY_PX = 42;
const KEY_PX = ROLL_KEY_PX;
const OCTAVE = 12;
/** Dead margin after the last step — it keeps step 31's right edge and its
 * resize grip clear of the native scrollbar; taps there write nothing. */
export const ROLL_RPAD_PX = 10;
const RPAD_PX = ROLL_RPAD_PX;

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
    scrollEl.__onSelection?.(scrollEl.__selected);
    return { notes: notes.length, steps: safeSteps };
  }
  scrollEl.__frame = frame;

  /* A slim dead margin past the last step keeps step 31's right edge — and
     its resize grip — clear of the native scrollbar. */
  const rpad = RPAD_PX;
  const sheet = document.createElement('div');
  sheet.className = 'roll__sheet';
  sheet.style.width = `${KEY_PX + safeSteps * stepPx + rpad}px`;
  sheet.style.height = `${RULER_PX + Math.max(1, rows.length) * rowPx}px`;
  sheet.style.gridTemplateColumns = `${KEY_PX}px ${safeSteps * stepPx + rpad}px`;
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
  // The grid playhead repeats as a bright tick on the ruler's lower edge —
  // where the eyes look for "now" it stays readable over the dim bar labels.
  const rulerTick = document.createElement('div');
  rulerTick.className = 'roll__ruler-play';
  rulerTick.hidden = true;
  ruler.append(rulerTick);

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
      for (const seg of wrapSegments(note, duration, safeSteps)) {
        grid.append(
          makeStrip(scrollEl, note, place.midi, place.row, duration, seg, { steps: safeSteps, stepPx, rowPx, colorFor, onResize, owner }),
        );
      }
    }
  }

  const playhead = document.createElement('div');
  playhead.className = 'roll__playhead';
  playhead.hidden = true;
  const marquee = document.createElement('div');
  marquee.className = 'roll__marquee';
  marquee.hidden = true;
  grid.append(playhead, marquee);

  keys.style.height = `${rows.length * rowPx}px`;
  sheet.append(corner, ruler, keys, grid);
  scrollEl.replaceChildren(sheet);
  scrollEl.scrollLeft = previousLeft;
  if (anchorMidi != null && rowOf.has(anchorMidi)) {
    scrollEl.scrollTop = Math.max(0, RULER_PX + rowOf.get(anchorMidi) * rowPx + anchorDelta);
  } else {
    scrollEl.scrollTop = previousTop;
  }
  markScrollEdges(scrollEl, 'both');
  scrollEl.__onSelection?.(scrollEl.__selected);
  return { notes: notes.length, steps: safeSteps };
}

/**
 * A note crossing the loop seam draws as two strips sharing one voiceId:
 * the head ends flat at the last step, the tail continues from step 0.
 * 'main' is an unwrapped note's only segment.
 */
export function wrapSegments(note, duration, steps) {
  const head = Math.max(1, Math.min(duration, steps - note.step));
  if (head >= duration) return [{ start: note.step, len: duration, part: 'main' }];
  return [
    { start: note.step, len: head, part: 'head' },
    { start: 0, len: duration - head, part: 'tail' },
  ];
}

/** This segment's step span for a note of `duration`: the head caps at the
 * seam, the tail gets whatever wrapped past it (0 → hidden). */
function segLen(item, duration, steps) {
  const step = Number(item.dataset.step) || 0;
  const head = Math.max(1, Math.min(duration, steps - step));
  return item.dataset.part === 'tail' ? Math.max(0, duration - head) : head;
}

/** The tail element a note already grew — it shares voice and midi with the head. */
function findTailStrip(strip) {
  for (const el of strip.parentElement?.querySelectorAll('.roll__note--tail') ?? []) {
    if (el.dataset.voice === strip.dataset.voice && el.dataset.midi === strip.dataset.midi) return el;
  }
  return null;
}

/** Everything one strip paints — an identical signature keeps the element. */
function stripSignature(note, midi, row, duration, part, colorFor, owner) {
  const remote = Boolean(note.owner && owner && note.owner !== owner);
  return [note.step, midi, row, duration, part, note.instrument || '', remote ? 1 : 0, colorFor(note)].join('|');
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

/** One strip segment: geometry, colors and the drag/resize bindings for a row. */
function makeStrip(scrollEl, note, midi, row, duration, seg, { steps, stepPx, rowPx = ROW_PX, colorFor, onResize, owner }) {
  const lanes = scrollEl.__lanes;
  const lane = lanes ? lanes[midi] : null;
  const strip = pressable('roll__note');
  strip.dataset.voice = note.voiceId;
  strip.dataset.step = String(note.step);
  strip.dataset.midi = String(midi);
  strip.dataset.duration = String(duration);
  strip.dataset.part = seg.part;
  strip.dataset.instrument = note.instrument || '';
  strip.dataset.owner = note.owner || '';
  /* Z-order used to come from a DOM re-append pass over every strip on each
     patch; now it rides a custom property. The viewed instrument's strips
     sit above the rest, and among them shorter strips sit above longer —
     same stacking the old sort produced, with no layout work. */
  const ownStrip = strip.dataset.instrument === scrollEl.__instrument;
  strip.style.setProperty('--strip-z', String(ownStrip ? 10 + Math.max(0, 64 - Math.round(duration)) : 2));
  // Foreign-instrument strips render as dimmed context only — CSS turns off
  // their hit-testing so taps/drags land on the grid (place/pan) and their
  // resize grips can't be grabbed. A slightly taller strip peeks a 2 px edge
  // out from under a same-cell note of the viewed instrument.
  if (!ownStrip) strip.classList.add('is-foreign');
  if (note.owner && owner && note.owner !== owner) strip.classList.add('is-remote');
  if (scrollEl.__selected?.has(note.voiceId)) strip.classList.add('is-selected');
  if (seg.part !== 'main') strip.classList.add(`roll__note--${seg.part}`);
  const width = Math.max(stepPx - 2, seg.len * stepPx - 2);
  strip.style.left = `${seg.start * stepPx + 1}px`;
  strip.style.width = `${width}px`;
  strip.style.top = `${row * rowPx + (ownStrip ? 3 : 1)}px`;
  strip.style.height = `${Math.max(6, rowPx - (ownStrip ? 6 : 2))}px`;
  strip.style.background = colorFor(note);
  strip.textContent = lane ? lane.label : midiToName(midi);
  /* box-sizing:border-box floors every strip at padding+border = 26px — at
     phone-zoomed-out stepPx a 1-step strip painted ~3 steps wide and ate its
     neighbours' taps. is-narrow collapses that floor (~8px) so the painted
     width tracks the logical one; is-short additionally hides the grip dash
     so the caption stays readable. */
  const narrow = width < 30;
  if (narrow) strip.classList.add('is-narrow');
  if (width < 36) strip.classList.add('is-short');
  if (rowPx < 20) strip.classList.add('is-tiny');
  strip.setAttribute(
    'aria-label',
    seg.part === 'tail'
      ? `${lane ? lane.label : midiToName(midi)}, continues from the loop start`
      : lane
        ? `${lane.label} hit, delete or drag`
        : `${midiToName(midi)}, delete, move, or drag the right edge`,
  );
  // One-shot hits are fixed at one step; gate pads stretch like notes. Both
  // halves of a wrapped note carry the grip — the head's right edge is the
  // seam, and pulling it grows or sheds the tail live. Foreign strips stay
  // grip-free: an inert handle on somebody else's layer is a visual lie.
  if (ownStrip && (!lane || sampleMode(lane.id) === 'gate')) {
    const grip = document.createElement('span');
    grip.className = 'roll__resize';
    grip.setAttribute('aria-hidden', 'true');
    // Hit-zone tracks the painted width (the border-box floor widens short
    // strips): ≥8px to grab, capped at 22px and ~42% so the body stays free
    // for the move drag.
    const painted = Math.max(width, narrow ? 8 : 26);
    grip.style.width = `${Math.min(22, Math.max(8, Math.round(painted * 0.42)))}px`;
    strip.append(grip);
    bindResize(grip, strip, note, duration, steps, onResize);
  }
  bindStrip(strip, scrollEl, steps);
  strip.__sig = stripSignature(note, midi, row, duration, seg.part, colorFor, owner);
  // A resize that crosses the seam grows the tail here — waiting for the
  // commit repaint would leave the drag looking dead-ended at the edge.
  if (seg.part !== 'tail') {
    strip.__spawnTail = () => {
      const found = findTailStrip(strip);
      if (found) return found;
      const span = Number(strip.dataset.duration) || duration;
      const room = Math.max(1, steps - note.step);
      if (span <= room) return null;
      strip.classList.add('roll__note--head');
      const tail = makeStrip(
        scrollEl,
        note,
        midi,
        row,
        span,
        { start: 0, len: span - room, part: 'tail' },
        { steps, stepPx: stepSize(scrollEl), rowPx: rowSize(scrollEl), colorFor, onResize, owner },
      );
      strip.parentElement?.append(tail);
      return tail;
    };
  }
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
      for (const seg of wrapSegments(note, duration, steps)) {
        wanted.set(`${note.voiceId}@${place.midi}@${seg.part}`, { note, midi: place.midi, row: place.row, duration, seg });
      }
    }
  }
  const kept = new Map();
  for (const strip of grid.querySelectorAll('.roll__note')) {
    const key = `${strip.dataset.voice}@${strip.dataset.midi}@${strip.dataset.part || 'main'}`;
    if (!wanted.has(key) || kept.has(key)) strip.remove();
    else kept.set(key, strip);
  }
  for (const [key, item] of wanted) {
    const strip = kept.get(key);
    const sig = stripSignature(item.note, item.midi, item.row, item.duration, item.seg.part, colorFor, owner);
    if (strip && strip.__sig === sig) {
      strip.classList.toggle('is-selected', Boolean(scrollEl.__selected?.has(item.note.voiceId)));
      continue;
    }
    const next = makeStrip(scrollEl, item.note, item.midi, item.row, item.duration, item.seg, {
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
}

/** Put one pitch row in the middle of the roll. Used when Notes opens. */
/**
 * Scroll the roll so `midi` sits centred in the usable band under the sticky
 * ruler. `keepMidis` (rows holding the viewer's own notes) widens the reveal:
 * when the whole own-note range fits the screen it is kept fully clear of the
 * ruler instead of letting the top strip slide half-hidden under it; when the
 * range is wider than the screen, a note that would straddle the ruler's
 * lower edge gets a small lift — or stays fully out of frame — never sliced
 * in half.
 */
export function scrollRollToMidi(scrollEl, midi, keepMidis) {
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
  let target = rowTop - RULER_PX - (usable - rowPx) / 2;
  const keep = [...new Set((keepMidis || []).map((m) => midis.indexOf(Math.round(Number(m)))).filter((i) => i >= 0))].sort(
    (a, b) => a - b,
  );
  if (keep.length) {
    const topRowTop = RULER_PX + keep[0] * rowPx;
    const botRowBottom = RULER_PX + (keep[keep.length - 1] + 1) * rowPx;
    const span = botRowBottom - topRowTop;
    if (span <= usable - 8) {
      // The whole own-note range fits: pull the top clear of the ruler while
      // keeping the bottom inside the frame.
      target = Math.min(target, topRowTop - RULER_PX - 4);
      target = Math.max(target, botRowBottom - view + 4);
    } else {
      // Wider than the screen: at most one row can straddle the ruler's lower
      // edge — lift it fully into view when the shift is small, else park the
      // note completely above the frame instead of cutting it in half.
      for (const idx of keep) {
        const top = RULER_PX + idx * rowPx;
        if (top < target + RULER_PX && top + rowPx > target + RULER_PX) {
          const lift = top - RULER_PX - 4;
          const shift = target - lift;
          target = shift <= rowPx * 2 ? lift : top + rowPx;
          break;
        }
      }
    }
  }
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
  const tick = scrollEl.querySelector('.roll__ruler-play');
  const show = step >= 0;
  if (head) head.hidden = !show;
  if (tick) tick.hidden = !show;
  if (!show || !head) return;
  const x = `translateX(${step * stepSize(scrollEl)}px) translateX(-50%)`;
  head.style.transform = x;
  if (tick) tick.style.transform = x;
}

export function noteDuration(note, steps) {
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
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size !== 2 || pinch) return;
      const [a, b] = [...pointers.values()];
      const rect = scrollEl.getBoundingClientRect();
      pinch = {
        rawDx0: Math.abs(a.x - b.x),
        rawDy0: Math.abs(a.y - b.y),
        dx0: Math.max(24, Math.abs(a.x - b.x)),
        dy0: Math.max(24, Math.abs(a.y - b.y)),
        step0: stepSize(scrollEl),
        row0: rowSize(scrollEl),
        anchorX: scrollEl.scrollLeft + (a.x + b.x) / 2 - rect.left - KEY_PX,
        anchorY: scrollEl.scrollTop + (a.y + b.y) / 2 - rect.top - RULER_PX,
        zoomedX: false,
        zoomedY: false,
        streakX: 0,
        streakY: 0,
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
    /* A gesture that only moves one axis must leave the other alone — a
       sideways pinch has a dead ~0px vertical axis, and without the floor
       check its ratio would collapse the rows. An axis latches into zoom
       only after its spread held ~18px from the start across two frames —
       two fingers that move together (a pan) wobble the spread one frame
       and reset it the next as the non-atomic moves land, so a single-frame
       deviation leaks pans into a spurious zoom. */
    pinch.streakX = Math.abs(spreadX - pinch.rawDx0) > 18 ? pinch.streakX + 1 : 0;
    pinch.streakY = Math.abs(spreadY - pinch.rawDy0) > 18 ? pinch.streakY + 1 : 0;
    pinch.zoomedX = pinch.zoomedX || (Math.max(spreadX, pinch.rawDx0) > 16 && pinch.streakX >= 2);
    pinch.zoomedY = pinch.zoomedY || (Math.max(spreadY, pinch.rawDy0) > 16 && pinch.streakY >= 2);
    const appliedX = pinch.zoomedX
      ? (scrollEl.__onZoom?.(pinch.step0 * Math.max(0.2, Math.min(6, spreadX / pinch.dx0))) ?? pinch.step0)
      : pinch.step0;
    const appliedY = pinch.zoomedY
      ? (scrollEl.__onZoomY?.(pinch.row0 * Math.max(0.2, Math.min(6, spreadY / pinch.dy0))) ?? pinch.row0)
      : pinch.row0;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    scrollEl.scrollLeft = Math.max(0, KEY_PX + pinch.anchorX * (appliedX / pinch.step0) - (midX - rect.left));
    scrollEl.scrollTop = Math.max(0, RULER_PX + pinch.anchorY * (appliedY / pinch.row0) - (midY - rect.top));
  };

  scrollEl.addEventListener('pointerdown', (event) => {
    if (pinch || event.button !== 0) return;
    if (event.target.closest('.roll__note, .roll__keys')) return;
    const grid = scrollEl.querySelector('.roll__grid');
    const local = gridPoint(grid, event);
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      downAt: performance.now(),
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
    const heldMs = performance.now() - drag.downAt;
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
    // A resting finger is not a tap — past ~400ms the press is a think/hold,
    // not a write.
    if (heldMs >= 400) return;
    const place = scrollEl.__place;
    const midis = scrollEl.__midis || [];
    const steps = scrollEl.__steps || 16;
    if (!place || !grid || !midis.length) return;
    const point = gridPoint(grid, event);
    // The dead margin past the last step pads the scrollbar — no writes.
    if (point.y < 0 || point.y > grid.clientHeight || point.x < 0 || point.x >= steps * stepSize(scrollEl)) return;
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
  /* Alt+wheel or Ctrl+Shift+wheel: row height zoomed at the cursor — the
     same zoom the pinch gives on touch, coalesced through rAF so a fast
     wheel never rebuilds the sheet more than once a frame. */
  const wheelZoomY = { dy: 0, y: 0, raf: 0 };
  const applyWheelZoomY = () => {
    wheelZoomY.raf = 0;
    const before = rowSize(scrollEl);
    const rect = scrollEl.getBoundingClientRect();
    const anchorY = scrollEl.scrollTop + wheelZoomY.y - rect.top - RULER_PX;
    const wanted = before * Math.pow(1.15, -wheelZoomY.dy / 100);
    wheelZoomY.dy = 0;
    const applied = scrollEl.__onZoomY?.(wanted) ?? wanted;
    scrollEl.scrollTop = Math.max(0, RULER_PX + anchorY * (applied / before) - (wheelZoomY.y - rect.top));
  };
  scrollEl.addEventListener(
    'wheel',
    (event) => {
      if (event.altKey || ((event.ctrlKey || event.metaKey) && event.shiftKey)) {
        event.preventDefault();
        wheelZoomY.dy += event.deltaY;
        wheelZoomY.y = event.clientY;
        if (!wheelZoomY.raf) wheelZoomY.raf = requestAnimationFrame(applyWheelZoomY);
        return;
      }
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
    // Foreign strips are inert already (pointer-events:none); this guards the
    // synthetic-event path — a foreign note must never resize.
    if (strip.dataset.instrument !== grip.closest('.roll')?.__instrument) return;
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
    // A wrapped note's halves resize together — the head caps at the seam
    // and the tail grows or hides. With a group selected, the grip drags
    // every selected strip by the same step delta — one gesture, one undo.
    const siblings = () =>
      [...rollEl.querySelectorAll('.roll__note')].filter(
        (item) => item.dataset.voice === strip.dataset.voice && item.dataset.midi === strip.dataset.midi,
      );
    const members = () => {
      const selected = rollEl?.__selected;
      if (!rollEl?.__selectMode || !selected?.has(strip.dataset.voice) || selected.size < 2) return siblings();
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
    const paintSeg = (item, next) => {
      const stepPx = stepSize(rollEl);
      const len = segLen(item, next, steps);
      item.hidden = len <= 0;
      if (len <= 0) return;
      const w = Math.max(stepPx - 2, len * stepPx - 2);
      item.style.width = `${w}px`;
      item.classList.toggle('is-narrow', w < 30);
      item.classList.toggle('is-short', w < 36);
    };
    const applyWidth = (point) => {
      const dx = point.clientX - startX + (rollEl ? rollEl.scrollLeft - startLeft : 0);
      const stepPx = stepSize(grip.closest('.roll'));
      nextDuration = Math.max(1, Math.min(steps - 1, duration + Math.round(dx / stepPx)));
      const delta = nextDuration - duration;
      for (const item of members()) {
        const base = Number(item.dataset.duration) || 1;
        const next = Math.max(1, Math.min(steps - 1, base + delta));
        paintSeg(item, next);
        // The drag crossing the seam grows or sheds the continuation live —
        // the tail appears under the pointer, not a beat later at the repaint,
        // and the head's flat cut follows the wrap state in both directions.
        const room = Math.max(1, steps - (Number(item.dataset.step) || 0));
        if (item.dataset.part !== 'tail') {
          const tailLen = Math.max(0, next - room);
          item.classList.toggle('roll__note--head', tailLen > 0);
          if (tailLen > 0) {
            const tail = item.__spawnTail?.();
            if (tail) paintSeg(tail, next);
          }
        }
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
      if (swallowed() || ev.type === 'pointercancel') return;
      // A tap on the grip is a tap on the strip — the right edge is part of
      // the note's body, not a dead zone. Only a real drag resizes.
      if (!dragged) {
        if (rollEl?.__selectMode) {
          if (!rollEl.__selected) rollEl.__selected = new Set();
          const voice = strip.dataset.voice;
          if (rollEl.__selected.has(voice)) rollEl.__selected.delete(voice);
          else rollEl.__selected.add(voice);
          paintSelection(rollEl);
        } else {
          rollEl?.__onDelete?.(strip.dataset.voice);
        }
        return;
      }
      const delta = nextDuration - duration;
      const group = members();
      if (group.length > 1 && delta) {
        const changes = [];
        const seen = new Set();
        for (const item of group) {
          // Wrap halves share one voiceId — one change lands per note.
          if (seen.has(item.dataset.voice)) continue;
          seen.add(item.dataset.voice);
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
      // A rejected drag leaves no repaint — put the segment widths and the
      // head's seam class back where the committed duration left them.
      for (const item of group) {
        paintSeg(item, Number(item.dataset.duration) || 1);
        if (item.dataset.part !== 'tail') {
          item.classList.toggle('roll__note--head', item.dataset.part === 'head');
        }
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
      window.removeEventListener('blur', gone);
      onAudition?.({ down: false, midi, pointerId: event.pointerId });
    };
    // A window blur can swallow the pointerup entirely — close the audition
    // with a synthetic end so the preview voice never pins open.
    const gone = () => end({ pointerId: event.pointerId });
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    // If pointer capture fails, a release outside the strip would never reach it.
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', gone);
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
        // A wrapped note's halves travel as one strip — same voice, same row.
        scrollEl.querySelectorAll('.roll__note').forEach((item) => {
          if (item.dataset.voice === voice && item.dataset.midi === strip.dataset.midi) item.style.transform = shift;
        });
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
      const seen = new Set();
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
        // Wrap halves compute the same change — one lands per note.
        const change = {
          voiceId: item.dataset.voice,
          step: nextStep,
          midi: nextMidi,
          lane: scrollEl.__lanes?.[nextMidi]?.id,
        };
        const key = `${change.voiceId}@${change.step}@${change.midi}`;
        if (!seen.has(key)) {
          seen.add(key);
          changes.push(change);
        }
      }
      scrollEl.querySelectorAll('.roll__note').forEach((item) => {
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
  // offsetWidth/Height reflect the painted border-box — the marquee selects
  // what the user sees, including the border-box floor on sub-step strips.
  const width = strip.offsetWidth || parseFloat(strip.style.width) || stepSize(strip.closest('.roll'));
  const height = strip.offsetHeight || parseFloat(strip.style.height) || rowSize(strip.closest('.roll')) - 6;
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
