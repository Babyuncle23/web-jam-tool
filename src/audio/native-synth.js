/**
 * Hard-Lite melodic synth — pure Web Audio, zero Tone.js voices.
 *
 * Drop-in replacement for the Tone pools TouchSynth builds: createNativeVoices
 * returns pools with the same { trigger / release / choke / silence /
 * setPolyphony / setRelease / warmUp / dispose / kind } interface, so
 * TouchSynth keeps every lease, gesture and bass-stack rule unchanged
 * (synth.js). Leases()/#active, the watchdog contract and setLite semantics
 * are all TouchSynth-level — they never see which backend sounds the notes.
 *
 * Design rules:
 *  - A slot holds NO standing nodes. Each attack builds its own
 *    OscillatorNode (+ modOsc/modGain for FM, + lowpass for synth) →
 *    GainNode(envelope) chain into the instrument bus input
 *    (`dest.input ?? dest` — a Tone wrapper rejects a raw connect).
 *    osc.onended disconnects the whole chain: an idle slot is literally
 *    0 render nodes / 0% CPU (the Tone pools instead restart their
 *    oscillators on release and keep them spinning forever — keepAlive).
 *  - Releases end deterministically at exact 0 before osc.stop() —
 *    exponential to 0.0001, then a 6 ms linear ramp to 0. Stopping on the
 *    setTargetAtTime tail (~5% at +release) clicks on low pad/bass notes.
 *  - chokes / steals / silence fade over 8 ms then stop at +14 ms.
 *  - A cancelled pending attack (release lands before the scheduled start)
 *    zeroes the envelope and stops the source before its start time — no
 *    silently spinning oscillators.
 *  - The mono bass never reuses an osc that already has a scheduled
 *    osc.stop() (a posted stop cannot be cancelled) — a re-attack on a
 *    stopping tail chokes the old chain fast and builds a fresh one.
 *  - PeriodicWaves live in WeakMap<BaseAudioContext, Map> — a rebuilt
 *    context (Auto-Lite stage 2) or a Tone.Offline render never borrows a
 *    wave created on a foreign context.
 */

/** 12-partial phase-coherent bass stack — the `classic` preset's wave.
 * 4th–6th partials raised for phone readability (>220 Hz). */
const BASS_PARTIALS = [1.0, 0.62, 0.42, 0.34, 0.28, 0.24, 0.18, 0.14, 0.1, 0.07, 0.05, 0.03];

/**
 * The bass instrument's seven procedural timbres — one raw-WebAudio voice
 * (createBassVoice) serves the Full bus, Hard-Lite and the guest Cue
 * synth, so the table ships once and parity is literal.
 * `env` = attack/decay/sustain/release,
 * `lp` = [base Hz, sweep multiplier, Q], `detune`/`tau` = the fresh-attack
 * pitch drop in cents, `port` = glide time, `gain` = per-preset loudness
 * trim (calibrated: sub sits ~1.5 dB under spinz, phonk ~2.5 dB under),
 * `legato` = drill's true glide (no envelope retrigger, no pitch drop).
 */
export const BASS_PRESET_IDS = ['classic', 'club', 'sub', 'spinz', 'drill', 'phonk', 'pluck'];
export const BASS_PRESET_LABELS = {
  classic: 'Classic', club: 'Club', sub: 'Sub', spinz: 'Spinz',
  drill: 'Drill', phonk: 'Phonk', pluck: 'Pluck',
};
export const BASS_PRESETS = {
  classic: {
    partials: BASS_PARTIALS,
    detune: 0, tau: 0.028, env: [0.014, 0.22, 0.72, 0.18],
    lp: [360, 2.5, 1.1], port: 0.028, gain: 0.79, legato: false,
  },
  club: {
    partials: [1, 0.75, 0.55, 0.42, 0.33, 0.25, 0.18, 0.13, 0.09, 0.06, 0.04, 0.025],
    detune: 0, tau: 0.031, env: [0.003, 0.28, 0.42, 0.12],
    lp: [410, 3.2, 1.45], port: 0.015, gain: 0.85, legato: false,
  },
  sub: {
    partials: [1, 0.36, 0.24, 0.06, 0.02, 0, 0, 0, 0, 0, 0, 0],
    detune: 1900, tau: 0.018, env: [0.004, 0.85, 0.65, 0.26],
    lp: [238, 1.2, 1.0], port: 0.02, gain: 0.78, legato: false,
  },
  spinz: {
    partials: [1, 0.55, 0.4, 0.26, 0.18, 0.11, 0.06, 0.035, 0.02, 0.012, 0.006, 0.003],
    detune: 2400, tau: 0.014, env: [0.003, 0.55, 0.48, 0.18],
    lp: [385, 2.2, 1.3], port: 0.022, gain: 1.0, legato: false,
  },
  drill: {
    partials: [1, 0.56, 0.45, 0.30, 0.22, 0.16, 0.11, 0.08, 0.055, 0.038, 0.024, 0.014],
    detune: 1400, tau: 0.012, env: [0.005, 0.42, 0.78, 0.20],
    lp: [420, 2.4, 1.5], port: 0.095, gain: 0.9, legato: true,
  },
  phonk: {
    partials: [1, 0.14, 0.62, 0.10, 0.40, 0.07, 0.26, 0.05, 0.17, 0.035, 0.11, 0.025],
    detune: 2100, tau: 0.015, env: [0.003, 0.38, 0.82, 0.15],
    lp: [520, 2.6, 1.6], port: 0.032, gain: 0.82, legato: false,
  },
  pluck: {
    partials: [1, 0.62, 0.44, 0.3, 0.2, 0.13, 0.07, 0.04, 0.02, 0.01, 0.005, 0],
    detune: 2600, tau: 0.01, env: [0.002, 0.17, 0.12, 0.08],
    lp: [340, 3.1, 1.8], port: 0.012, gain: 1.08, legato: false,
    /** The Tone rig's pluck rings far below its env sustain (its
     * filter-env + decay land ~9 dB under the native eTgt landing).
     * susN re-targets ONLY the native sustain so the tiers match —
     * 1.08 × 0.052 keeps the same sustained level 1.25 × 0.045 gave
     * while pulling the attack peak under the −5.4 dBFS cap. */
    susN: 0.052,
  },
};
/** Cut slider → voice LP base multiplier (0.5 = ×1, range ×0.25…×4). */
export const bassCutScale = (v) => 0.25 * Math.pow(16, Math.min(1, Math.max(0, Number(v) || 0)));
/** Preset index ↔ wire value (codec clamps fx levels to 0..1 → idx/6). */
export const bassPresetValue = (idx) => Math.min(6, Math.max(0, Math.round(Number(idx) || 0))) / 6;
export const bassPresetIndex = (value) => Math.min(6, Math.max(0, Math.round(Number(value) * 6 || 0)));
/** Kalimba timbre switch — 0 = kalimba, 1 = cowbell. */
export const KALIMBA_PRESET_IDS = ['kalimba', 'cowbell'];
export const KALIMBA_PRESET_LABELS = { kalimba: 'Kalimba', cowbell: 'Cowbell' };
export const kalimbaPresetIndex = (value) => (Number(value) >= 0.5 ? 1 : 0);
/** Window in which a re-attack on a legato preset still glides instead of retrigging. */
const LEGATO_WINDOW_S = 0.02;
/**
 * Native voice-level trim — the raw osc+biquad chain lands ~4.6 dB hotter
 * than the Tone.MonoSynth at equal preset.gain, so the env peak gets one
 * constant scale. Calibrated by scripts: spinz @G1/C2 ≈ ref-bass RMS
 * through the real bus (peak ≤ −6.5 dBFS).
 */
