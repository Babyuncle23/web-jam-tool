/**
 * Voice watchdog — the last line of defence against stuck notes.
 *
 * Every voice in the jam carries a lease: `{leaseId, voiceId, owner, kind,
 * gen, stale, attackedAt, deadlineSteps, deadlineAbs}` (see leaseOwnerOf in
 * synth.js / sampler.js). The engines are cooperative — releases land on the
 * right envelopes — but packets drop, pages freeze, and pending decodes
 * flush late. This module sweeps the lease tables on an interval and kills
 * what provably should not sound:
 *
 *   stale            — gen-bumped strays: a pending attack that materialized
 *                      after its owner was swept (the lookAhead race makes
 *                      scheduled starts un-cancellable; the generation marks
 *                      them dead on arrival).
 *   loop-stopped     — kind 'loop' while the transport is not running: loop
 *                      playback re-fires on the next rearm, so a surviving
 *                      voice is always a leak.
 *   loop-orphan      — the recorder no longer carries the voiceId (erased,
 *                      restored, peer left). A short grace covers attack-vs-
 *                      index ordering inside one tick.
 *   loop-deadline    — attackedAt + deadlineSteps resolved at the LIVE step
 *                      size + margin (loopSeconds*1.25 + release + 1 step):
 *                      a legit L-1-step note survives a previewBpm slowdown,
 *                      a missed 'up' does not.
 *   oneshot-overrun  — a one-shot outliving buffer-end + release.
 *   dead-owner       — a guest silent > guestTtlMs (they ping ~3.4 s): every
 *                      live/preview/smp voice goes, recorded loops stay —
 *                      releaseOwner encodes exactly that split.
 *   finger-orphan    — a live/preview synth lease whose finger record
 *                      (padFingers / previewHolds) is gone for > orphanSec:
 *                      the 'up' landed but the release was lost.
 *
 * `smp:` live hits are exempt from the finger oracle — pad holds are tracked
 * inside the grid, not padFingers — and from deadlines; the owner TTL is
 * their backstop.
 */

const DEFAULT_GUEST_TTL_MS = 12000;
const DEFAULT_ORPHAN_SEC = 1;
const DEFAULT_RELEASE_SEC = 0.5;
const DEFAULT_INTERVAL_MS = 500;

export function createVoiceWatchdog({
  synth,
  sampler,
  /** () => Map<playerId, recorder> — recorders answer hasVoice/stepSeconds/loopSeconds. */
  loops,
  transportRunning,
  /** (leaseId) => boolean — the finger-record oracle for synth live/preview voices. */
  isHeld,
  /** () => Map<peerId, last-heard ms epoch>. */
  lastHeard,
  /** () => audio-render seconds (the clock attackedAt/deadlineAbs live on). */
  clock,
  now = () => Date.now(),
  guestTtlMs = DEFAULT_GUEST_TTL_MS,
  orphanSec = DEFAULT_ORPHAN_SEC,
  releaseSec = DEFAULT_RELEASE_SEC,
  intervalMs = DEFAULT_INTERVAL_MS,
} = {}) {
  let timer = 0;
  /** Bounded action log — probe + diagnostics inspect this. */
  const actions = [];
  const deadOwners = new Set();

  function note(action) {
    actions.push({ t: now(), ...action });
    if (actions.length > 64) actions.splice(0, actions.length - 64);
  }

  /** A loop voice dies with its `~`/`@`/`@@` descendants. */
  function kill(engine, lease, why) {
    try {
      engine.release?.(lease.leaseId, clock());
      engine.releaseMatching?.(`${lease.leaseId}~`, clock());
      engine.releaseMatching?.(`${lease.leaseId}@`, clock());
    } catch {
      /* a dead engine must not stall the sweep */
    }
    note({ why, leaseId: lease.leaseId, owner: lease.owner, kind: lease.kind });
  }

  function sweepEngine(engine, rows, running, heard, nowMs, t) {
    if (!engine) return;
    for (const lease of rows) {
      if (lease.stale) {
        kill(engine, lease, 'stale-gen');
        continue;
      }
      if (lease.kind === 'loop') {
        if (!running) {
          kill(engine, lease, 'loop-stopped');
          continue;
        }
        const recorder = loops()?.get(lease.owner);
        if (!recorder || !recorder.hasVoice?.(lease.voiceId)) {
          if (t - lease.attackedAt > orphanSec) kill(engine, lease, 'loop-orphan');
          continue;
        }
        if (lease.deadlineSteps != null) {
          const step = recorder.stepSeconds || 0.125;
          const deadline =
            lease.attackedAt + lease.deadlineSteps * step + (recorder.loopSeconds || 0) * 1.25 + releaseSec + step;
          if (t > deadline) kill(engine, lease, 'loop-deadline');
        }
        continue;
      }
      if (lease.kind === 'oneshot') {
        if (lease.deadlineAbs != null && t > lease.deadlineAbs + releaseSec) {
          kill(engine, lease, 'oneshot-overrun');
        }
        continue;
      }
      // 'live' | 'preview' — 'host' is the page this watchdog runs on: alive
      // by definition, never TTL'd.
      const heardAt = heard.get(lease.owner);
      if (lease.owner !== 'host' && (heardAt === undefined || nowMs - heardAt > guestTtlMs)) {
        if (!deadOwners.has(lease.owner)) note({ why: 'dead-owner', owner: lease.owner });
        deadOwners.add(lease.owner);
        continue;
      }
      if (engine === synth && isHeld && !isHeld(lease.leaseId) && t - lease.attackedAt > orphanSec) {
        kill(engine, lease, 'finger-orphan');
      }
    }
  }

  function sweep() {
    const t = clock();
    const nowMs = now();
    const running = Boolean(transportRunning?.());
    const heard = lastHeard?.() ?? new Map();
    deadOwners.clear();
    sweepEngine(synth, synth?.leases?.() ?? [], running, heard, nowMs, t);
    sweepEngine(sampler, sampler?.leases?.() ?? [], running, heard, nowMs, t);
    for (const owner of deadOwners) {
      synth?.releaseOwner?.(owner);
      sampler?.releaseOwner?.(owner);
    }
    return deadOwners.size;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      try {
        sweep();
      } catch {
        /* the watchdog itself must never take the view down */
      }
    }, intervalMs);
    if (timer?.unref) timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = 0;
  }

  return {
    sweep,
    start,
    stop,
    get running() {
      return Boolean(timer);
    },
    /** Most recent kill/dead-owner actions (bounded ring, newest last). */
    get actions() {
      return actions.slice();
    },
  };
}
