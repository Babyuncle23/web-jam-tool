/**
 * Fixed bottom pill offering the genre tempo after a drum-preset tap.
 * One instance per view — show() resets the 6 s auto-hide, pointer/focus
 * pauses it, hide() snaps shut on Set or any manual BPM change. The pill
 * is display:none only while `hidden`; visibility/fades run on .is-on.
 */
const HINT_MS = 6000;
const FADE_MS = 240;

export function createTempoHint(el, { onSet } = {}) {
  let target = 0;
  let timer = 0;
  let fadeTimer = 0;
  let remaining = HINT_MS;
  let deadline = 0;
  if (!el) return { show() {}, hide() {}, get target() { return 0; } };

  const text = el.querySelector('.tempo-hint__text');
  const setBtn = el.querySelector('.tempo-hint__set');

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = 0;
  };
  const armTimer = () => {
    clearTimer();
    deadline = performance.now() + remaining;
    timer = setTimeout(hide, remaining);
  };
  const pause = () => {
    if (!timer) return;
    remaining = Math.max(400, deadline - performance.now());
    clearTimer();
  };
  const resume = () => {
    if (timer || el.hidden || !el.classList.contains('is-on')) return;
    armTimer();
  };

  function hide() {
    clearTimer();
    el.classList.remove('is-on');
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      if (!el.classList.contains('is-on')) el.hidden = true;
    }, FADE_MS + 40);
  }

  function show(label, bpm) {
    target = bpm;
    remaining = HINT_MS;
    if (text) text.textContent = `${label} · ${bpm} BPM`;
    clearTimeout(fadeTimer);
    el.hidden = false;
    // Two frames so the opacity/transform transition sees the unhidden node;
    // the timeout is a fallback — rAF stalls in occluded/background tabs.
    const arm = () => {
      if (!el.hidden && !el.classList.contains('is-on')) el.classList.add('is-on');
    };
    requestAnimationFrame(() => requestAnimationFrame(arm));
    setTimeout(arm, 120);
    armTimer();
  }

  setBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    hide();
    onSet?.(target);
  });
  setBtn?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setBtn.click();
    }
  });
  el.addEventListener('pointerenter', pause);
  el.addEventListener('pointerleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', resume);

  return {
    show,
    hide,
    get target() {
      return target;
    },
  };
}