const BASS_VOICE_GAIN = 0.6;

/** Choke/short-fade length — ~1.5 cycles of the chopped note, clamped
 * 12–35 ms: a whole C2 period (~15 ms) fits inside the fade, killing the
 * mid-cycle bump the fixed 8 ms cut produced; mids/top keep a fast fade. */
const FADE_MIN_S = 0.012;
const FADE_MAX_S = 0.035;
const fadeFor = (freq) => Math.min(FADE_MAX_S, Math.max(FADE_MIN_S, freq > 0 ? 1.5 / freq : FADE_MIN_S));
const CHOKE_GRACE_S = 0.006; // osc.stop margin after a choke fade ends
const TAIL_RAMP_S = 0.006; // linear to exact 0 after the exponential decay
const STOP_GRACE_S = 0.015; // osc.stop past the end of the tail
const RETRIG_NUDGE_S = 0.0001; // same-tick retrigger: start times must strictly grow
const RELEASE_NUDGE_S = 0.0005; // a release lands no earlier than the attack it ends
const EXP_FLOOR = 0.0001; // exponentialRampToValueAtTime can never take 0

/**
 * Linear output gains — the `volume` dB of the Tone patches converted to
 * linear (10^(dB/20)); native-mix-check.mjs trims them to ≤±1 dB RMS.
 * `envelope` = attack/decay/sustain/release (Tone ADSR semantics), `release`
 * is the setRelease-mutable tail. `strum` = per-note stagger on chords.
 */
const PROFILES = {
  pad: {
    wave: 'pad', type: 'sine',
    attack: 0.42, decay: 0.5, sustain: 0.72, release: 1.4,
    gain: 0.38, strum: 0.0025,
  },
  organ: {
    wave: 'organ', type: 'sine',
    attack: 0.012, decay: 0.08, sustain: 0.9, release: 0.16,
    gain: 0.269, strum: 0.0025,
  },
  kalimba: {
    type: 'sine',
    attack: 0.004, decay: 0.32, sustain: 0, release: 0.18,
    gain: 0.517, strum: 0.003,
    // 2-op FM: mod freq = carrier × ratio; deviation peak = carrier ×
    // ratio × index — Tone's modulationIndex semantic (deviation =
    // index × modulator frequency), so 1.4/8 matches the FMSynth pluck.
    fm: { ratio: 8, index: 1.4, attack: 0.002, decay: 0.14 },
  },
  synth: {
    type: 'triangle', lp: 1800,
    attack: 0.005, decay: 0.4, sustain: 0.55, release: 0.5,
    gain: 0.372, strum: 0.0025,
  },
};

/** PeriodicWave imag-tables (real = zeros): pad keeps only soft low partials. */
const WAVE_IMAG = {
  pad: [0, 1, 0.16, 0.05],
  organ: [0, 1, 0.6, 0.35, 0.2],
  ...Object.fromEntries(BASS_PRESET_IDS.map((id) => [`bass:${id}`, [0, ...BASS_PRESETS[id].partials]])),
};

/** PeriodicWave per AudioContext — a rebuilt context never borrows waves. */
const WAVE_CACHE = new WeakMap();

function waveFor(raw, key) {
  const imag = WAVE_IMAG[key];
  if (!imag || typeof raw.createPeriodicWave !== 'function') return null;
  let map = WAVE_CACHE.get(raw);
  if (!map) {
    map = new Map();
    WAVE_CACHE.set(raw, map);
  }
  let wave = map.get(key);
  if (!wave) {
    wave = raw.createPeriodicWave(new Float32Array(imag.length), Float32Array.from(imag));
    map.set(key, wave);
  }
  return wave;
}

/**
 * Shared envelope/node machinery for every native voice. Every env.gain
 * write is mirrored in a tiny segment list (`nodes.envSegs`) so hold()
 * can evaluate the value AT an event time analytically on every engine —
 * `cancelAndHoldAtTime` is not trusted: on Chrome its held value anchors
 * at the render position — provably stale mid-ramp in OfflineAudioContext
 * (envelope collapses to the evaluation at currentTime) and a real corner
 * on live contexts when the release lands while the envelope is still on
 * its setTarget approach. The stale `param.value` read (the only option
 * on WebViews <Chrome 133) has the same failure. Segment kinds:
 *   'jump'   — setValueAtTime: value becomes v at t0
 *   'lin'    — linearRampToValueAtTime: v0→v1 over [t0, t1]
 *   'exp'    — exponentialRampToValueAtTime: same domain
 *   'target' — setTargetAtTime: v0 → target, time-constant tau, from t0
 */
