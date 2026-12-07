/**
 * TAP TEMPO — pure state machine, no DOM, unit-testable with an injected now().
 *
 * Callbacks:
 *   onPreview(bpm) — 2nd tap only: a visual guess, nothing touches the engine.
 *   onApply(bpm)   — 3rd+ tap: the preview is real enough to push into audio.
 *   onCommit(bpm)  — fires 350ms after the last applied tap (trailing edge).
 *   onCancel()     — a displayed-but-never-applied preview expired or was
 *                    cancelled: the caller should paint the committed tempo.
 *
 * Rules: taps <250ms apart are ignored (bounce); a gap >2000ms ends the series
 * and the tap starts a fresh one; the estimate uses the last 6 inter-onset
 * intervals, and with 5+ intervals drops min+max (trimmed mean). Result is
 * clamped to [40,200] and rounded. cancel()/flush() let the sheet resolve a
 * dangling series: flush() commits an applied preview immediately, cancel()
 * just reverts the display.
 */

const DEBOUNCE_MS = 250;
const RESET_MS = 2000;
const COMMIT_DELAY_MS = 350;
const MAX_INTERVALS = 6;
const TRIM_AT = 5;
const BPM_MIN = 40;
const BPM_MAX = 200;

export const clampTempo = (bpm) => Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round(Number(bpm) || 0)));

export function createTapTempo({ onPreview, onApply, onCommit, onCancel, now } = {}) {
  const time = typeof now === 'function' ? now : () => performance.now();
  let taps = [];
  let previewed = false; // onPreview was shown but nothing applied yet
  let applied = false;   // an applied (>=3 taps) tempo is waiting to commit
  let pendingBpm = null;
  let commitTimer = 0;

  const clearCommit = () => {
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = 0;
  };

  const armCommit = () => {
    clearCommit();
    commitTimer = setTimeout(() => {
      commitTimer = 0;
      const bpm = pendingBpm;
      taps = [];
      previewed = false;
      applied = false;
      onCommit?.(bpm);
    }, COMMIT_DELAY_MS);
  };

  const reset = () => {
    clearCommit();
    const wasPreviewed = previewed;
    taps = [];
    previewed = false;
    applied = false;
    // Only a shown-but-never-applied preview needs reverting — once onApply
    // ran, onCommit owns the tempo.
    if (wasPreviewed) onCancel?.();
  };

  const estimate = () => {
    const ioi = [];
    for (let i = 1; i < taps.length; i++) ioi.push(taps[i] - taps[i - 1]);
    let window = ioi.slice(-MAX_INTERVALS);
    if (window.length >= TRIM_AT) {
      window = [...window].sort((a, b) => a - b).slice(1, -1);
    }
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    return clampTempo(60000 / mean);
  };

  return {
    /** Register one tap. Returns the current estimate (null before the 2nd tap). */
    tap(at) {
      const t = at ?? time();
      const last = taps[taps.length - 1];
      if (last != null && t - last < DEBOUNCE_MS) return pendingBpm;
      if (last != null && t - last > RESET_MS) reset();
      taps.push(t);
      if (taps.length < 2) return pendingBpm;
      pendingBpm = estimate();
      if (taps.length === 2) {
        previewed = true;
        onPreview?.(pendingBpm);
      } else {
        // The estimate now drives the engine too — it is no longer a
        // visual-only preview, so expiry must not revert the display.
        previewed = false;
        applied = true;
        onApply?.(pendingBpm);
        armCommit();
      }
      return pendingBpm;
    },
    /** Sheet closed: commit an applied preview now, else just drop the series. */
    flush() {
      clearCommit();
      if (applied) {
        const bpm = pendingBpm;
        taps = [];
        applied = false;
        onCommit?.(bpm);
      } else reset();
    },
    /** Drop the series and ask the caller to revert the displayed tempo. */
    cancel() {
      reset();
    },
    get applied() {
      return applied;
    },
    get tapCount() {
      return taps.length;
    },
  };
}
