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

/** 12-partial phase-coherent bass stack — keep in sync with synth.js BASS_PARTIALS. */
const BASS_PARTIALS = [1.0, 0.62, 0.42, 0.28, 0.2, 0.14, 0.1, 0.075, 0.055, 0.04, 0.03, 0.02];

const CHOKE_S = 0.008; // steal/choke fade length
const CHOKE_STOP_S = 0.014; // osc.stop after a choke
const TAIL_RAMP_S = 0.006; // linear to exact 0 after the exponential decay
const SHORT_FADE_S = 0.007; // linear cut when the envelope is already ~silent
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
    gain: 0.283,
  },
  bass: {
    wave: 'bass', type: 'sine',
    attack: 0.014, decay: 0.22, sustain: 0.72, release: 0.18,
    gain: 0.891, portamento: 0.028,
  },
  organ: {
    wave: 'organ', type: 'sine',
    attack: 0.012, decay: 0.08, sustain: 0.9, release: 0.16,
    gain: 0.202,
  },
  kalimba: {
    type: 'sine',
    attack: 0.004, decay: 0.32, sustain: 0, release: 0.18,
    gain: 0.517, strum: 0.003,
    // 2-op FM: mod freq = carrier × ratio; deviation peak = carrier × index.
    fm: { ratio: 8, index: 1.4, attack: 0.002, decay: 0.14 },
  },
  synth: {
    type: 'triangle', lp: 1800,
    attack: 0.005, decay: 0.4, sustain: 0.55, release: 0.5,
    gain: 0.433,
  },
};