function voicesEnv(raw, offline) {
  /** Render-clock "now": raw.currentTime is right on every engine — 0
   * while an OfflineAudioContext is being set up, the render position for
   * callbacks fired mid-render (transport-scheduled silence/release), and
   * the live clock on realtime contexts. */
  const nowS = () => raw.currentTime;
  const floorT = (time) => {
    const floor = nowS() + 0.001;
    return Number.isFinite(time) ? Math.max(time, floor) : raw.currentTime + 0.001;
  };
  const destOf = (dest) => dest?.input ?? dest;

  /**
   * Envelope segment recorder — every env.gain write is mirrored in a tiny
   * segment list (`nodes.envSegs`) so hold() can evaluate the value AT the
   * event time analytically on every engine. `cancelAndHoldAtTime` is not
   * trusted: on Chrome its held value anchors at the render position —
   * provably stale mid-ramp in OfflineAudioContext (envelope collapses to
   * the evaluation at currentTime) and a real corner on live contexts when
   * the release lands while the envelope is still on its setTarget
   * approach. The stale `param.value` read (the only option on WebViews
   * <Chrome 133) has the same failure. Segment kinds:
   *   'jump'   — setValueAtTime: value becomes v at t0
   *   'lin'    — linearRampToValueAtTime: v0→v1 over [t0, t1]
   *   'exp'    — exponentialRampToValueAtTime: same domain
   *   'target' — setTargetAtTime: v0 → target, time-constant tau, from t0
   */
  const evalChain = (chain, t) => {
    let v = 0;
    if (chain) {
      for (const s of chain) {
        if (t < s.t0) break;
        if (s.kind === 'jump') {
          v = s.v;
        } else if (s.kind === 'target') {
          v = s.target + (s.v0 - s.target) * Math.exp(-(t - s.t0) / s.tau);
        } else {
          const span = Math.max(1e-9, s.t1 - s.t0);
          const k = Math.min(1, Math.max(0, (t - s.t0) / span));
          v = s.kind === 'lin'
            ? s.v0 + (s.v1 - s.v0) * k
            : s.v0 * Math.pow(Math.max(s.v1, EXP_FLOOR) / Math.max(s.v0, EXP_FLOOR), k);
        }
      }
    }
    return v;
  };

  /** Push a recorded segment; ramp/target segments resolve their start
   * value eagerly so evalChain stays a single forward pass. */
  const seg = (nodes, entry) => {
    const chain = nodes.envSegs ?? (nodes.envSegs = []);
    if (entry.kind !== 'jump') entry.v0 = evalChain(chain, entry.t0);
    chain.push(entry);
  };

  /** The time the next ramp's interpolation domain starts — the previous
   * event's own time (spec: ramps begin at the previous event's end). */
  const lastT = (nodes) => {
    const chain = nodes.envSegs;
    if (!chain?.length) return -Infinity;
    const s = chain[chain.length - 1];
    return s.kind === 'lin' || s.kind === 'exp' ? s.t1 : s.t0;
  };

  const eSet = (nodes, v, t) => {
    seg(nodes, { kind: 'jump', t0: t, v });
    nodes.env.gain.setValueAtTime(v, t);
  };
  const eLin = (nodes, v, t) => {
    seg(nodes, { kind: 'lin', t0: lastT(nodes), t1: t, v1: v });
    nodes.env.gain.linearRampToValueAtTime(v, t);
  };
  const eExp = (nodes, v, t) => {
    seg(nodes, { kind: 'exp', t0: lastT(nodes), t1: t, v1: v });
    nodes.env.gain.exponentialRampToValueAtTime(v, t);
  };
  const eTgt = (nodes, target, t, tau) => {
    seg(nodes, { kind: 'target', t0: t, target, tau });
    nodes.env.gain.setTargetAtTime(target, t, tau);
  };

  /** Drop segments the cancel at `at` removes (jumps at/after `at`,
   * ramps ending after `at`, in-flight targets) and pin `held`. */
  const truncateChain = (nodes, at, held) => {
    const kept = (nodes.envSegs ?? []).filter((s) =>
      s.kind === 'jump' ? s.t0 < at : (s.kind === 'lin' || s.kind === 'exp') && s.t1 <= at);
    kept.push({ kind: 'jump', t0: at, v: held });
    nodes.envSegs = kept;
  };

  /**
   * Anchor an in-flight env at `at`. `cancelScheduledValues(at)` removes a
   * spanning ramp WHOLESALE (its pre-`at` portion reverts to the previous
   * event — measured: pad env stuck at the pre-ramp floor, kalimba at the
   * post-ramp peak) and `cancelAndHoldAtTime` pins a stale value on
   * OfflineAudioContext — so neither is usable. Instead, cancel the
   * future and post a linear ramp ENDING at `at` pinned to the analytic
   * evalChain(at): the inserted ramp truncates the in-flight curve to the
   * held value, keeping the pre-`at` shape identical for linear ramps and
   * endpoint-correct for exponential ones. No step on any engine.
   */
  const holdEnv = (nodes, at) => {
    const param = nodes.env.gain;
    param.cancelScheduledValues(at);
    const held = Math.min(1, Math.max(0, evalChain(nodes.envSegs, at)));
    param.linearRampToValueAtTime(held, at);
    truncateChain(nodes, at, held);
  };
  const holdParam = (param, at) => {
    if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(at);
    else {
      param.cancelScheduledValues(at);
      param.setValueAtTime(param.value, at);
    }
  };

  const stopSources = (nodes, stopAt) => {
    for (const osc of nodes.sources) {
      try {
        osc.stop(stopAt);
      } catch {
        /* already stopped */
      }
    }
  };

  /** osc.onended → disconnect the voice's whole chain. Idempotent across
   * sources; `clearIf` nulls the owner's `nodes` ref only when still current. */
  const wireCleanup = (nodes, clearIf) => {
    const cleanup = () => {
      for (const node of nodes.all) {
        try {
          node.disconnect();
        } catch {
          /* already detached */
        }
      }
      clearIf();
    };
    for (const osc of nodes.sources) osc.onended = cleanup;
  };

  /**
   * Build one attack's node chain for `frequency` scheduled at `at`:
   *   osc → [lp] → env → dest, plus FM: mod → modGain → osc.frequency.
   * Returns { sources, env, all } — `all` is the full disconnect list.
   */
  const buildNodes = (profile, frequency, at) => {
    const osc = raw.createOscillator();
    const env = raw.createGain();
    env.gain.value = 0;
    const nodes = { sources: [osc], env, all: [osc, env] };
    const wave = profile.wave ? waveFor(raw, profile.wave) : null;
    if (wave) osc.setPeriodicWave(wave);
    else osc.type = profile.type ?? 'sine';
    osc.frequency.value = frequency;
    nodes.freq = frequency;
    if (profile.lp) {
      const filter = raw.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = profile.lp;
      filter.Q.value = 0.5;
      osc.connect(filter);
      filter.connect(env);
      nodes.all.push(filter);
    } else {
      osc.connect(env);
    }
    if (profile.fm) {
      const mod = raw.createOscillator();
      mod.type = 'sine';
      mod.frequency.value = frequency * profile.fm.ratio;
      const modGain = raw.createGain();
      modGain.gain.value = 0;
      mod.connect(modGain);
      modGain.connect(osc.frequency);
      // Modulation envelope: the metallic ping lives in the first ~140 ms.
      // Deviation peaks at ratio×index×carrier — same units as Tone's
      // FMSynth modulationIndex (deviation = index × modulator freq), so
      // the lite pluck matches the full rig instead of running ~8× softer.
      const mg = modGain.gain;
      mg.setValueAtTime(EXP_FLOOR, at);
      mg.linearRampToValueAtTime(Math.max(EXP_FLOOR, frequency * profile.fm.ratio * profile.fm.index), at + profile.fm.attack);
      mg.exponentialRampToValueAtTime(EXP_FLOOR, at + profile.fm.attack + profile.fm.decay);
      mg.linearRampToValueAtTime(0, at + profile.fm.attack + profile.fm.decay + TAIL_RAMP_S);
      nodes.sources.push(mod);
      nodes.all.push(mod, modGain);
    }
    return nodes;
  };

  /**
   * A release/choke landing BEFORE the scheduled attack start — the note
   * never sounded (live contexts only; offline renders always schedule
   * releases after their attacks). Zero the envelope and stop the source
   * before its start time so no oscillator keeps spinning silently.
   */
  const pendingCancel = (nodes, at) => {
    const t = raw.currentTime;
    const g = nodes.env.gain;
    try {
      g.cancelScheduledValues(t);
      g.setValueAtTime(0, t);
      truncateChain(nodes, t, 0);
    } catch {
      /* envelope already settled */
    }
    for (const osc of nodes.sources) {
      try {
        osc.stop(t);
      } catch {
        try {
          osc.stop(at + 0.001);
        } catch {
          /* already stopped */
        }
      }
    }
  };

  /** True while the scheduled attack is still inside the lookAhead window. */
  const isPending = (at) => !offline && at > raw.currentTime;

  /**
   * The deterministic release tail: exponential to EXP_FLOOR, linear to 0,
   * returns the osc.stop time. `sustained` (sustain>0 or an audibly live
   * envelope) picks the full tail; an already-decayed/short release takes
   * the frequency-aware linear cut — specced click-free endings either
   * way. A percussive voice may already carry its own posted osc.stop
   * (nodes.stopAt — stops can only move earlier, never later): the tail
   * is then clamped to reach exact 0 before that stop or the cutoff
   * clicks mid-envelope.
   */
  const releaseTail = (nodes, at, releaseS, sustained) => {
    holdEnv(nodes, at);
    const endBy = (nodes.stopAt ?? Infinity) - at - 0.002;
    const tail = Math.min(releaseS, endBy - TAIL_RAMP_S);
    if (tail > 0.05 && sustained) {
      eExp(nodes, EXP_FLOOR, at + tail);
      eLin(nodes, 0, at + tail + TAIL_RAMP_S);
      return Math.min(at + tail + STOP_GRACE_S, nodes.stopAt ?? Infinity);
    }
    const fade = Math.max(0.0015, Math.min(fadeFor(nodes.freq), endBy));
    eLin(nodes, 0, at + fade);
    return Math.min(at + fade + STOP_GRACE_S, nodes.stopAt ?? Infinity);
  };

  const chokeEnv = (nodes, at) => {
    holdEnv(nodes, at);
    const fade = fadeFor(nodes.freq);
    eLin(nodes, 0, at + fade);
    return at + fade + CHOKE_GRACE_S;
  };

  /**
   * One shared envelope writer: attack ramp → decay to sustain (sustained)
   * or deterministic self-decay to exact 0 (percussive, sustain === 0).
   * Percussive voices post their own osc.stop — release later just frees
   * the bookkeeping slot.
   */
  const writeAttack = (profile, nodes, at, velocity) => {
    const peak = Math.max(EXP_FLOOR, profile.gain * velocity);
    eSet(nodes, EXP_FLOOR, at);
    eLin(nodes, peak, at + profile.attack);
    if (profile.sustain > 0) {
      eTgt(nodes, Math.max(EXP_FLOOR, peak * profile.sustain), at + profile.attack, profile.decay / 3);
      return Infinity;
    }
    const end = at + profile.attack + profile.decay;
    eExp(nodes, EXP_FLOOR, end);
    eLin(nodes, 0, end + TAIL_RAMP_S);
    const stopAt = end + STOP_GRACE_S;
    nodes.stopAt = stopAt;
    stopSources(nodes, stopAt);
    return stopAt;
  };

  return {
    nowS, floorT, destOf, evalChain, seg, lastT, eSet, eLin, eExp, eTgt,
    truncateChain, holdEnv, holdParam, stopSources, wireCleanup,
    buildNodes, pendingCancel, isPending, releaseTail, chokeEnv, writeAttack,
  };
}

