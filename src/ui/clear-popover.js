/**
 * The scoped-clear menu anchored under the trash button. Right-aligned to the
 * anchor, clamped inside the viewport, and dismissed by an outside tap,
 * Escape, a resize/rotation or an anchor re-tap (the caller toggles).
 *
 * Touch dismissal waits for touchend: dropping the backdrop at touchstart
 * would let the release land on the XY pad underneath and sound a stray
 * note. Mouse and pen close on pointerdown — preventing the press kills the
 * whole compatibility mouse chain, so no trailing click re-hit-tests the pad.
 *
 * Row spec: { id, label, summary?, badge?, swatch?, disabled?, danger?,
 *             action?, hold? } — action() runs on tap and closes; hold() runs
 * once the 600 ms arm completes (a short tap only disarms).
 */
import { pressable, setControlEnabled, bindHoldTap } from './quiet-touch.js';

const EDGE = 8;
const GAP = 6;

function viewportBox() {
  const view = window.visualViewport;
  return {
    width: view?.width ?? window.innerWidth,
    height: view?.height ?? window.innerHeight,
  };
}

function buildRow(spec, cancels, close) {
  const row = pressable(`clear-pop__row${spec.danger ? ' clear-pop__row--danger' : ''}`);
  row.setAttribute('role', 'menuitem');
  if (spec.id) row.dataset.row = spec.id;
  if (spec.swatch) {
    const dot = document.createElement('span');
    dot.className = 'clear-pop__swatch';
    dot.style.setProperty('--inst', spec.swatch);
    row.append(dot);
  }
  const label = document.createElement('span');
  label.className = 'clear-pop__label';
  label.append(document.createTextNode(spec.label));
  if (spec.summary) {
    const small = document.createElement('small');
    small.textContent = spec.summary;
    label.append(small);
  }
  row.append(label);
  if (spec.badge != null && spec.badge !== '') {
    const badge = document.createElement('span');
    badge.className = 'clear-pop__badge';
    badge.textContent = String(spec.badge);
    row.append(badge);
  }
  if (spec.disabled) {
    setControlEnabled(row, false);
  } else if (spec.hold) {
    // A touch pointer is implicitly captured by the element it lands on, so
    // sliding a finger off never produces the pointerleave bindHoldTap
    // listens for — watch the pointer's real hit target and disarm instead.
    const cancel = bindHoldTap(row, {
      ms: 600,
      arm: 'is-arming',
      onHold: () => {
        spec.hold();
        close();
      },
      onTap: () => {},
    });
    const stray = (event) => {
      if (!row.classList.contains('is-arming')) return;
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (hit !== row && !row.contains(hit)) cancel();
    };
    row.addEventListener('pointermove', stray);
    cancels.push(() => {
      cancel();
      row.removeEventListener('pointermove', stray);
    });
  } else {
    row.addEventListener('click', () => {
      spec.action?.();
      close();
    });
  }
  return row;
}

export function openClearPopover(anchor, { mount, rows = [] } = {}) {
  const backdrop = document.createElement('div');
  backdrop.className = 'clear-pop__backdrop';
  const card = document.createElement('div');
  card.className = 'clear-pop';
  card.setAttribute('role', 'menu');
  card.setAttribute('aria-label', 'Clear notes');

  const cancels = [];
  let open = true;
  const api = {
    get isOpen() {
      return open;
    },
    backdrop,
    card,
    close,
  };
  for (const spec of rows) card.append(buildRow(spec, cancels, () => api.close()));

  function place() {
    const rect = anchor.getBoundingClientRect();
    const { width: vw, height: vh } = viewportBox();
    card.style.visibility = 'hidden';
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    let left = Math.max(EDGE, Math.min(rect.right - w, vw - w - EDGE));
    let top = rect.bottom + GAP;
    if (top + h > vh - EDGE) top = Math.max(EDGE, rect.top - GAP - h);
    top = Math.min(top, Math.max(EDGE, vh - h - EDGE));
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
    card.style.visibility = '';
  }

  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    api.close();
    anchor?.focus?.();
  };
  const onViewportChange = () => api.close();

  /** Touches the backdrop swallows whole so the release can't fall through. */
  const pending = new Set();
  backdrop.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch') return;
    event.preventDefault();
    event.stopPropagation();
    api.close();
  });
  backdrop.addEventListener(
    'touchstart',
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      for (const touch of event.changedTouches) pending.add(touch.identifier);
    },
    { passive: false },
  );
  backdrop.addEventListener(
    'touchend',
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      let ended = false;
      for (const touch of event.changedTouches) {
        if (pending.delete(touch.identifier)) ended = true;
      }
      if (ended || !event.touches.length) api.close();
    },
    { passive: false },
  );
  backdrop.addEventListener('touchcancel', (event) => {
    for (const touch of event.changedTouches) pending.delete(touch.identifier);
  });
  backdrop.addEventListener('contextmenu', (event) => event.preventDefault());

  function close() {
    if (!open) return;
    open = false;
    for (const cancel of cancels.splice(0)) cancel();
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('orientationchange', onViewportChange);
    window.visualViewport?.removeEventListener('resize', onViewportChange);
    anchor?.setAttribute('aria-expanded', 'false');
    backdrop.remove();
    card.remove();
  }

  (mount ?? anchor?.parentElement ?? document.body).append(backdrop, card);
  anchor?.setAttribute('aria-expanded', 'true');
  place();
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', onViewportChange);
  window.visualViewport?.addEventListener('resize', onViewportChange);
  return api;
}
