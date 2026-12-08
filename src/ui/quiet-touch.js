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

/**
 * Repeat-on-hold for the tempo steppers. A quick tap fires onTap once; a press
 * held past `armMs` starts onStep(size) pulses every `repeatMs`, stepping up
 * to size 5 once the hold passes `accelMs` (sizes, not values — the caller
 * snaps to multiples of 5). Release — or a lost pointer, cancel or window
 * blur — stops the series and calls onEnd so the last previewed value
 * commits. The trailing synthesized click is eaten like bindHoldTap's.
 */
export function bindHoldRepeat(el, { armMs = 350, repeatMs = 110, accelMs = 1200, onTap, onStep, onEnd } = {}) {
  let armTimer = 0;
  let repeatTimer = 0;
  let holdStart = 0;
  let held = false;  // a repeat series is running
  let fired = false; // a series ran — eat the click it tails
  const off = () => el.disabled || el.getAttribute('aria-disabled') === 'true';
  const clearTimers = () => {
    if (armTimer) clearTimeout(armTimer);
    armTimer = 0;
    if (repeatTimer) clearInterval(repeatTimer);
    repeatTimer = 0;
  };
  const step = () => {
    onStep?.(performance.now() - holdStart >= accelMs ? 5 : 1);
  };
  const blurEnd = () => end();
  const end = () => {
    clearTimers();
    window.removeEventListener('blur', blurEnd);
    if (!held) return;
    held = false;
    fired = true;
    onEnd?.();
  };
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || armTimer || repeatTimer || off()) return;
    holdStart = performance.now();
    armTimer = setTimeout(() => {
      armTimer = 0;
      held = true;
      step();
      repeatTimer = setInterval(step, repeatMs);
      window.addEventListener('blur', blurEnd);
    }, armMs);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel', 'lostpointercapture']) {
    el.addEventListener(type, end);
  }
  el.addEventListener('click', (event) => {
    if (fired) {
      fired = false;
      event.stopPropagation();
      return;
    }
    if (!off()) onTap?.(event);
  });
  return end;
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
    node?.closest?.('.pad, .btn, .chip, .mix-flag, .inst-card, .roll__note, .roll__key, .rhythm-strip, input[type="range"], [role="button"], [role="menuitem"]') ||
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
  // <label for> opens its control only through a trusted native click —
  // intercepting the tap and synthesizing an untrusted .click() loses the
  // gesture on iOS WebKit, so labels always take the native path.
  if (el.tagName === 'LABEL' && el.htmlFor) return false;
  if (el.getAttribute('aria-disabled') === 'true' || el.disabled) return false;
  if (el.closest('.pad')) return false;
  /* The strip's track is a pure pointer surface — clusters get no clicks.
     (The capsule lives outside .rhythm-strip and keeps its taps.) */
  if (el.closest('.rhythm-strip')) return false;
  if (el.matches('.roll__note, .roll__key, input')) return false;
  return el.matches('[role="button"], [role="menuitem"]');
}

/**
 * Pure gesture surfaces keep the touchstart veto: a drag on them must write,
 * never scroll — and their CSS already says touch-action: none. Everything
 * else (buttons, chips, cards) lets the browser take the gesture as a scroll;
 * a stationary tap still gets its synthesized click on touchend, and the
 * native click that now arrives as well is swallowed by suppressClick.
 */
function keepsVeto(el) {
  return Boolean(el?.closest?.('.pad, .rhythm-strip__track, .roll__key, .roll__note, .roll__resize, .sampler-pad, input[type="range"]'));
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

/** Nearest vertically scrollable ancestor — its travel tells a real scroll
    from a wobbly tap. */
function scrollHost(el) {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
  }
  return null;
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
      // A new physical gesture is never the trailing click of the last one —
      // arm a fresh suppression slot so it can't eat this tap's real click.
      suppressClick = null;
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
        const scroller = scrollHost(el);
        pending.set(touch.identifier, {
          el,
          x: touch.clientX,
          y: touch.clientY,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          scroller,
          ancTop: scroller?.scrollTop ?? 0,
          ancLeft: scroller?.scrollLeft ?? 0,
        });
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

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const el = event.target?.closest?.('[role="button"], [role="menuitem"]');
    if (!el || !inJamScreen(el)) return;
    if (el.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault();
    el.click();
  });
}