/** 7 ms joint handoff fade on an outgoing bass chain's own env — short
 * enough to clear the incoming attack's transient, long enough to stay
 * click-free under a fresh 2–4 ms rise. */
const HANDOFF_FADE_S = 0.007;

/**
 * Bass voice — shared by EVERY rig (Full Tone bus, Hard-Lite, guest Cue):
 * raw WebAudio chains, so parity across backends is literal rather than
 * calibrated. One oscillator per attack (PeriodicWave from the active
 * preset), a single Biquad LP swept base×mult→base, and the signature
 * pitch drop via osc.detune.
 *
 * Joint behaviour (note-on while the previous note still sounds, or over
 * a release tail):
 *  - non-legato presets: 2-slot ping-pong — the outgoing chain's env gets
 *    a fast ~7 ms handoff fade to 0 plus a deferred osc.stop, while the
 *    incoming chain starts at env=0 with portamento=0 and a full fresh
 *    pitch drop. Every joint note keeps a real attack instead of
 *    re-opening a half-sustained envelope.
 *  - legato presets (Drill): single-slot glide — the live osc retunes
 *    with portamento and no retrigger/drop; a <20 ms release gap still
 *    re-glides, a real pause attacks fresh.
 * Normal releases keep the preset's own release (0.08–0.26 s).
 */
