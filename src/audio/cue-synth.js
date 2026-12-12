/**
 * Guest "Cue" micro-synth — pure Web Audio, zero Tone.js.
 *
 * The AudioContext is created lazily by ensureRunning(), which the view only
 * calls inside confirmed gestures (the "Start practice" tap, a re-entry tap,
 * or a pad touch while in Cue) — guests who never enter Cue never build an
 * AudioContext at all. On iOS `navigator.audioSession.type = 'playback'`
 * opts the session out of silent-switch muting before the context exists.
 *
 * Voice parity: Cue, Hard-Lite and Full share the same factories —
 * native-synth.js createNativeVoices runs here on raw per-instrument input
 * gains (the bus the host would use), so every instrument sounds the same
 * on all three tiers. A zero-latency soft clip guards the sum of stacked
 * chords, then a single master gain lands Cue loudness on the Hard-Lite
 * mix level. 808 mono notes ride the same mono-stack rules TouchSynth
 * uses (lead = latest finger, covered notes wait underneath).
 */

import { createNativeVoices } from './native-synth.js';
import { MODE_VELOCITY } from './synth.js';
import { defaultLevels, clampFx } from './effects.js';

const MASTER_GAIN = 0.9;
/** Per-instrument trim on top of the shared level map — small offsets that
 * land each Cue voice within ±1.5 dB RMS of the Hard-Lite bus render. */
const CUE_TRIM = { organ: 0.94 };
const CLICK_GAIN = 0.07;

/** Step length of a queued sampler hit when no audio stands in for it. */
const CLICK_TAIL_S = 0.12;
const MONO_IDS = ['bass', '808'];
const monoIds = new Set(MONO_IDS);

/**
 * @param {{ AudioContextClass?: object, nav?: object, doc?: object }} [opts]
 *   Injection seams for the Node unit test — production callers pass nothing.
 */
