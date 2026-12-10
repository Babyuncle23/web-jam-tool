/**
 * Guest "Cue" micro-synth — pure Web Audio, zero Tone.js.
 *
 * The AudioContext is created lazily by ensureRunning(), which the view only
 * calls inside confirmed gestures (the "Start practice" tap, a re-entry tap,
 * or a pad touch while in Cue) — guests who never enter Cue never build an
 * AudioContext at all. On iOS `navigator.audioSession.type = 'playback'`
 * opts the session out of silent-switch muting before the context exists.
 *
 * A small static voice pool keeps the guest phone cool: twelve permanent
 * Osc → Lowpass → Gain chains sit at gain 0, attacks only write envelopes.
 * Lane-preview clicks share the pool — every voice carries
 * `source: 'live'|'loop'` and the steal order (free → oldest loop →
 * oldest live) means a preview blip never cuts the player's own held
 * chords.
 */

const VOICE_COUNT = 12;
const MASTER_GAIN = 0.38;
const VOICE_GAIN = 0.18;
const CLICK_GAIN = 0.07;
/** Attack ramps long enough to avoid clicks but short enough to feel live. */
const STEAL_CHOKE_S = 0.008;

/**
 * The five instruments the host offers, flattened to one-osc-per-voice
 * approximations. `wave` names a prebuilt PeriodicWave (organ is the 1+2+3
 * partial set); `type` is the OscillatorType fallback when createPeriodicWave
 * is unavailable. Kalimba is percussive — its release is a decay, not a gate.
 */
const PROFILES = {
  pad: { wave: 'triangle', type: 'triangle', lp: 950, attack: 0.035, release: 0.35 },
  bass: { wave: 'triangle', type: 'triangle', lp: 350, attack: 0.012, release: 0.11 },
  organ: { wave: 'organ', type: 'triangle', lp: 6000, attack: 0.006, release: 0.08 },
  kalimba: { wave: 'sine', type: 'sine', lp: 7000, attack: 0.004, release: 0.3, percussive: true },
  synth: { wave: 'sawtooth', type: 'sawtooth', lp: 1800, attack: 0.008, release: 0.14 },
};

/** Step length of a queued sampler hit when no audio stands in for it. */
const CLICK_TAIL_S = 0.12;

/**
 * @param {{ AudioContextClass?: object, nav?: object, doc?: object }} [opts]
 *   Injection seams for the Node unit test — production callers pass nothing.
 */