export function createBassVoice(tone, destInput, stats = { started: 0, released: 0, stolen: 0 }) {
  const context = tone.getContext();
  const raw = context.rawContext;
  // Tone.Offline swaps in an OfflineAudioContext whose facade may not
  // flag isOffline — instanceof catches it so scheduled releases do not
  // get mistaken for pending attacks and cancelled.
  const offline = Boolean(context.isOffline)
    || (typeof OfflineAudioContext !== 'undefined' && raw instanceof OfflineAudioContext);
  const {
    nowS, floorT, destOf, evalChain, eLin, eExp, eTgt,
    holdEnv, holdParam, stopSources, wireCleanup,
    pendingCancel, isPending, releaseTail, chokeEnv,
  } = voicesEnv(raw, offline);
  const dest = destOf(destInput);
  let presetId = 'classic';
  let preset = BASS_PRESETS[presetId];
  let cutScale = 1;
  let on = false;
  let stopping = false;
  let lastAttack = 0;
  let lastReleaseAt = -Infinity;
  let lastGlide = false;
  let current = null;
  let disposed = false;

  const buildBass = (frequency, at) => {
    const env = raw.createGain();
    env.gain.value = 0;
    const osc = raw.createOscillator();
    const wave = waveFor(raw, `bass:${presetId}`);
    if (wave) osc.setPeriodicWave(wave);
    else osc.type = 'sine';
    osc.frequency.value = frequency;
    const nodes = {
      sources: [osc],
      env,
      at,
      all: [osc, env],
      envSegs: [{ kind: 'jump', t0: at, v: 0 }],
      freq: frequency,
    };
    // Fresh-attack pitch drop — never re-armed on a legato glide.
    osc.detune.setValueAtTime(preset.detune, at);
    osc.detune.setTargetAtTime(0, at, preset.tau);
    const lp = raw.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = preset.lp[2];
    const base = preset.lp[0] * cutScale;
    lp.frequency.setValueAtTime(base * preset.lp[1], at);
    lp.frequency.setTargetAtTime(base, at, Math.max(4 * preset.tau, 0.04));
    osc.connect(lp);
    lp.connect(env);
    nodes.lp = lp;
    nodes.all.push(lp);
    return nodes;
  };

  const attackEnv = (nodes, at, velocity) => {
    const peak = Math.max(EXP_FLOOR, preset.gain * velocity * BASS_VOICE_GAIN);
    eLin(nodes, peak, at + preset.env[0]);
    /** setTargetAtTime's tau stretched ~5× in the offline facade (pluck
     * decayed in ~800 ms instead of ~170) — the exponential ramp lands
     * exactly on sustain at env[1] like Tone's ADSR decay does. */
    eExp(nodes, Math.max(EXP_FLOOR, peak * (preset.susN ?? preset.env[2])), at + preset.env[0] + preset.env[1]);
  };

  /** ~7 ms fade on the outgoing chain's own env + deferred stop — the
   * ping-pong handoff. The incoming chain is a separate node graph, so
   * it starts untouched at env=0. */
  const handoffChoke = (nodes, at) => {
    holdEnv(nodes, at);
    eLin(nodes, 0, at + HANDOFF_FADE_S);
    stopSources(nodes, at + HANDOFF_FADE_S + CHOKE_GRACE_S);
  };

  const chokeCurrent = (at) => {
    const old = current;
    current = null;
    if (!old) return;
    stopSources(old, chokeEnv(old, at));
  };

  const startChain = (frequency, at, velocity) => {
    const nodes = buildBass(frequency, at);
    nodes.env.connect(dest);
    attackEnv(nodes, at, velocity);
    for (const osc of nodes.sources) osc.start(at);
    const keep = nodes;
    wireCleanup(nodes, () => {
      if (current === keep) current = null;
    });
    current = nodes;
    stats.started += 1;
  };

  const resweep = (nodes, at) => {
    const base = preset.lp[0] * cutScale;
    const param = nodes.lp.frequency;
    if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(at);
    else {
      param.cancelScheduledValues(at);
      param.setValueAtTime(param.value, at);
    }
    param.setValueAtTime(base * preset.lp[1], at);
    param.setTargetAtTime(base, at, Math.max(4 * preset.tau, 0.04));
  };

  /** Drill glide: retune the live osc, keep envelope + spent drop. */
  const glideLive = (frequency, at) => {
    const osc = current.sources[0];
    holdParam(osc.frequency, at);
    osc.frequency.setTargetAtTime(frequency, at, Math.max(0.001, preset.port / 3));
    holdParam(osc.detune, at);
    osc.detune.setValueAtTime(0, at);
    current.at = at;
    lastGlide = true;
  };

  return {
    kind: 'mono',
    backend: 'native',
    get stats() {
      return stats;
    },
    get preset() {
      return presetId;
    },
    get legato() {
      return preset.legato;
    },
    /** True when the most recent trigger reused the osc via legato glide. */
    get glided() {
      return lastGlide;
    },
    trigger(frequencies, time, velocity) {
      if (disposed) return;
      const when = floorT(time);
      const frequency = frequencies.find((value) => value > 0);
      if (!(frequency > 0)) return;
      lastAttack = Math.max(when, lastAttack + RETRIG_NUDGE_S);
      const at = lastAttack;
      if (preset.legato && on && !stopping && current) {
        glideLive(frequency, at);
      } else if (preset.legato && stopping && current && at - lastReleaseAt < LEGATO_WINDOW_S) {
        // Release barely started — cancel the decay, glide the same osc.
        // stop() replaces the pending stop time with a far-future one.
        stopSources(current, at + 86400);
        holdEnv(current, at);
        const peak = Math.max(EXP_FLOOR, preset.gain * velocity * BASS_VOICE_GAIN);
        eTgt(current, Math.max(EXP_FLOOR, peak * preset.env[2]), at, 0.03);
        const osc = current.sources[0];
        holdParam(osc.frequency, at);
        osc.frequency.setTargetAtTime(frequency, at, Math.max(0.001, preset.port / 3));
        holdParam(osc.detune, at);
        osc.detune.setValueAtTime(0, at);
        current.at = at;
        stopping = false;
        lastGlide = true;
      } else {
        // Ping-pong handoff (or plain re-attack over a tail): fade the
        // outgoing chain on its own env, build a fresh one at env=0.
        if (current) handoffChoke(current, at);
        startChain(frequency, at, velocity);
        stopping = false;
        lastGlide = false;
      }
      on = true;
    },
    release(_frequencies, time) {
      if (!on) return;
      const at = Math.max(floorT(time), lastAttack + RELEASE_NUDGE_S);
      if (current) {
        if (isPending(current.at)) pendingCancel(current, current.at);
        else {
          const stopAt = releaseTail(current, at, preset.env[3], true);
          // Legato keeps the osc alive past the window so a quick
          // re-attack can replace the stop instead of losing the tail.
          stopSources(current, preset.legato ? stopAt + LEGATO_WINDOW_S + 0.02 : stopAt);
        }
        stopping = true;
        lastReleaseAt = at;
        stats.released += 1;
      }
      on = false;
    },
    silence() {
      if (!on && !current) return;
      const at = Math.max(nowS() + 0.001, lastAttack + RELEASE_NUDGE_S);
      if (current && isPending(current.at)) pendingCancel(current, current.at);
      else chokeCurrent(at);
      on = false;
      stopping = false;
    },
    setPreset(value) {
      const idx = bassPresetIndex(value);
      const id = BASS_PRESET_IDS[idx];
      if (!id || id === presetId) {
        if (id && id !== presetId) {
          presetId = id;
          preset = BASS_PRESETS[id];
        }
        return;
      }
      presetId = id;
      preset = BASS_PRESETS[id];
      // Hot-swap while a note rings: dip the envelope ~10 ms so the new
      // wave and LP anchor don't click, then restore the held level.
      if (current && !isPending(current.at)) {
        const at = Math.max(nowS() + 0.001, current.at + 0.001);
        holdEnv(current, at);
        const held = evalChain(current.envSegs, at);
        eLin(current, Math.max(EXP_FLOOR, held * 0.15), at + 0.01);
        const wave = waveFor(raw, `bass:${id}`);
        if (wave) current.sources[0].setPeriodicWave(wave);
        current.lp.Q.value = preset.lp[2];
        resweep(current, at + 0.01);
        eLin(current, held, at + 0.022);
      }
    },
    setCutoff(value) {
      cutScale = bassCutScale(value);
      if (current && !isPending(current.at)) {
        const at = nowS() + 0.005;
        current.lp.frequency.setTargetAtTime(preset.lp[0] * cutScale, at, 0.02);
      }
    },
    setRelease(seconds) {
      const value = Number(seconds);
      if (!(value > 0)) return;
      preset = { ...preset, env: [preset.env[0], preset.env[1], preset.env[2], value] };
    },
    setPolyphony() {
      return { cap: 1, dropped: [] };
    },
    warmUp() {
      for (const id of BASS_PRESET_IDS) waveFor(raw, `bass:${id}`);
    },
    dispose() {
      disposed = true;
      this.silence();
    },
  };
}