export function createCueSynth({ AudioContextClass, nav, doc, ctxArgs } = {}) {
  const NAV = () => nav ?? (typeof navigator === 'undefined' ? null : navigator);
  const DOC = () => doc ?? (typeof document === 'undefined' ? null : document);

  let ctx = null;
  let master = null;
  let voiceSet = null;
  /** Diagnostic counter for tests — every consumed attack increments it. */
  let attacks = 0;
  const listeners = [];
  /** id → { instrument, freqs, source, startedAt, until } — every held note. */
  const held = new Map();
  /** instrument → Map(id → {freqs, until, seq}) for mono instruments. */
  const monoHeld = new Map(MONO_IDS.map((id) => [id, new Map()]));
  let monoSeq = 0;

  function build() {
    if (ctx) return ctx;
    const AC = AudioContextClass ?? globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!AC) return null;
    const n = NAV();
    try {
      if (n && 'audioSession' in n) n.audioSession.type = 'playback';
    } catch {
      /* Engines that expose the key but reject the setter — carry on. */
    }
    // ctxArgs lets tests/probes inject an OfflineAudioContext dict.
    ctx = new AC(ctxArgs ?? { latencyHint: 'interactive' });
    // voice inputs → sum → zero-latency soft clip → master → destination.
    const sum = ctx.createGain();
    const clip = ctx.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < curve.length; i += 1) {
      const x = (i / (curve.length - 1)) * 2 - 1;
      curve[i] = Math.tanh(x * 1.4) / Math.tanh(1.4);
    }
    clip.curve = curve;
    clip.oversample = 'none';
    master = ctx.createGain();
    master.gain.value = MASTER_GAIN;
    sum.connect(clip);
    clip.connect(master);
    master.connect(ctx.destination);
    const levels = defaultLevels();
    const inputs = {};
    for (const id of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
      const input = ctx.createGain();
      input.gain.value = (levels[id] ?? 0.8) * (CUE_TRIM[id] ?? 1);
      input.connect(sum);
      inputs[id] = input;
    }
    const facade = {
      getContext: () => ({
        rawContext: ctx,
        isOffline: typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext,
      }),
      immediate: () => ctx.currentTime,
    };
    voiceSet = createNativeVoices(facade, inputs, { pad: 6, organ: 6, kalimba: 5, synth: 5 });
    const onVisibility = () => {
      if (DOC()?.visibilityState === 'hidden') {
        // A frozen tab may never deliver the finger-up — held live voices
        // (releaseAt = Infinity) would ring forever. Scheduled loop blips
        // self-terminate; only 'live' leases need the cut.
        silence({ source: 'live' });
        return;
      }
      if (DOC()?.visibilityState === 'visible' && ctx && ctx.state !== 'closed') {
        // A suspended context needs a gesture to resume — try anyway: the
        // platform ignores it or silently succeeds, the next touch's
        // ensureRunning() covers the rest.
        try {
          ctx.resume?.();
        } catch {
          /* gesture-gated — the next touch recovers it */
        }
      }
    };
    const onDevice = () => {
      // Headphone (un)plug: the route follows automatically; a suspended
      // context still wants one resume attempt.
      try {
        if (ctx?.state === 'suspended') ctx.resume?.();
      } catch {
        /* best effort */
      }
    };
    const onState = () => {
      // iOS 'interrupted' (a call, Siri, a route grab): same stuck-voice
      // hole as a hidden tab — the finger-up never reaches us.
      if (ctx?.state === 'interrupted') silence({ source: 'live' });
    };
    ctx.addEventListener?.('statechange', onState);
    DOC()?.addEventListener?.('visibilitychange', onVisibility);
    NAV()?.mediaDevices?.addEventListener?.('devicechange', onDevice);
    listeners.push(
      [ctx, 'statechange', onState],
      [DOC(), 'visibilitychange', onVisibility],
      [NAV()?.mediaDevices, 'devicechange', onDevice],
    );
    return ctx;
  }

  /** Gesture-side guarantee: build once, resume if iOS parked the context. */
  function ensureRunning() {
    if (!build()) return false;
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try {
        ctx.resume?.()?.catch?.(() => {});
      } catch {
        /* resume is gesture-gated on some platforms */
      }
    }
    return true;
  }

  /** Same shaping TouchSynth applies: chords ride a flat 0.82 base scaled by
   * MODE_VELOCITY[chords], singles keep the y-tracking 0.35..0.9 curve. */
  const velocityOf = (y, instrument, chord) => {
    const shape = MODE_VELOCITY[instrument]?.[chord ? 'chords' : 'single'] ?? 1;
    return (chord ? 0.82 : 0.35 + 0.55 * clampFx(y ?? 0.55)) * shape;
  };

  /** Latest finger on a mono instrument wins; covered notes stay underneath
   * and resume when the lead lifts — same rule as TouchSynth's stack. */
  function monoAttack(id, instrument, freqs, t, velocity, until) {
    const stack = monoHeld.get(instrument);
    monoSeq += 1;
    stack.set(id, { freqs, until: until ?? Infinity, seq: monoSeq });
    voiceSet.voices[instrument].trigger(freqs, t, velocity);
  }

  function monoRelease(id, instrument, t) {
    const stack = monoHeld.get(instrument);
    const entry = stack.get(id);
    if (!entry) return false;
    stack.delete(id);
    const voice = voiceSet.voices[instrument];
    let lead = null;
    let leadSeq = -1;
    for (const [otherId, note] of stack) {
      if ((note.until ?? Infinity) <= t) {
        stack.delete(otherId);
        continue;
      }
      if (note.seq > leadSeq) {
        leadSeq = note.seq;
        lead = note;
      }
    }
    if (!lead) {
      voice.release([], t);
      return true;
    }
    // Only a released LEAD re-sounds what's underneath; a covered note
    // lifting leaves the live glide alone.
    if (!stack.size || entry.seq > lead.seq) voice.trigger(lead.freqs, t, lead.velocity ?? 0.65);
    return true;
  }

  /**
   * A touch/lane attack. `when` + `dur` make it a scheduled note;
   * `gainMul` attenuates it under live fingers.
   * Returns the number of voices the attack consumed (0 while suspended).
   */
  const offlineCtx = () =>
    typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext;

  function attack({ id, frequencies, instrument = 'pad', source = 'live', when, dur, gainMul = 1, y }) {
    if (!ctx || (ctx.state !== 'running' && !offlineCtx())) return 0;
    const freqs = (frequencies || []).filter((freq) => freq > 0);
    if (!freqs.length) return 0;
    const t = Math.max(Number(when) || 0, ctx.currentTime);
    const voice = voiceSet?.voices[instrument];
    if (!voice) return 0;
    const velocity = velocityOf(y, instrument, freqs.length > 1) * gainMul;
    if (monoIds.has(instrument)) {
      monoAttack(id, instrument, freqs, t, velocity, dur != null ? t + Math.max(0.03, dur) : Infinity);
      if (dur != null) voice.release(freqs, t + Math.max(0.03, dur));
    } else {
      voice.trigger(freqs, t, velocity, { id: id ?? 'cue' });
      if (dur != null) voice.release(freqs, t + Math.max(0.03, dur), id ?? 'cue');
    }
    held.set(id ?? 'cue', { instrument, freqs, source, startedAt: t, until: dur != null ? t + dur : Infinity });
    attacks += freqs.length;
    return freqs.length;
  }

  /** Finger slide on a mono instrument glides the live voice (drill keeps
   * the envelope up); poly instruments keep release+attack. */
  function move({ id, frequencies, instrument = 'pad', y }) {
    if (!ctx || (ctx.state !== 'running' && !offlineCtx())) return false;
    const freqs = (frequencies || []).filter((freq) => freq > 0);
    if (!freqs.length) return false;
    const t = ctx.currentTime;
    if (monoIds.has(instrument)) {
      const stack = monoHeld.get(instrument);
      const entry = stack?.get(id);
      if (!entry) return attack({ id, frequencies, instrument, y }) > 0;
      entry.freqs = freqs;
      const isLead = [...stack.keys()].at(-1) === id;
      if (isLead) voiceSet.voices[instrument].trigger(freqs, t, velocityOf(y, instrument, freqs.length > 1));
      return true;
    }
    release(id);
    return attack({ id, frequencies, instrument, y }) > 0;
  }

  /**
   * Finger-up: release the voice(s) this id holds. Scheduled loop notes
   * (finite `until`) end on their own clock — a release call must never
   * reach into their envelope.
   */
  function release(id, { when } = {}) {
    if (!ctx) return 0;
    const t = Math.max(Number(when) || 0, ctx.currentTime);
    const note = held.get(id);
    if (!note || note.until !== Infinity) return 0;
    held.delete(id);
    if (monoIds.has(note.instrument)) return monoRelease(id, note.instrument, t) ? 1 : 0;
    voiceSet?.voices[note.instrument]?.release(note.freqs, t, id);
    return 1;
  }

  /** Fast-release every still-sounding voice — `source` narrows it. */
  function silence({ source } = {}) {
    if (!ctx) return 0;
    const t = ctx.currentTime;
    let ended = 0;
    for (const [id, note] of [...held.entries()]) {
      if (source && note.source !== source) continue;
      if (note.until !== Infinity && note.until <= t) {
        held.delete(id);
        continue;
      }
      held.delete(id);
      if (monoIds.has(note.instrument)) {
        monoHeld.get(note.instrument)?.delete(id);
      } else {
        voiceSet?.voices[note.instrument]?.release(note.freqs, t, id);
      }
      ended += 1;
    }
    for (const [inst, stack] of monoHeld) {
      if (stack.size === 0) continue;
      stack.clear();
      voiceSet?.voices[inst]?.silence?.();
    }
    return ended;
  }

  /**
   * A tiny tick for lane audition — the guest has no sample buffers, so
   * tapping a sampler lane in Cue gets a short blip instead of silence.
   */
  function click(when, { accent = false } = {}) {
    if (!ctx || (ctx.state !== 'running' && !offlineCtx())) return false;
    const t = Math.max(Number(when) || 0, ctx.currentTime);
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = accent ? 2400 : 1600;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(accent ? CLICK_GAIN * 1.6 : CLICK_GAIN, t + 0.003);
    g.gain.setTargetAtTime(0.0001, t + 0.004, 0.02);
    osc.connect(g);
    g.connect(master);
    osc.start(t);
    osc.stop(t + CLICK_TAIL_S);
    attacks += 1;
    return true;
  }

  /** Cue-local 808 preset switch — voice param, never leaves the device. */
  function setPreset(instrument, value) {
    voiceSet?.voices[instrument]?.setPreset?.(value);
  }

  function setCutoff(instrument, value) {
    voiceSet?.voices[instrument]?.setCutoff?.(value);
  }

  /**
   * Lease-shape parity with the engines: every sounding note as a
   * normalized row. The guest's cue synth is local-only, so owner is 'cue'
   * and there is no gen — stale never fires.
   */
  function leases() {
    const t = ctx?.currentTime ?? 0;
    return [...held.entries()]
      .filter(([, note]) => note.until > t)
      .map(([id, note]) => ({
        leaseId: `cue:${id}`,
        voiceId: id,
        owner: 'cue',
        kind: note.source,
        gen: 0,
        stale: false,
        attackedAt: note.startedAt,
        deadlineSteps: null,
      }));
  }

  function dispose() {
    if (!ctx) return;
    silence();
    for (const [target, type, fn] of listeners) target?.removeEventListener?.(type, fn);
    listeners.length = 0;
    for (const voice of Object.values(voiceSet?.voices ?? {})) voice.dispose?.();
    voiceSet = null;
    if (!offlineCtx()) {
      try {
        ctx.close?.()?.catch?.(() => {});
      } catch {
        /* already closed */
      }
    }
    ctx = null;
    master = null;
    held.clear();
    for (const stack of monoHeld.values()) stack.clear();
  }

  return {
    get created() {
      return Boolean(ctx);
    },
    get state() {
      return ctx?.state ?? 'none';
    },
    get ready() {
      return ctx?.state === 'running';
    },
    get ctx() {
      return ctx;
    },
    /** Output trim applied by the cue master (0.9 = −0.9 dB). Tests that
     * compare the cue voice against pre-master bus renders divide this
     * back out; the shipped lift is intentional for live loudness. */
    get masterGain() {
      return master?.gain.value ?? MASTER_GAIN;
    },
    get attackCount() {
      return attacks;
    },
    get activeVoices() {
      const t = ctx?.currentTime ?? 0;
      let n = 0;
      for (const [, note] of held) if (note.until > t) n += 1;
      return n;
    },
    get voiceStats() {
      return voiceSet?.stats ?? null;
    },
    ensureRunning,
    attack,
    move,
    release,
    click,
    silence,
    leases,
    setPreset,
    setCutoff,
    dispose,
  };
}