export function createCueSynth({ AudioContextClass, nav, doc } = {}) {
  const NAV = () => nav ?? (typeof navigator === 'undefined' ? null : navigator);
  const DOC = () => doc ?? (typeof document === 'undefined' ? null : document);

  let ctx = null;
  let master = null;
  let waves = null;
  /** Diagnostic counter for tests — every consumed voice increments it. */
  let attacks = 0;
  const voices = [];
  const listeners = [];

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
    ctx = new AC({ latencyHint: 'interactive' });
    master = ctx.createGain();
    master.gain.value = MASTER_GAIN;
    master.connect(ctx.destination);
    if (ctx.createPeriodicWave) {
      // Every oscillator gets a PeriodicWave — once a voice played 'organ'
      // its `type` field stops mattering, so all waveforms go the uniform way.
      const wave = (real, imag) => ctx.createPeriodicWave(Float32Array.from(real), Float32Array.from(imag));
      const sawReal = [0];
      const sawImag = [0];
      for (let n = 1; n <= 12; n += 1) {
        sawReal.push(0);
        sawImag.push((n % 2 ? 1 : -1) / n);
      }
      const triReal = [];
      const triImag = [];
      for (let k = 0; k < 6; k += 1) {
        const n = 2 * k + 1;
        while (triReal.length <= n) {
          triReal.push(0);
          triImag.push(0);
        }
        triImag[n] = (k % 2 ? -1 : 1) / (n * n);
      }
      waves = {
        sine: wave([0, 0], [0, 1]),
        triangle: wave(triReal, triImag),
        sawtooth: wave(sawReal, sawImag),
        organ: wave([0, 0, 0, 0], [0, 1, 0.6, 0.35]),
      };
    }
    for (let i = 0; i < VOICE_COUNT; i += 1) {
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = 0.5;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(master);
      osc.start();
      voices.push({
        osc,
        filter,
        gain,
        active: false,
        id: '',
        instrument: 'pad',
        source: 'loop',
        startedAt: 0,
        releaseAt: Infinity,
        freeAt: 0,
      });
    }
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

  const free = (voice, now) => !voice.active || voice.freeAt <= now;

  /**
   * Steal order per spec: a free voice first, else the OLDEST loop voice,
   * and only when no loop voice exists the oldest live one — the player's
   * fingers outrank preview clicks in every fight for the pool.
   */
  function takeVoice(now) {
    for (const voice of voices) {
      if (free(voice, now)) return voice;
    }
    let best = null;
    for (const voice of voices) {
      if (voice.source === 'loop' && (!best || voice.startedAt < best.startedAt)) best = voice;
    }
    if (!best) {
      for (const voice of voices) {
        if (voice.source === 'live' && (!best || voice.startedAt < best.startedAt)) best = voice;
      }
    }
    return best ?? null;
  }

  /**
   * Write an attack onto a voice — the same code serves live touches (when =
   * now, no dur) and scheduled notes (future when + dur), so the pool
   * bookkeeping and envelopes are identical. No cancelAndHoldAtTime: Firefox
   * lacks it; cancel → setValueAtTime → ramps says the same thing.
   */
  function startVoice(voice, { id, freq, profile, instrument, at, dur, source, gainMul }) {
    const osc = voice.osc;
    osc.frequency.cancelScheduledValues(at);
    osc.frequency.setValueAtTime(freq, at);
    if (waves && profile.wave && waves[profile.wave]) osc.setPeriodicWave(waves[profile.wave]);
    else if (profile.type) osc.type = profile.type;
    voice.filter.frequency.cancelScheduledValues(at);
    voice.filter.frequency.setValueAtTime(profile.lp, at);
    const g = voice.gain.gain;
    const peak = Math.max(0.0001, VOICE_GAIN * gainMul);
    g.cancelScheduledValues(at);
    g.setValueAtTime(0.0001, at);
    g.linearRampToValueAtTime(peak, at + profile.attack);
    if (profile.percussive) {
      g.setTargetAtTime(0.0001, at + profile.attack, profile.release / 3);
      voice.releaseAt = at;
      voice.freeAt = at + profile.attack + profile.release * 2;
    } else if (dur != null) {
      const end = Math.max(at + 0.03, at + dur);
      g.setValueAtTime(peak, end);
      g.linearRampToValueAtTime(0.0001, end + profile.release);
      voice.releaseAt = end;
      voice.freeAt = end + profile.release + 0.02;
    } else {
      voice.releaseAt = Infinity;
      voice.freeAt = Infinity;
    }
    voice.id = id ?? '';
    voice.instrument = instrument;
    voice.source = source;
    voice.startedAt = at;
    voice.active = true;
  }

  /**
   * A touch/lane attack. `when` + `dur` make it a scheduled note;
   * `gainMul` attenuates it under live fingers.
   * Returns the number of voices the attack consumed (0 while suspended).
   */
  function attack({ id, frequencies, instrument = 'pad', source = 'live', when, dur, gainMul = 1 }) {
    if (!ctx || ctx.state !== 'running') return 0;
    const profile = PROFILES[instrument] ?? PROFILES.pad;
    const t = Math.max(Number(when) || 0, ctx.currentTime);
    let used = 0;
    for (const freq of frequencies || []) {
      if (!(freq > 0)) continue;
      const voice = takeVoice(t, source);
      if (!voice) break;
      startVoice(voice, { id, freq, profile, instrument, at: t, dur, source, gainMul });
      used += 1;
    }
    attacks += used;
    return used;
  }

  /**
   * Finger-up: release every still-held voice with this id. Scheduled loop
   * notes (finite releaseAt) end on their own clock — a release call must
   * never reach into their envelope.
   */
  function release(id, { when } = {}) {
    if (!ctx) return 0;
    const t = Math.max(Number(when) || 0, ctx.currentTime);
    let ended = 0;
    for (const voice of voices) {
      if (!voice.active || voice.id !== id || voice.releaseAt !== Infinity) continue;
      const profile = PROFILES[voice.instrument] ?? PROFILES.pad;
      const g = voice.gain.gain;
      g.cancelScheduledValues(t);
      g.setValueAtTime(Math.max(0.0001, g.value), t);
      g.setTargetAtTime(0.0001, t, Math.max(0.01, profile.release / 3));
      voice.releaseAt = t;
      voice.freeAt = t + profile.release + 0.05;
      ended += 1;
    }
    return ended;
  }

  /** Fast-release every still-sounding voice — `source` narrows it. */
  function silence({ source } = {}) {
    if (!ctx) return 0;
    const t = ctx.currentTime;
    let ended = 0;
    for (const voice of voices) {
      if (free(voice, t)) continue;
      if (source && voice.source !== source) continue;
      const g = voice.gain.gain;
      g.cancelScheduledValues(t);
      g.setValueAtTime(Math.max(0.0001, g.value), t);
      g.setTargetAtTime(0.0001, t, STEAL_CHOKE_S * 2);
      voice.releaseAt = t;
      voice.freeAt = t + 0.1;
      ended += 1;
    }
    return ended;
  }

  /**
   * A tiny tick for lane audition — the guest has no sample buffers, so
   * tapping a sampler lane in Cue gets a short blip instead of silence.
   */
  function click(when, { accent = false } = {}) {
    if (!ctx || ctx.state !== 'running') return false;
    const t = Math.max(Number(when) || 0, ctx.currentTime);
    const voice = takeVoice(t);
    if (!voice) return false;
    const g = voice.gain.gain;
    voice.osc.frequency.cancelScheduledValues(t);
    voice.osc.frequency.setValueAtTime(accent ? 2400 : 1600, t);
    if (waves?.sine) voice.osc.setPeriodicWave(waves.sine);
    else voice.osc.type = 'sine';
    voice.filter.frequency.cancelScheduledValues(t);
    voice.filter.frequency.setValueAtTime(9000, t);
    g.cancelScheduledValues(t);
    g.setValueAtTime(0.0001, t);
    g.linearRampToValueAtTime(accent ? CLICK_GAIN * 1.6 : CLICK_GAIN, t + 0.003);
    g.setTargetAtTime(0.0001, t + 0.004, 0.02);
    voice.id = '';
    voice.instrument = 'click';
    voice.source = 'loop';
    voice.startedAt = t;
    voice.releaseAt = t;
    voice.freeAt = t + CLICK_TAIL_S;
    voice.active = true;
    attacks += 1;
    return true;
  }

  /**
   * Lease-shape parity with the engines: every sounding voice as a
   * normalized row. The guest's cue synth is local-only, so owner is 'cue'
   * and there is no gen — stale never fires.
   */
  function leases() {
    const t = ctx?.currentTime ?? 0;
    return voices
      .filter((voice) => !free(voice, t))
      .map((voice, index) => ({
        leaseId: `cue:${voice.id || index}`,
        voiceId: voice.id,
        owner: 'cue',
        kind: voice.source,
        gen: 0,
        stale: false,
        attackedAt: voice.startedAt,
        deadlineSteps: null,
      }));
  }

  function dispose() {
    if (!ctx) return;
    silence();
    for (const [target, type, fn] of listeners) target?.removeEventListener?.(type, fn);
    listeners.length = 0;
    try {
      ctx.close?.();
    } catch {
      /* already closed */
    }
    ctx = null;
    master = null;
    waves = null;
    voices.length = 0;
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
    get attackCount() {
      return attacks;
    },
    get activeVoices() {
      return voices.filter((voice) => !free(voice, ctx?.currentTime ?? 0)).length;
    },
    ensureRunning,
    attack,
    release,
    click,
    silence,
    leases,
    dispose,
  };
}