/**
 * Cowbell — the kalimba card's second timbre. Two square oscillators at
 * 1:1.481 into a bandpass tracking ~700·(f/800), floored at 360 Hz so C3
 * doesn't sag out of the passband; percussive 2 ms attack / ~220 ms
 * exponential decay with a self-posted stop. Raw WebAudio, identical on
 * every rig — polyphonic like the kalimba it shares the card with.
 */
export function createCowbellPool(tone, destInput, polyphony = 5, stats = { started: 0, released: 0, stolen: 0 }) {
  const context = tone.getContext();
  const raw = context.rawContext;
  // Tone.Offline swaps in an OfflineAudioContext whose facade may not
  // flag isOffline — instanceof catches it so scheduled releases do not
  // get mistaken for pending attacks and cancelled.
  const offline = Boolean(context.isOffline)
    || (typeof OfflineAudioContext !== 'undefined' && raw instanceof OfflineAudioContext);
  const {
    nowS, floorT, destOf, eSet, eLin, eExp, holdEnv,
    stopSources, wireCleanup, pendingCancel, isPending, releaseTail,
  } = voicesEnv(raw, offline);
  const dest = destOf(destInput);
  const ATTACK_S = 0.002;
  const DECAY_S = 0.22;
  const GAIN = 0.34; // per-osc; calibrated vs kalimba ±1.5 dB RMS
  const free = [];
  const pool = Array.from({ length: polyphony }, (_, index) => {
    const slot = { on: false, releasedAt: -Infinity, index, freq: 0, at: 0, nodes: null };
    free.push(slot);
    return slot;
  });
  const held = new Map();
  let cap = pool.length;
  let disposed = false;

  const buildCowbell = (frequency, at) => {
    const env = raw.createGain();
    env.gain.value = 0;
    const bp = raw.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = Math.max(360, 700 * (frequency / 800));
    bp.Q.value = 1.4;
    const nodes = { sources: [], env, at, all: [env, bp], envSegs: [{ kind: 'jump', t0: at, v: 0 }], freq: frequency };
    for (const ratio of [1, 1.481]) {
      const osc = raw.createOscillator();
      osc.type = 'square';
      osc.frequency.value = frequency * ratio;
      const g = raw.createGain();
      g.gain.value = GAIN;
      osc.connect(g);
      g.connect(bp);
      nodes.sources.push(osc);
      nodes.all.push(osc, g);
    }
    bp.connect(env);
    return nodes;
  };

  const ringCowbell = (nodes, at, velocity) => {
    const peak = Math.max(EXP_FLOOR, velocity);
    eSet(nodes, EXP_FLOOR, at);
    eLin(nodes, peak, at + ATTACK_S);
    const end = at + ATTACK_S + DECAY_S;
    eExp(nodes, EXP_FLOOR, end);
    eLin(nodes, 0, end + TAIL_RAMP_S);
    const stopAt = end + STOP_GRACE_S;
    nodes.stopAt = stopAt;
    stopSources(nodes, stopAt);
    return stopAt;
  };

  const releaseAt = (slot, when) => Math.max(when, (slot.at ?? 0) + RELEASE_NUDGE_S);

  function releaseSlot(slot, when) {
    if (!slot?.on) return;
    const at = releaseAt(slot, when);
    if (isPending(slot.at)) pendingCancel(slot.nodes, slot.at);
    else if (slot.nodes) {
      const stopAt = releaseTail(slot.nodes, at, 0.06, slot.nodes.env.gain.value > 0.01);
      stopSources(slot.nodes, stopAt);
    }
    slot.on = false;
    slot.releasedAt = at;
    stats.released += 1;
    free.push(slot);
  }

  function chokeSlot(slot, when) {
    if (!slot?.on) return;
    const at = releaseAt(slot, when);
    if (isPending(slot.at)) pendingCancel(slot.nodes, slot.at);
    else if (slot.nodes) {
      // Percussive: the decay is already self-stopping — just clip the tail.
      holdEnv(slot.nodes, at);
      eLin(slot.nodes, 0, at + 0.02);
      stopSources(slot.nodes, at + 0.026);
    }
    slot.on = false;
    slot.releasedAt = at;
    free.push(slot);
  }

  function takeFree() {
    let index = -1;
    let oldest = Infinity;
    for (let i = 0; i < free.length; i += 1) {
      if (free[i].releasedAt < oldest) {
        oldest = free[i].releasedAt;
        index = i;
      }
    }
    return index < 0 ? null : free.splice(index, 1)[0];
  }

  function stealSlot(when) {
    for (const slots of held.values()) {
      const slot = slots.pop();
      if (!slot) continue;
      stats.stolen += 1;
      chokeSlot(slot, when);
      return free.pop();
    }
    return null;
  }

  return {
    kind: 'sustain',
    backend: 'native',
    get stats() {
      return stats;
    },
    trigger(frequencies, time, velocity, { id = 'default' } = {}) {
      if (disposed) return;
      const when = floorT(time);
      let slots = held.get(id);
      if (slots) {
        for (const slot of slots) releaseSlot(slot, when);
      }
      slots = [];
      held.set(id, slots);
      frequencies.forEach((frequency, index) => {
        const overCap = pool.length - free.length >= cap;
        const slot = overCap ? stealSlot(when) : (takeFree() ?? stealSlot(when));
        if (!slot || !(frequency > 0)) return;
        const at = Math.max(when + index * 0.003, (slot.at ?? 0) + RETRIG_NUDGE_S);
        const nodes = buildCowbell(frequency, at);
        nodes.env.connect(dest);
        ringCowbell(nodes, at, velocity);
        for (const osc of nodes.sources) osc.start(at);
        const keep = nodes;
        wireCleanup(nodes, () => {
          if (slot.nodes === keep) slot.nodes = null;
        });
        slot.nodes = nodes;
        slot.at = at;
        slot.freq = frequency;
        slot.on = true;
        stats.started += 1;
        slots.push(slot);
      });
    },
    release(_frequencies, time, id = 'default') {
      const when = floorT(time);
      const slots = held.get(id);
      if (!slots) return;
      for (const slot of slots) releaseSlot(slot, when);
      held.delete(id);
    },
    choke(_frequencies, time, id = 'default') {
      const when = floorT(time);
      const slots = held.get(id);
      if (!slots) return;
      for (const slot of slots) chokeSlot(slot, when);
      held.delete(id);
    },
    silence() {
      const when = floorT();
      for (const slots of held.values()) {
        for (const slot of slots) chokeSlot(slot, when);
      }
      held.clear();
    },
    setPolyphony(next) {
      cap = Math.max(1, Math.min(pool.length, Math.round(Number(next)) || pool.length));
      const when = raw.currentTime;
      const dropped = [];
      let sounding = 0;
      for (const slots of held.values()) sounding += slots.length;
      let excess = sounding - cap;
      if (excess <= 0) return { cap, dropped };
      const all = [];
      for (const [id, slots] of held.entries()) for (const slot of slots) all.push({ id, slot });
      all.sort((a, b) => (b.slot.at ?? 0) - (a.slot.at ?? 0));
      for (const { id, slot } of all) {
        if (excess <= 0) break;
        excess -= 1;
        dropped.push({ id, frequency: slot.freq });
        releaseSlot(slot, when);
        const list = held.get(id);
        const i = list?.indexOf(slot) ?? -1;
        if (i >= 0) list.splice(i, 1);
        if (list && !list.length) held.delete(id);
      }
      return { cap, dropped };
    },
    setRelease() {},
    warmUp() {},
    dispose() {
      disposed = true;
      this.silence();
    },
  };
}