/** PeriodicWave imag-tables (real = zeros): pad keeps only soft low partials. */
const WAVE_IMAG = {
  pad: [0, 1, 0.16, 0.05],
  organ: [0, 1, 0.6, 0.35, 0.2],
  bass: [0, ...BASS_PARTIALS],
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
 * @param {object} tone   Tone facade (engine.tone) — read only for
 *   getContext().rawContext / .isOffline / .immediate(); no Tone nodes.
 * @param {object} inputs bus.inputs — per-instrument Tone Gain wrappers;
 *   voices connect into `inputs[x].input`, the native GainNode inside.
 * @param {object} poly   { pad, organ, kalimba, synth } pool sizes.
 */
export function createNativeVoices(tone, inputs, poly = {}) {
  const context = tone.getContext();
  const raw = context.rawContext;
  const offline = Boolean(context.isOffline);
  /** Shared counters for probes/bench — never let them drop a node. */
  const stats = { started: 0, released: 0, stolen: 0 };

  /** Render-clock "now": offline renders schedule ahead in coarse chunks —
   * there is no past to guard against, so the floor is 0. */
  const nowS = () => (offline ? 0 : raw.currentTime);
  const floorT = (time) => {
    const floor = nowS() + 0.001;
    return Number.isFinite(time) ? Math.max(time, floor) : raw.currentTime + 0.001;
  };
  const destOf = (dest) => dest?.input ?? dest;

  /** Anchor an in-flight param — cancelAndHoldAtTime keeps the mid-ramp
   * value; the fallback re-anchors on .value (same as effects.js hold()). */
  const hold = (param, at) => {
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
      const mg = modGain.gain;
      mg.setValueAtTime(EXP_FLOOR, at);
      mg.linearRampToValueAtTime(Math.max(EXP_FLOOR, frequency * profile.fm.index), at + profile.fm.attack);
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
   * the 7 ms linear cut — specced click-free endings either way.
   */
  const releaseTail = (g, at, releaseS, sustained) => {
    hold(g, at);
    if (releaseS > 0.05 && sustained) {
      g.exponentialRampToValueAtTime(EXP_FLOOR, at + releaseS);
      g.linearRampToValueAtTime(0, at + releaseS + TAIL_RAMP_S);
      return at + releaseS + STOP_GRACE_S;
    }
    g.linearRampToValueAtTime(0, at + SHORT_FADE_S);
    return at + SHORT_FADE_S + CHOKE_STOP_S;
  };

  const chokeEnv = (g, at) => {
    hold(g, at);
    g.linearRampToValueAtTime(0, at + CHOKE_S);
    return at + CHOKE_STOP_S;
  };

  /**
   * One shared envelope writer: attack ramp → decay to sustain (sustained)
   * or deterministic self-decay to exact 0 (percussive, sustain === 0).
   * Percussive voices post their own osc.stop — release later just frees
   * the bookkeeping slot.
   */
  const writeAttack = (profile, nodes, at, velocity) => {
    const g = nodes.env.gain;
    const peak = Math.max(EXP_FLOOR, profile.gain * velocity);
    g.setValueAtTime(EXP_FLOOR, at);
    g.linearRampToValueAtTime(peak, at + profile.attack);
    if (profile.sustain > 0) {
      g.setTargetAtTime(Math.max(EXP_FLOOR, peak * profile.sustain), at + profile.attack, profile.decay / 3);
      return Infinity;
    }
    const end = at + profile.attack + profile.decay;
    g.exponentialRampToValueAtTime(EXP_FLOOR, end);
    g.linearRampToValueAtTime(0, end + TAIL_RAMP_S);
    const stopAt = end + STOP_GRACE_S;
    stopSources(nodes, stopAt);
    return stopAt;
  };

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
        const stopAt = releaseTail(slot.nodes.env.gain, at, releaseS, profile.sustain > 0 || slot.nodes.env.gain.value > 0.01);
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
      else if (slot.nodes) stopSources(slot.nodes, chokeEnv(slot.nodes.env.gain, at));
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
        const when = raw.currentTime;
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

  /**
   * Mono bass voice — same interface the Tone mono wrapper exposed.
   * Legato moves reuse the LIVE osc (frequency.setTargetAtTime glide,
   * portamento/3); a re-attack after release() must build a fresh
   * oscillator because a posted osc.stop() cannot be cancelled.
   */
  function createMonoVoice() {
    const profile = { ...PROFILES.bass };
    const dest = inputs.bass;
    let on = false;
    /** Release posted a stop — the osc still rings its tail but is spent. */
    let stopping = false;
    let lastAttack = 0;
    let current = null;
    let releaseS = profile.release;
    let disposed = false;

    /** Fade the current chain out over 8 ms and stop it just after —
     * used on re-attack-over-tail (the old osc keeps its own stop) and
     * on silence/dispose. */
    const chokeCurrent = (at) => {
      const old = current;
      current = null;
      if (!old) return;
      stopSources(old, chokeEnv(old.env.gain, at));
    };

    const fresh = (frequency, at, velocity) => {
      const nodes = buildNodes(profile, frequency, at);
      nodes.env.connect(destOf(dest));
      writeAttack(profile, nodes, at, velocity);
      for (const osc of nodes.sources) osc.start(at);
      const keep = nodes;
      wireCleanup(nodes, () => {
        if (current === keep) current = null;
      });
      nodes.at = at;
      current = nodes;
      stats.started += 1;
    };

    return {
      kind: 'mono',
      backend: 'native',
      get stats() {
        return stats;
      },
      trigger(frequencies, time, velocity) {
        if (disposed) return;
        const when = floorT(time);
        const frequency = frequencies.find((value) => value > 0);
        if (!(frequency > 0)) return;
        // Same-tick retriggers need a nudge — strictly-increasing starts.
        lastAttack = Math.max(when, lastAttack + RETRIG_NUDGE_S);
        const at = lastAttack;
        if (on && !stopping && current) {
          // Legato: glide the live osc, re-open the envelope.
          const osc = current.sources[0];
          hold(osc.frequency, at);
          osc.frequency.setTargetAtTime(frequency, at, Math.max(0.001, profile.portamento / 3));
          const g = current.env.gain;
          hold(g, at);
          const peak = Math.max(EXP_FLOOR, profile.gain * velocity);
          g.linearRampToValueAtTime(peak, at + profile.attack);
          g.setTargetAtTime(Math.max(EXP_FLOOR, peak * profile.sustain), at + profile.attack, profile.decay / 3);
          current.at = at;
        } else {
          // stopping (release tail) or empty: the old osc's stop is
          // irrevocable — choke it fast and build a fresh chain.
          if (current) chokeCurrent(at);
          fresh(frequency, at, velocity);
        }
        on = true;
        stopping = false;
      },
      release(_frequencies, time) {
        if (!on) return;
        const at = Math.max(floorT(time), lastAttack + RELEASE_NUDGE_S);
        if (current) {
          if (isPending(current.at)) pendingCancel(current, current.at);
          else {
            const stopAt = releaseTail(current.env.gain, at, releaseS, true);
            stopSources(current, stopAt);
          }
          stopping = true;
          stats.released += 1;
        }
        on = false;
      },
      silence() {
        if (!on && !current) return;
        const at = Math.max(raw.currentTime + 0.001, lastAttack + RELEASE_NUDGE_S);
        if (current && isPending(current.at)) pendingCancel(current, current.at);
        else chokeCurrent(at);
        on = false;
        stopping = false;
      },
      setRelease(seconds) {
        const value = Number(seconds);
        if (!(value > 0)) return;
        releaseS = value;
      },
      setPolyphony() {
        return { cap: 1, dropped: [] };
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
    bass: createMonoVoice(),
    organ: createPolyPool('organ', poly.organ ?? 8),
    kalimba: createPolyPool('kalimba', poly.kalimba ?? 5),
    synth: createPolyPool('synth', poly.synth ?? 6),
  };

  return { voices, stats };
}