/**
 * Kalimba card's timbre switch — proxies one of several voice objects by
 * preset index (0 = kalimba, 1 = cowbell). Switching silences the
 * outgoing timbre through its own fade; every later call lands on the
 * new one. kind/backend/stats delegate to the active voice live.
 */
export function createTimbreVoice(timbers, ids = KALIMBA_PRESET_IDS) {
  let activeId = ids[0];
  const get = () => timbers[activeId];
  return {
    get kind() {
      return get().kind;
    },
    get backend() {
      return get().backend;
    },
    get stats() {
      return get().stats ?? { started: 0, released: 0, stolen: 0 };
    },
    get preset() {
      return activeId;
    },
    trigger(...args) {
      get().trigger(...args);
    },
    release(...args) {
      get().release(...args);
    },
    choke(...args) {
      get().choke?.(...args);
    },
    silence() {
      for (const voice of Object.values(timbers)) voice.silence?.();
    },
    setPreset(value) {
      const id = ids[kalimbaPresetIndex(value)] ?? ids[0];
      if (id === activeId) return;
      timbers[activeId]?.silence?.();
      activeId = id;
    },
    setRelease(seconds) {
      get().setRelease?.(seconds);
    },
    setPolyphony(next) {
      return get().setPolyphony?.(next) ?? { cap: 1, dropped: [] };
    },
    warmUp() {
      for (const voice of Object.values(timbers)) voice.warmUp?.();
    },
    dispose() {
      for (const voice of Object.values(timbers)) voice.dispose?.();
    },
  };
}

/**
 * @param {object} tone   Tone facade (engine.tone) — read only for
 *   getContext().rawContext / .isOffline / .immediate(); no Tone nodes.
 * @param {object} inputs bus.inputs — per-instrument Tone Gain wrappers;
 *   voices connect into `inputs[x].input`, the native GainNode inside.
 * @param {object} poly   { pad, organ, kalimba, synth } pool sizes.
 */
export function createNativeVoices(tone, inputs, poly = {}) {
  const context = tone.getContext();
  const raw = context.rawContext;
  // Tone.Offline swaps in an OfflineAudioContext whose facade may not
  // flag isOffline — instanceof catches it so scheduled releases do not
  // get mistaken for pending attacks and cancelled.
  const offline = Boolean(context.isOffline)
    || (typeof OfflineAudioContext !== 'undefined' && raw instanceof OfflineAudioContext);
  /** Shared counters for probes/bench — never let them drop a node. */
  const stats = { started: 0, released: 0, stolen: 0 };
  const {
    floorT, destOf, holdEnv, stopSources, wireCleanup, buildNodes,
    pendingCancel, isPending, releaseTail, chokeEnv, writeAttack,
  } = voicesEnv(raw, offline);

  /**
   * Polyphonic pool: one slot per sounding note, same `held: id → slots`
   * bookkeeping and the same steal/cap/lease semantics as the Tone pool it
   * replaces (synth.js createPooledVoice).
   */
  function createPolyPool(instrument, polyphony) {
    const profile = { ...PROFILES[instrument] };
    const dest = inputs[instrument];
    const free = [];
    const pool = Array.from({ length: polyphony }, (_, index) => {
      const slot = { on: false, releasedAt: -Infinity, index, freq: 0, at: 0, nodes: null };
      free.push(slot);
      return slot;
    });
    const held = new Map();
    /** Live ceiling on checked-out slots — lite shrinks without a rebuild. */
    let cap = pool.length;
    let releaseS = profile.release;
    let disposed = false;

    const releaseAt = (slot, when) => Math.max(when, (slot.at ?? 0) + RELEASE_NUDGE_S);

    function releaseSlot(slot, when) {
      if (!slot?.on) return;
      const at = releaseAt(slot, when);
      if (isPending(slot.at)) pendingCancel(slot.nodes, slot.at);
      else if (slot.nodes) {
        const stopAt = releaseTail(slot.nodes, at, releaseS, profile.sustain > 0 || slot.nodes.env.gain.value > 0.01);
        stopSources(slot.nodes, stopAt);
      }
      slot.on = false;
      slot.releasedAt = at;
      stats.released += 1;
      free.push(slot);
    }

    function chokeSlot(slot, when) {
      if (!slot?.on) return;
      const at = releaseAt(slot, when);
      if (isPending(slot.at)) pendingCancel(slot.nodes, slot.at);
      else if (slot.nodes) stopSources(slot.nodes, chokeEnv(slot.nodes, at));
      slot.on = false;
      slot.releasedAt = at;
      free.push(slot);
    }

    /** The slot released longest ago — a tail still ringing gets reused last. */
    function takeFree() {
      let index = -1;
      let oldest = Infinity;
      for (let i = 0; i < free.length; i += 1) {
        if (free[i].releasedAt < oldest) {
          oldest = free[i].releasedAt;
          index = i;
        }
      }
      return index < 0 ? null : free.splice(index, 1)[0];
    }

    /** Pool empty: cut the top note of the longest-held finger so this one sounds. */
    function stealSlot(when) {
      for (const slots of held.values()) {
        const slot = slots.pop();
        if (!slot) continue;
        stats.stolen += 1;
        chokeSlot(slot, when);
        return free.pop();
      }
      return null;
    }

    return {
      kind: 'sustain',
      backend: 'native',
      get stats() {
        return stats;
      },
      trigger(frequencies, time, velocity, { id = 'default' } = {}) {
        if (disposed) return;
        const when = floorT(time);
        let slots = held.get(id);
        if (slots) {
          for (const slot of slots) releaseSlot(slot, when);
        }
        slots = [];
        held.set(id, slots);
        // Chord stacks fire every voice at one `when` — phase-aligned
        // transients clip; a tiny per-voice stagger spreads the onsets
        // like a real tine strum (single notes stay at 0).
        const stagger = frequencies.length > 1 ? (profile.strum ?? 0) : 0;
        frequencies.forEach((frequency, index) => {
          const overCap = pool.length - free.length >= cap;
          const slot = overCap ? stealSlot(when) : (takeFree() ?? stealSlot(when));
          if (!slot || !(frequency > 0)) return;
          // Start times must strictly grow across retriggers on a slot.
          const at = Math.max(when + index * stagger, (slot.at ?? 0) + RETRIG_NUDGE_S);
          const nodes = buildNodes(profile, frequency, at);
          nodes.env.connect(destOf(dest));
          writeAttack(profile, nodes, at, velocity);
          for (const osc of nodes.sources) osc.start(at);
          wireCleanup(nodes, () => {
            if (slot.nodes === nodes) slot.nodes = null;
          });
          slot.nodes = nodes;
          slot.at = at;
          slot.freq = frequency;
          slot.on = true;
          stats.started += 1;
          slots.push(slot);
        });
      },
      release(_frequencies, time, id = 'default') {
        const when = floorT(time);
        const slots = held.get(id);
        if (!slots) return;
        for (const slot of slots) releaseSlot(slot, when);
        held.delete(id);
      },
      choke(_frequencies, time, id = 'default') {
        const when = floorT(time);
        const slots = held.get(id);
        if (!slots) return;
        for (const slot of slots) chokeSlot(slot, when);
        held.delete(id);
      },
      silence() {
        // nowS()/floorT, not raw.currentTime: in offline renders the clock
        // stays at 0 and a raw-time anchor lands before every scheduled
        // attack — pendingCancel would kill voices mid-render.
        const when = floorT();
        for (const slots of held.values()) {
          for (const slot of slots) chokeSlot(slot, when);
        }
        held.clear();
      },
      /**
       * Live cap on checked-out slots — identical contract to the Tone
       * pool: newest-attacked voices soft-release first and the dropped
       * {id, frequency} pairs come back so the caller can prune its
       * finger maps (#active in TouchSynth.setLite).
       */
      setPolyphony(next) {
        cap = Math.max(1, Math.min(pool.length, Math.round(Number(next)) || pool.length));
        const when = raw.currentTime;
        const dropped = [];
        let sounding = 0;
        for (const slots of held.values()) sounding += slots.length;
        let excess = sounding - cap;
        if (excess <= 0) return { cap, dropped };
        const all = [];
        for (const [id, slots] of held.entries()) for (const slot of slots) all.push({ id, slot });
        all.sort((a, b) => (b.slot.at ?? 0) - (a.slot.at ?? 0));
        for (const { id, slot } of all) {
          if (excess <= 0) break;
          excess -= 1;
          dropped.push({ id, frequency: slot.freq });
          releaseSlot(slot, when);
          const list = held.get(id);
          const i = list?.indexOf(slot) ?? -1;
          if (i >= 0) list.splice(i, 1);
          if (list && !list.length) held.delete(id);
        }
        return { cap, dropped };
      },
      /** Retunes the release tail — lite shortens the pad tail. */
      setRelease(seconds) {
        const value = Number(seconds);
        if (!(value > 0)) return;
        releaseS = value;
      },
      warmUp() {
        waveFor(raw, profile.wave);
      },
      dispose() {
        disposed = true;
        this.silence();
      },
    };
  }

  const voices = {
    pad: createPolyPool('pad', poly.pad ?? 8),
    bass: createBassVoice(tone, inputs.bass, stats),
    organ: createPolyPool('organ', poly.organ ?? 8),
    kalimba: createTimbreVoice({
      kalimba: createPolyPool('kalimba', poly.kalimba ?? 5),
      cowbell: createCowbellPool(tone, inputs.kalimba, poly.kalimba ?? 5, stats),
    }),
    synth: createPolyPool('synth', poly.synth ?? 6),
  };

  return { voices, stats };
}
