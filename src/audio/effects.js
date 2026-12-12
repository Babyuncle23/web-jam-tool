/**
 * Effects — HOST only.
 * Per-instrument FX buses (createInstrumentBus), the drum bus
 * (createDrumBus) and the master inserts (createMasterFx), plus the FX
 * metadata (chips, labels, colors) the UI reads on host and controller.
 */

/** Two effects per instrument — the third slot was the most expendable node
 * on each chain. Level 0 is off, 1 is mild, 2 is strong. */
export const INSTRUMENT_FX = {
  pad: [
    { id: 'reverb', label: 'Rev' },
    { id: 'chorus', label: 'Chor' },
  ],
  bass: [
    { id: 'drive', label: 'Dist' },
    { id: 'cutoff', label: 'Cut' },
  ],
  organ: [
    { id: 'chorus', label: 'Chor' },
    { id: 'room', label: 'Room' },
  ],
  kalimba: [
    { id: 'delay', label: 'Delay' },
    { id: 'reverb', label: 'Rev' },
  ],
  synth: [
    { id: 'room', label: 'Room' },
    { id: 'chorus', label: 'Chor' },
  ],
  '808': [
    { id: 'cutoff', label: 'Cut' },
    // Preset is a chip row, not a slider — hidden keeps it out of the FX
    // sheets while the codec/wire path treats it like any other level.
    { id: 'preset', label: 'Preset', hidden: true },
  ],
};

export const DRUM_FX = [
  { id: 'cutoff', label: 'Cut' },
];

/**
 * Host "Lite" profile for weak devices. Each flag gates one cut and is read
 * once while the graph is built — lite never constructs the heavy node and
 * mutes it, the node simply does not exist. The looper and the Notes editor
 * stay: they cost main-thread time, not audio-thread time.
 */
export const LITE = {
  lowPolyphony: true, // smaller voice pools: pad 8, organ 8, kalimba 4, synth 6 (synth.js)
  singleFat: true, // fat oscillators drop to count 1 — no ×3 oscillators per note (pad, bass)
  reducedFx: true, // instruments run dry — only the bass cutoff keeps a node; no convolvers at all
  ownContext: true, // Lite runs its own pooled AudioContext — device rate, ~14 ms output buffer, hardware-size quanta (engine.js)
  wideLookAhead: true, // context lookAhead 0.06 s / updateInterval 0.025 — fewer scheduler wake-ups, more jitter headroom
  lowDpi: true, // the pad canvas is capped at 1.5× device pixels — a 3× phone paints ~4× fewer pixels (touch-pad.js)
  shortTails: true, // pad release 1.4 s instead of 2.2 s — released voices go quiet sooner (synth.js)
  coarseTouch: true, // host pad moves throttle to ~21 Hz — fewer retriggers and repaints per slide (touch-pad.js)
  cheapViz: true, // pad renderer: desync canvas, baked note layer, flat finger dot, ~30 fps paint cap (touch-pad.js)
  oneDynamics: true, // preGain + zero-delay soft-clip shaper replaces compressor+limiter — no lookahead anywhere (engine.js)
  nativeSynth: true, // melodic voices run on raw Web Audio pools — no Tone synths at all (native-synth.js)
};

/**
 * Chip set for an instrument on this host. Lite keeps every effect that is
 * on by default — the sounds are identical — but it never builds the rest
 * and shows no FX controls for them, so both lists are empty there.
 */
export function instrumentFxSpecs(instrument, lite) {
  if (lite) return INSTRUMENT_FX[instrument]?.filter((spec) => spec.id === 'cutoff') ?? [];
  return INSTRUMENT_FX[instrument] ?? [];
}

export function drumFxSpecs(lite) {
  return lite ? [] : DRUM_FX;
}

/** Chip labels stay short; the detail sheet has room to spell the name out. */
export const FX_FULL_LABELS = {
  reverb: 'Reverb',
  delay: 'Delay',
  chorus: 'Chorus',
  drive: 'Distortion',
  cutoff: 'Cutoff',
  slap: 'Slap',
  vibrato: 'Vibrato',
  room: 'Room',
  reverse: 'Reverse',
};

export const FX_LEVELS = ['Off', 'Low', 'High'];

export function defaultFxState() {
  return {
    pad: { reverb: 0.35, chorus: 0.3 },
    bass: { drive: 0, cutoff: 0.62 },
    organ: { chorus: 0, room: 1 },
    kalimba: { delay: 0, reverb: 0.5 },
    synth: { room: 0.5, chorus: 0 },
    '808': { cutoff: 0.5, preset: 0.25 }, // preset = idx/4 → 0.25 is spinz
    drums: { cutoff: 0 },
  };
}

/** Live instrument loudness, 0..1. Not stored in the loop. The pad defaults
 *  well under the rest — its stacked chords are the loudest thing in the
 *  mix, and 0.8→0.56 read as only ~3 dB, which ears barely notice. */
export function defaultLevels() {
  return { pad: 0.6, bass: 0.8, organ: 0.88, kalimba: 0.88, synth: 0.88, '808': 0.74 };
}

export function clampFx(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  if (number > 1) return 1;
  return number;
}

/** 0 is off, around 0.5 is mild, 1 is strong. Chips still speak those three words. */
export function fxAmountLabel(amount) {
  const value = clampFx(amount);
  if (value < 0.08) return 'Off';
  if (value > 0.75) return 'High';
  return 'Low';
}

export function cycleFxAmount(amount) {
  const value = clampFx(amount);
  if (value < 0.08) return 0.5;
  if (value < 0.75) return 1;
  return 0;
}

function blend(stops, amount) {
  const t = clampFx(amount);
  if (t <= 0.5) return stops[0] + ((stops[1] - stops[0]) * t) / 0.5;
  return stops[1] + ((stops[2] - stops[1]) * (t - 0.5)) / 0.5;
}

/**
 * How much of the dry level the wet path still carries.
 * Makeup is 1 / remaining level, so a wet mix stays about as loud as dry.
 * 8-bit is not in this table: it is left at unity.
 */
const WET_RETAIN = {
  delay: 0.48,
  reverb: 0.3,
  chorus: 0.66,
  drive: 0.58,
  slap: 0.5,
  room: 0.36,
  reverse: 0.45,
  vibrato: 0.74,
};

function makeupFromWets(parts) {
  let gain = 1;
  for (const [kind, wet] of Object.entries(parts)) {
    const retain = WET_RETAIN[kind] ?? 0.6;
    const mixed = 1 - clampFx(wet) * (1 - retain);
    gain *= 1 / Math.max(0.32, mixed);
  }
  return Math.min(3.6, gain);
}

/**
 * Send gain into a shared reverb. Tone effect `wet` is an equal-power
 * crossfade (StereoPanner): the wet leg carries sin(wet·π/2), not wet.
 * The send taps post-makeup, so it needs that sine gain plus the reverb's
 * own makeup factor to keep the tail as loud as the series path left it.
 */
function sendLevel(wet, kind) {
  return Math.sin((clampFx(wet) * Math.PI) / 2) * makeupFromWets({ [kind]: wet });
}

/** Warm-exciter drive curve for the bass bus: asymmetric tanh with a 0.26
 * bias (adds even harmonics), peak-normalized so the shaped output reaches
 * full scale regardless of drive depth — the old slope-at-zero
 * normalization capped the wet leg near 0.1 peak, ~30dB under the dry
 * path, which is why Dist was inaudible. The wet/dry mix carries the
 * loudness-compensation instead. Cached at 1/256 steps since the drive
 * slider re-enters apply() on every tick. */
const warmCurveCache = new Map();
function makeWarmCurve(amount) {
  const key = Math.round(clampFx(amount) * 256);
  let curve = warmCurveCache.get(key);
  if (curve) return curve;
  const g = 1.6 * (1.5 + 4.5 * (key / 256));
  const bias = 0.26;
  const tanhBias = Math.tanh(bias);
  const peak = Math.max(
    Math.abs(Math.tanh(g + bias) - tanhBias),
    Math.abs(Math.tanh(-g + bias) - tanhBias),
  );
  curve = new Float32Array(1024);
  for (let i = 0; i < curve.length; i += 1) {
    const x = (i / (curve.length - 1)) * 2 - 1;
    curve[i] = Math.max(-1, Math.min(1, (Math.tanh(g * x + bias) - tanhBias) / peak));
  }
  if (warmCurveCache.size > 96) warmCurveCache.clear();
  warmCurveCache.set(key, curve);
  return curve;
}

export const FX_COLORS = {
  reverb: '#3d8fd4',
  delay: '#e07a3d',
  chorus: '#6aaa3a',
  drive: '#d23c3c',
  cutoff: '#6b7c3a',
  slap: '#e2b43a',
  vibrato: '#c45b9a',
  room: '#c4a574',
  tone: '#8d6b4a',
  reverse: '#2f8f8a',
};

/**
 * One effect rig per instrument plus two shared send reverbs, built once.
 * Nothing here is shared with the drum machine or constructed per touch.
 * `lite` is the LITE flags object (or null): reducedFx runs the instruments
 * dry — the only survivor is the bass cutoff.
 */
export function createInstrumentBus(tone, lite) {
  const liteFx = Boolean(lite?.reducedFx);
  const mix = new tone.Gain(1);
  const nodes = [];
  const voiceGains = {};
  const keep = (node) => {
    nodes.push(node);
    return node;
  };
  const finish = (instrument, node, { darkenDb = 0 } = {}) => {
    let last = node;
    if (darkenDb) {
      const shelf = keep(new tone.Filter({ type: 'highshelf', frequency: 2200, gain: darkenDb, Q: 0.7 }));
      last.connect(shelf);
      last = shelf;
    }
    const audible = keep(new tone.Gain(1));
    voiceGains[instrument] = audible;
    last.connect(audible);
    audible.connect(mix);
  };
  /** The pad keeps a lighter veil than the rest — a cleaner, more open top. */
  const DARKEN_DB = { pad: -4.5, organ: -8, kalimba: -8, synth: -8 };
  const chain = (instrument, input, ...rest) => {
    let previous = input;
    for (const node of rest) {
      previous.connect(node);
      previous = node;
    }
    finish(instrument, previous, { darkenDb: DARKEN_DB[instrument] ?? 0 });
  };

  /** Series effects only. Reverbs moved to sends: a send never ducks the
   * dry path, so reverb/room amounts are not part of the makeup model. */
  const wetNow = {
    pad: { chorus: 0 },
    bass: { drive: 0 },
    organ: { chorus: 0 },
    kalimba: { delay: 0 },
    synth: { chorus: 0 },
    '808': {},
  };
  const makeup = {};
  const punch = (instrument) => {
    makeup[instrument]?.gain.rampTo(makeupFromWets(wetNow[instrument]), 0.05);
  };
  const makeUp = (instrument) => {
    const gain = keep(new tone.Gain(1));
    makeup[instrument] = gain;
    return gain;
  };

  /**
   * Shared send reverbs replace the private per-chain convolvers: a short
   * room feeds organ/kalimba/synth, a long hall feeds pad. Both stay at
   * wet:1; each instrument owns a send gain, so the live path keeps two
   * convolvers instead of four. The tails are trimmed to the measured
   * sweet spot — a convolver bills a mostly fixed per-quantum cost (the
   * measured post-release win of trimming the IR was ~15%, not worth the
   * timbre loss), and 2.9 s/1.3 s keeps the Pad lush at ~48% of the old
   * render cost while sounding. Lite builds neither — the instruments run
   * dry, so no convolver bills the audio thread even at wet 0.
   */
  /**
   * Idle parking for the send reverbs. A ConvolverNode bills the render
   * thread every quantum — silent input included — so an untouched rig pays
   * for reverb it is not using (measured: ~40-60% of the post-release
   * underrun budget, super-additive with the old keepAlive burn).
   * Each convolver sits between an input and an output gate. It is parked
   * only when EVERY feeder is silent (its voices released, or its send at
   * ~0), and only after the longest envelope tail + the FULL IR decay + a
   * 0.5 s hysteresis — so no in-flight tail is ever cut — then fades the
   * output over 35 ms and disconnects. A node with no reachable output is
   * skipped by the renderer entirely, so a parked convolver is truly free.
   * A new attack cancels a pending park, or reconnects instantly and eases
   * the input open over ~18 ms so the wake never clicks.
   */
  const parks = [];
  const makeConvPark = (convolver, irSeconds) => {
    const input = keep(new tone.Gain(1));
    const out = keep(new tone.Gain(1));
    input.connect(convolver);
    convolver.connect(out);
    out.connect(mix);
    let parked = false;
    let parkTimer = 0;
    let detachTimer = 0;
    const rig = {
      input,
      wake() {
        if (parkTimer) { clearTimeout(parkTimer); parkTimer = 0; }
        if (detachTimer) { clearTimeout(detachTimer); detachTimer = 0; }
        if (parked) {
          parked = false;
          input.connect(convolver);
          convolver.connect(out);
        }
        input.gain.rampTo(1, 0.018);
        out.gain.rampTo(1, 0.02);
      },
      /** `releaseSec` = tail still ringing through the send when silence
       * started; the conv's own IR adds `irSeconds` before it is safe to
       * disconnect. */
      schedule(releaseSec = 0) {
        if (parkTimer || parked) return;
        parkTimer = setTimeout(() => {
          parkTimer = 0;
          input.gain.rampTo(0, 0.015);
          out.gain.rampTo(0, 0.035);
          detachTimer = setTimeout(() => {
            detachTimer = 0;
            try {
              input.disconnect();
              convolver.disconnect();
              parked = true;
            } catch {
              // Bus already disposed — the node is gone either way.
            }
          }, 50);
        }, (releaseSec + irSeconds + 0.5) * 1000);
      },
      clearTimers() {
        if (parkTimer) { clearTimeout(parkTimer); parkTimer = 0; }
        if (detachTimer) { clearTimeout(detachTimer); detachTimer = 0; }
      },
      get parked() {
        return parked;
      },
    };
    parks.push(rig);
    return rig;
  };

  const roomReverb = liteFx ? null : keep(new tone.Reverb({ decay: 1.3, wet: 1, preDelay: 0.01 }));
  const hallReverb = liteFx ? null : keep(new tone.Reverb({ decay: 2.9, wet: 1, preDelay: 0.02 }));
  const roomPark = roomReverb ? makeConvPark(roomReverb, 1.3) : null;
  const hallPark = hallReverb ? makeConvPark(hallReverb, 2.9) : null;
  /**
   * Feeder truth table for parking: an instrument keeps its convolver awake
   * only while it both has sounding voices (`live`, set via
   * noteInstrumentActive/Idle) and a nonzero send (`send`, set in the apply
   * functions below). send≈0 feeders never block parking and never wake.
   */
  const feeders = {};
  const evaluatePark = (inst) => {
    const mine = feeders[inst];
    if (!mine?.park) return;
    const siblings = Object.values(feeders).filter((f) => f.park === mine.park);
    if (siblings.some((f) => f.live && f.send > 0.001)) {
      mine.park.wake();
      return;
    }
    const tail = Math.max(0, ...siblings.filter((f) => f.send > 0.001).map((f) => f.releaseSec ?? 0));
    mine.park.schedule(tail);
  };
  const wireFeeder = (inst, park) => {
    feeders[inst] = { park, live: false, send: 0, releaseSec: 0 };
  };

  /** Each chorus burns two LFO oscillators even at wet 0. Start them on the
   * first nonzero amount and park them shortly after the wet leg dies —
   * with the defaults loaded that leaves one LFO running instead of six. */
  const lazyLfo = (chorus) => {
    let timer = 0;
    let on = false;
    return (want) => {
      if (!chorus) return;
      if (want) {
        if (timer) {
          clearTimeout(timer);
          timer = 0;
        }
        if (!on) {
          on = true;
          chorus.start();
        }
        return;
      }
      if (timer || !on) return;
      timer = setTimeout(() => {
        timer = 0;
        on = false;
        try {
          chorus.stop();
        } catch {
          // Bus already disposed — the node is gone either way.
        }
      }, 120);
    };
  };

  /** Static highpasses are single raw biquads (one native node each; a
   * tone.Filter costs ~15). Native nodes have no dispose(), so the shim
   * keeps the dispose() sweep honest by disconnecting them. */
  const keepNative = (node) => {
    nodes.push({ dispose: () => node.disconnect() });
    return node;
  };
  const rawContext = tone.getContext().rawContext;
  /** Pocket highpasses at the head of the harmonic branches — each
   * instrument clears its own lows out from under the kick/bass/808.
   * One 2-pole biquad per branch, wired on every rig including lite. */
  const POCKET_HZ = { pad: 140, organ: 150, synth: 170, kalimba: 210 };
  const pocketHp = (hz) => keep(new tone.BiquadFilter({ type: 'highpass', frequency: hz, Q: Math.SQRT1_2 }));
  /** Kick sidechain: one gain per low-end bus, dipped ~3 dB for ~50 ms on
   * each kick hit (DrumMachine.onKick → bus.duckLowEnd). */
  const DUCK_DIP = 0.7;
  const DUCK_ATTACK_S = 0.003;
  const DUCK_RELEASE_S = 0.05;
  /** Tone's dry pad sits ~3.4 dB under the native voice (native PROFILES
   * carry the +3 dB parity lift). On the lean rig — or when dynLite parks
   * the chorus — the dry Tone pad needs the same lift to hold parity.
   * Never on native rigs: PROFILES already lift those voices. */
  const PAD_LITE_LIFT = Math.pow(10, 3.2 / 20);

  const padIn = keep(new tone.Gain(1));
  /** Null in lite: instruments run dry — only the bass cutoff survives. */
  const padChorus = liteFx ? null : keep(new tone.Chorus({ frequency: 0.35, delayTime: 3.2, depth: 0.45, wet: 0 }));
  const padLfo = lazyLfo(padChorus);
  const padLiteLift = keep(new tone.Gain(liteFx && !lite?.nativeSynth ? PAD_LITE_LIFT : 1));
  chain('pad', padIn, pocketHp(POCKET_HZ.pad), ...[padChorus].filter(Boolean), padLiteLift, makeUp('pad'));

  const bassIn = keep(new tone.Gain(1));
  /** Subsonic guard before any drive — always on, both rigs. */
  const bassHp = keepNative(rawContext.createBiquadFilter());
  bassHp.type = 'highpass';
  bassHp.frequency.value = 55;
  bassHp.Q.value = 0.707;
  /** Parallel warm-exciter rig, full mode only: a waveshaper is nonlinear, so
   * its input stays at full level — driveIn is a binary starve gate, and the
   * dry/wet legs carry the loudness-stable mix at the filter input. The 55 Hz
   * highpass sits AFTER the shaper: it strips the asymmetric curve's DC and
   * sub-fold harmonics while leaving the input's own fundamental intact to
   * be distorted — the growl comes from an overdriven fundamental, not from
   * harmonics of nothing. */
  const driveIn = liteFx ? null : keep(new tone.Gain(0));
  const bassDrive = liteFx ? null : keep(new tone.WaveShaper(makeWarmCurve(0), 1024));
  if (bassDrive) bassDrive.oversample = '2x';
  const driveHp = liteFx ? null : keepNative(rawContext.createBiquadFilter());
  if (driveHp) {
    driveHp.type = 'highpass';
    driveHp.frequency.value = 55;
    driveHp.Q.value = 0.707;
  }
  const driveWet = liteFx ? null : keep(new tone.Gain(0));
  const driveDry = liteFx ? null : keep(new tone.Gain(1));
  /** Single-biquad LP; .frequency.rampTo drives the Cut slider. */
  const bassFilter = keep(new tone.BiquadFilter({ type: 'lowpass', frequency: 631, Q: 0.85 }));
  bassIn.connect(bassHp);
  bassHp.connect((driveDry ?? bassFilter).input);
  if (driveDry) driveDry.connect(bassFilter);
  if (bassDrive) {
    bassHp.connect(driveIn.input);
    driveIn.connect(bassDrive.input);
    bassDrive.connect(driveHp);
    driveHp.connect(driveWet.input);
    driveWet.connect(bassFilter);
  }
  /** Kick-duck seat for the low-end buses — see duckLowEnd below. */
  const bassDuck = keep(new tone.Gain(1));
  const bassMakeUp = makeUp('bass');
  bassFilter.connect(bassDuck);
  bassDuck.connect(bassMakeUp);
  finish('bass', bassMakeUp);

  /** True bypass for the drive shaper: at Dist 0 the wet leg already mixes
   * to zero, but the 2×-oversampled WaveShaper still bills every quantum on
   * silence. A waveshaper is memoryless, so once driveIn/driveWet have
   * ramped out (~60 ms) the disconnected node costs nothing — reconnect on
   * the next nonzero amount before the input ramp opens, so the toggle
   * never clicks. */
  let driveParked = false;
  let driveTimer = 0;
  const drivePark = (want) => {
    if (!bassDrive) return;
    if (want) {
      if (driveTimer) {
        clearTimeout(driveTimer);
        driveTimer = 0;
      }
      if (driveParked) {
        driveParked = false;
        bassDrive.connect(driveHp);
      }
      return;
    }
    if (driveParked || driveTimer) return;
    driveTimer = setTimeout(() => {
      driveTimer = 0;
      try {
        bassDrive.disconnect();
        driveParked = true;
      } catch {
        // Bus already disposed — the node is gone either way.
      }
    }, 80);
  };

  const organIn = keep(new tone.Gain(1));
  /** Null in lite: chorus is off by default — the organ keeps only its room send. */
  const organChorus = liteFx ? null : keep(new tone.Chorus({ frequency: 1.6, delayTime: 3.4, depth: 0.65, wet: 0 }));
  const organLfo = lazyLfo(organChorus);
  chain('organ', organIn, pocketHp(POCKET_HZ.organ), ...[organChorus].filter(Boolean), makeUp('organ'));

  const kalimbaIn = keep(new tone.Gain(1));
  /** Null in lite: the delay is off by default, so the node is skipped.
   * Parallel rig in full — a delay is linear, so its input gate can carry
   * the wet level itself; bypassing starves the loop and the tail rings
   * out on its own instead of getting cut by a crossfade. */
  const delayDry = liteFx ? null : keep(new tone.Gain(1));
  const delayIn = liteFx ? null : keep(new tone.Gain(0));
  const kalimbaDelay = liteFx ? null : keep(new tone.FeedbackDelay({ delayTime: 0.16, feedback: 0.22, wet: 1 }));
  const kalimbaHp = pocketHp(POCKET_HZ.kalimba);
  chain('kalimba', kalimbaIn, kalimbaHp, ...[delayDry].filter(Boolean), makeUp('kalimba'));
  if (kalimbaDelay) {
    kalimbaHp.connect(delayIn);
    delayIn.connect(kalimbaDelay);
    kalimbaDelay.connect(makeup.kalimba);
  }

  const synthIn = keep(new tone.Gain(1));
  const synthChorus = liteFx ? null : keep(new tone.Chorus({ frequency: 1.8, delayTime: 3.5, depth: 0.7, wet: 0 }));
  const synthLfo = lazyLfo(synthChorus);
  chain('synth', synthIn, pocketHp(POCKET_HZ.synth), ...[synthChorus].filter(Boolean), makeUp('synth'));

  /** The 808 runs dry: no waveshaper, no sends — its only "effect" is the
   * voice's own LP, so the chain is a plain input→makeup→audible path. */
  const eightIn = keep(new tone.Gain(1));
  const eightDuck = keep(new tone.Gain(1));
  chain('808', eightIn, eightDuck, makeUp('808'));

  /** Send taps sit after the audible gate: muting a voice also starves its
   * tail, and the send inherits level/makeup/darken like the dry path. */
  const send = (instrument, target) => {
    const gain = keep(new tone.Gain(0));
    voiceGains[instrument].connect(gain);
    gain.connect(target);
    return gain;
  };
  const padSend = liteFx ? null : send('pad', hallPark?.input ?? roomPark?.input);
  const organSend = liteFx ? null : send('organ', roomPark?.input);
  const kalimbaSend = liteFx ? null : send('kalimba', roomPark?.input);
  const synthSend = liteFx ? null : send('synth', roomPark?.input);
  if (hallPark) wireFeeder('pad', hallPark);
  if (roomPark) {
    wireFeeder('organ', roomPark);
    wireFeeder('kalimba', roomPark);
    wireFeeder('synth', roomPark);
  }
  /** Record the live send level so the feeder table knows whether this
   * instrument can drive its convolver at all. */
  const trackSend = (inst, gain) => {
    if (feeders[inst]) {
      feeders[inst].send = gain;
      evaluatePark(inst);
    }
  };

  /** Instrument-fx ids that route into the voice, not the bus graph —
   * TouchSynth registers a sink via bindVoiceParams below. */
  const voiceParamSinks = {};

  const apply = {
    '808': {
      cutoff: (amount) => voiceParamSinks['808']?.cutoff?.(amount),
      preset: (amount) => voiceParamSinks['808']?.preset?.(amount),
    },
    pad: {
      reverb: (amount) => {
        if (!padSend) return;
        const wet = blend([0, 0.34, 0.62], amount);
        const send = sendLevel(wet, 'reverb');
        padSend.gain.rampTo(send, 0.06);
        trackSend('pad', send);
      },
      chorus: (amount) => {
        if (!padChorus) return;
        const wet = blend([0, 0.28, 0.55], amount);
        wetNow.pad.chorus = wet;
        padLfo(wet > 0);
        padChorus.wet.rampTo(wet, 0.06);
        punch('pad');
      },
    },
    bass: {
      drive: (amount) => {
        if (!bassDrive) return;
        const d = clampFx(amount);
        bassDrive.curve = makeWarmCurve(d);
        driveIn.gain.rampTo(d > 0.001 ? 1 : 0, 0.015);
        // Wet is now full-scale, so a real blend is needed: dry dips to
        // 0.5 and wet saturates near 0.21 — the pair roughly holds RMS
        // while the slider crosses from warmth into growl.
        driveDry.gain.rampTo(1 - 0.5 * d, 0.05);
        driveWet.gain.rampTo((0.4 * d) / (1 + 0.9 * d), 0.05);
        drivePark(d > 0.001);
        // No makeupFromWets contribution: dry/wet gains already hold loudness.
        wetNow.bass.drive = 0;
        punch('bass');
      },
      cutoff: (amount) => bassFilter.frequency.rampTo(blend([3800, 780, 160], amount), 0.05),
    },
    organ: {
      chorus: (amount) => {
        if (!organChorus) return;
        const wet = blend([0, 0.4, 0.7], amount);
        wetNow.organ.chorus = wet;
        organLfo(wet > 0);
        organChorus.wet.rampTo(wet, 0.06);
        punch('organ');
      },
      room: (amount) => {
        if (!organSend) return;
        const wet = blend([0, 0.2, 0.42], amount);
        const send = sendLevel(wet, 'room');
        organSend.gain.rampTo(send, 0.06);
        trackSend('organ', send);
      },
    },
    kalimba: {
      delay: (amount) => {
        if (!kalimbaDelay) return;
        const wet = blend([0, 0.28, 0.5], amount);
        wetNow.kalimba.delay = wet;
        delayIn.gain.rampTo(Math.sin((wet * Math.PI) / 2), 0.05);
        delayDry.gain.rampTo(Math.cos((wet * Math.PI) / 2), 0.05);
        punch('kalimba');
      },
      reverb: (amount) => {
        if (!kalimbaSend) return;
        const wet = blend([0, 0.18, 0.4], amount);
        const send = sendLevel(wet, 'reverb');
        kalimbaSend.gain.rampTo(send, 0.05);
        trackSend('kalimba', send);
      },
    },
    synth: {
      room: (amount) => {
        if (!synthSend) return;
        const wet = blend([0, 0.28, 0.5], amount);
        const send = sendLevel(wet, 'room');
        synthSend.gain.rampTo(send, 0.06);
        trackSend('synth', send);
      },
      chorus: (amount) => {
        if (!synthChorus) return;
        const depth = blend([0.15, 0.55, 0.9], amount);
        if (typeof synthChorus.depth?.rampTo === 'function') synthChorus.depth.rampTo(depth, 0.06);
        else synthChorus.depth = depth;
        synthChorus.frequency.rampTo(blend([0.3, 1.6, 3.2], amount), 0.06);
        const wet = blend([0, 0.5, 0.85], amount);
        wetNow.synth.chorus = wet;
        synthLfo(wet > 0);
        synthChorus.wet.rampTo(wet, 0.06);
        punch('synth');
      },
    },
  };

  const inputs = { pad: padIn, bass: bassIn, organ: organIn, kalimba: kalimbaIn, synth: synthIn, '808': eightIn };
  const readiness = [roomReverb, hallReverb].filter(Boolean).map((reverb) => reverb.ready ?? Promise.resolve());

  /** Last requested amount per effect — a soft-lite park writes 0 to the
   * nodes without losing the user's settings for the way back to Full. */
  const lastFx = {};
  let dynLite = false;

  return {
    mix,
    inputs,
    ready: Promise.all(readiness),
    setEffect(instrument, id, value) {
      const amount = clampFx(value);
      (lastFx[instrument] ??= {})[id] = amount;
      // In soft lite the bass cutoff stays live — every other node keeps its
      // stored value but stays parked until the rig returns to Full. The
      // 808's cut/preset ride the voice itself — no nodes to park, always live.
      if (!dynLite || instrument === '808' || (instrument === 'bass' && id === 'cutoff')) {
        apply[instrument]?.[id]?.(amount);
      }
      return amount;
    },
    /** Soft lite: parks every send/wet/gated node through its own apply(0),
     * so wetNow, the makeup gains and the chorus LFOs all settle like a real
     * bypass. On the lean rig (liteFx) the nodes were never built — no-op. */
    setLite(on) {
      const next = Boolean(on);
      if (next === dynLite || liteFx) return dynLite;
      dynLite = next;
      padLiteLift.gain.rampTo(next ? PAD_LITE_LIFT : 1, 0.05);
      for (const [instrument, parts] of Object.entries(apply)) {
        for (const [id, fn] of Object.entries(parts)) {
          if (instrument === '808') continue;
          if (instrument === 'bass' && id === 'cutoff') continue;
          fn(next ? 0 : lastFx[instrument]?.[id] ?? 0);
        }
      }
      return dynLite;
    },
    /** Route an instrument's effect levels into voice parameters (808's Cut
     * and preset live on the oscillator, not on a bus node). The stored
     * values apply immediately so a late-binding synth picks up the state. */
    bindVoiceParams(instrument, handlers) {
      voiceParamSinks[instrument] = handlers;
      for (const [id, fn] of Object.entries(handlers)) {
        const stored = lastFx[instrument]?.[id] ?? defaultFxState()[instrument]?.[id];
        if (stored !== undefined) fn(stored);
      }
    },
    setLevel(instrument, value) {
      const amount = clampFx(value);
      inputs[instrument]?.gain.rampTo(amount, 0.04);
      return amount;
    },
    setAudible(instrument, audible) {
      voiceGains[instrument]?.gain.rampTo(audible ? 1 : 0, 0.03);
    },
    /** ~3 dB, ~50 ms dip on the two low-end buses, scheduled at the kick's
     * own transport time so the dip lands on the transient. Called from
     * DrumMachine.onKick (live host and offline export alike). */
    duckLowEnd(time) {
      const when = Math.max(0, Number.isFinite(time) ? time : tone.now());
      for (const node of [eightDuck, bassDuck]) {
        const param = node.gain;
        if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(when);
        else {
          param.cancelScheduledValues(when);
          param.setValueAtTime(param.value, when);
        }
        param.linearRampToValueAtTime(DUCK_DIP, when + DUCK_ATTACK_S);
        param.linearRampToValueAtTime(1, when + DUCK_ATTACK_S + DUCK_RELEASE_S);
      }
    },
    /**
     * Voice-activity feed for convolver parking — TouchSynth reports when an
     * instrument gains its first held voice (wake instantly, before the
     * attack's audible ramp) and when its last held voice is released
     * (`releaseSec` = that pool's tail, so the park waits it + the IR out).
     * No-ops on the lean rig where the convolvers were never built.
     */
    noteInstrumentActive(instrument) {
      const f = feeders[instrument];
      if (!f) return;
      f.live = true;
      evaluatePark(instrument);
    },
    noteInstrumentIdle(instrument, releaseSec = 0) {
      const f = feeders[instrument];
      if (!f) return;
      f.live = false;
      f.releaseSec = releaseSec;
      evaluatePark(instrument);
    },
    /** Live levels the soft-lite park drives to 0 — the verify probe reads
     * these to prove lite is audible, not just a UI badge. */
    liteProbe() {
      return {
        padSend: padSend?.gain.value ?? null,
        organSend: organSend?.gain.value ?? null,
        kalimbaSend: kalimbaSend?.gain.value ?? null,
        synthSend: synthSend?.gain.value ?? null,
        padChorusWet: padChorus?.wet.value ?? null,
        organChorusWet: organChorus?.wet.value ?? null,
        synthChorusWet: synthChorus?.wet.value ?? null,
        delayIn: delayIn?.gain.value ?? null,
        driveIn: driveIn?.gain.value ?? null,
      };
    },
    dispose() {
      for (const rig of parks) rig.clearTimers();
      if (driveTimer) clearTimeout(driveTimer);
      for (const node of nodes) node.dispose?.();
      mix.dispose();
    },
  };
}

/**
 * Drum chain: highshelf, cutoff. Not wired to the synth. The waveshaper is
 * gone from both rigs — a fixed highshelf stands in for the drive's
 * harmonics and the makeup keeps its old drive wet (0.4) baked in, so the
 * kit keeps the brightness and level the distortion gave. The room
 * convolver is gone too — the kit was the cheapest consumer of a whole
 * convolver, so its default wet (0.17) is folded into the same makeup and
 * old snapshots that still send `room` no-op through `apply[id]?.()`.
 */
export function createDrumBus(tone, lite) {
  const input = new tone.Gain(1);
  const output = new tone.Gain(1);
  const audible = new tone.Gain(1);
  const makeup = new tone.Gain(1);
  /** Cheap brightness to replace the drive's added harmonics. */
  const air = new tone.Filter({ type: 'highshelf', frequency: 3000, gain: 1.5 });
  const filter = new tone.Filter({ type: 'lowpass', frequency: 14000, Q: 0.5, rolloff: -12 });
  /** Drive wet 0.4 and room wet 0.17 baked at their old defaults — the
   * nodes are gone but their level compensation stays in the makeup math.
   * 0.93 trims the baked lift to the measured level of the old clipped path
   * (scripts/balance/drum-lite-check.mjs). */
  input.connect(air);
  air.connect(filter);
  filter.connect(makeup);
  makeup.connect(audible);
  audible.connect(output);
  makeup.gain.value = makeupFromWets({ drive: 0.4, room: 0.17 }) * 0.9;
  const apply = {
    cutoff: (amount) => {
      filter.frequency.rampTo(blend([14000, 4200, 900], amount), 0.05);
    },
  };
  return {
    input,
    output,
    ready: Promise.resolve(),
    setEffect(id, value) {
      const amount = clampFx(value);
      apply[id]?.(amount);
      return amount;
    },
    setAudible(heard) {
      audible.gain.rampTo(heard ? 1 : 0, 0.03);
    },
    dispose() {
      for (const node of [air, filter, makeup, audible, input, output]) node?.dispose?.();
    },
  };
}

const REPEAT_BEATS = { '4n': 1, '8n': 0.5, '16n': 0.25, '32n': 0.125 };
/** Stutter divisions, coarse → dense. The FX pad maps these to X zones. */
export const REPEAT_ORDER = ['4n', '8n', '16n', '32n'];
/** FX pad X zones, left → right: a filter-only lane, then the stutter divisions. */
export const FX_PAD_DIVISIONS = [null, ...REPEAT_ORDER];
/** Dual-axis FX pad modes. 'roll' = stutter × bipolar filter, 'grit' = crush ×
 * resonant sweep, 'dub' = tempo-synced delay send × bipolar filter. */
export const FX_MODES = ['roll', 'grit', 'dub'];
/** Dub-mode X zones: off, 1/4, 1/8, dotted 3/16 ('8n.'), 1/16. */
export const FX_DUB_DIVISIONS = [null, '4n', '8n', '8n.', '16n'];
const DUB_BEATS = { '4n': 1, '8n': 0.5, '8n.': 0.75, '16n': 0.25 };
/** Dub send ceiling + feedback cap (spec: feedback < 0.68 — 0.62 keeps a tail
 * that decays musically without ever running away). */
const DUB_SEND = 0.85;
const DUB_FEEDBACK = 0.62;
const CUTOFF_OPEN_HZ = 14000;
const CUTOFF_DARK_HZ = 180;
const HIPASS_OPEN_HZ = 24;
const HIPASS_THIN_HZ = 4000;
/** Narrow bandpass makeup. 8-bit is not lifted. Was 2.8; 4.8 sits closer to the dry bus. */
const WAH_LIFT = 4.8;

/**
 * Smooth a live-interactive param with no lookAhead lag. `tone.now()`-
 * anchored ramps (rampTo without a startTime) schedule at currentTime +
 * lookAhead — +30 ms full / +60 ms lite on every call. Anchoring at
 * `tone.immediate()` schedules on the render thread's clock instead, and
 * cancelAndHoldAtTime keeps the mid-ramp value so 80 Hz pad frames don't
 * zipper. Safe in OfflineAudioContext (immediate() === currentTime there).
 */
export function smoothImmediate(tone, param, value, tau = 0.006) {
  const now = tone.immediate();
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(now);
  } else {
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
  }
  param.setTargetAtTime(value, now, Math.max(0.001, tau));
  return now;
}

/** Lowpass frequency for a master cutoff amount. Amount 0 bypasses the filter instead. */
export function masterCutoffHz(amount) {
  const value = clampFx(amount);
  return CUTOFF_OPEN_HZ * Math.pow(CUTOFF_DARK_HZ / CUTOFF_OPEN_HZ, value);
}

/** Highpass frequency for a master hipass amount. Amount 0 bypasses the filter instead. */
export function masterHipassHz(amount) {
  const value = clampFx(amount);
  return HIPASS_OPEN_HZ * Math.pow(HIPASS_THIN_HZ / HIPASS_OPEN_HZ, value);
}

/**
 * Master inserts after the instrument mix and before the limiter.
 * Signal order: beat-repeat stutter, then the cutoff stage, then 8-bit, then wah.
 * The repeat is not part of a loop. The slice is a delay line, not a frame loop
 * and not an AudioWorklet. Hold replaces the live bus at full level.
 * The cutoff stage is bipolar: lowpass (cut highs) and highpass (cut lows)
 * share one dry/wet gate and are never wet at once — the FX pad picks one by
 * which side of the Y middle the finger sits on. Both at 0 is a true bypass.
 * 8-bit stays at unity. Wah gets makeup because the bandpass would otherwise
 * duck the bus. Lite (`reducedFx`) ends the chain at the cutoff stage — the
 * waveshaper and the bandpass are never built, and 8-bit/Wah controls are
 * hidden on both host and guests.
 */
export function createMasterFx(tone, bpm = 96, lite = null) {
  const liteFx = Boolean(lite?.reducedFx);
  const input = new tone.Gain(1);
  const output = new tone.Gain(1);
  const live = new tone.Gain(1);
  const post = new tone.Gain(1);
  const rawContext = tone.getContext().rawContext;
  /** One render quantum in seconds — the feedback-loop traversal penalty a
   * locked-roll delay line pays. Subtracting it from the tap keeps the loop
   * period sample-exact (probe: drift 0 µs at 48 k/24 k, quantum 128/256). */
  const quantumSec = (rawContext.renderQuantumSize || 128) / rawContext.sampleRate;
  /**
   * Dual-bank locked roll. Each bank is a self-feedback delay line that is
   * always recording while muted (`grab = 1`), so an engaged bank already
   * holds the last `slice` of live audio — the repeat sounds instantly at
   * hold instead of deferring onset by a full slice the way the old
   * single-line forward-capture did.
   * Invariants (all probe-verified):
   *  - Both taps stay > 0 at all times: a zero-delay feedback cycle runs
   *    away in Chrome's cyclic-SCC renderer (~1e18 in one quantum).
   *  - `delayTime` is written only on a bank whose `out` AND `fb` are
   *    settled at 0, and only while NO bank is sounding — a tap write
   *    inside the shared cyclic render pass leaks a one-quantum tick
   *    through the sibling's output. Switches route through a full dip.
   */
  const makeBank = () => {
    const grab = new tone.Gain(1);
    const delay = new tone.Delay({ delayTime: 0.001, maxDelay: 2 });
    const fb = new tone.Gain(0);
    const out = new tone.Gain(0);
    input.connect(grab);
    grab.connect(delay);
    delay.connect(fb);
    fb.connect(delay);
    delay.connect(out);
    out.connect(post);
    return { grab, delay, fb, out, armedAt: rawContext.currentTime };
  };
  /** Delay lines bill the render thread every quantum just by existing —
   * an idle session never touches the FX pad, so both banks materialize on
   * the first FX gesture (mode tap, filter touch, division pick, hold)
   * instead of at startAudio. A first-ever instant hold loops only the ms
   * it managed to record — after that the standby bank records ahead. */
  let bankA = null;
  let bankB = null;
  const ensureBanks = () => {
    bankA ??= makeBank();
    bankB ??= makeBank();
  };

  const cutDry = new tone.Gain(1);
  const cutWet = new tone.Gain(0);
  /** Each DSP node sits behind a silent input gate while its effect is off —
   * a zeroed Gain output flags the block as silent, and the kernels that
   * honor that flag (filters, the waveshaper) early-out for ~free instead
   * of churning zeros through 128 samples of math. */
  const cutoffIn = new tone.Gain(0);
  const cutoff = new tone.Filter({ type: 'lowpass', frequency: CUTOFF_OPEN_HZ, Q: 0.7, rolloff: -24 });
  const hipassIn = new tone.Gain(0);
  const hpWet = new tone.Gain(0);
  const hipass = new tone.Filter({ type: 'highpass', frequency: HIPASS_OPEN_HZ, Q: 0.7, rolloff: -24 });
  let cutAmount = 0;
  let hpAmount = 0;
  /** Null in lite: the 8-bit and wah inserts do not exist there. */
  const crushDry = liteFx ? null : new tone.Gain(1);
  const crushWet = liteFx ? null : new tone.Gain(0);
  const crushIn = liteFx ? null : new tone.Gain(0);
  const crusher = liteFx ? null : new tone.WaveShaper((value) => value, 2048);
  const wahDry = liteFx ? null : new tone.Gain(1);
  const wahWet = liteFx ? null : new tone.Gain(0);
  const wahIn = liteFx ? null : new tone.Gain(0);
  const wahLift = liteFx ? null : new tone.Gain(WAH_LIFT);
  const wah = liteFx ? null : new tone.Filter({ type: 'bandpass', frequency: 800, Q: 5, rolloff: -12 });
  /**
   * Dub delay (Full only) — plain native nodes, no Tone wrapper: a gated send
   * into a delay line whose feedback passes a 250 Hz high-pass so the tail
   * thins instead of mudding out. Wet stays open while engaged so releasing
   * the send lets the recirculating tail decay naturally (no click).
   */
  const dubIn = liteFx ? null : rawContext.createGain();
  const dubDelay = liteFx ? null : rawContext.createDelay(2);
  const dubHp = liteFx ? null : rawContext.createBiquadFilter();
  const dubFb = liteFx ? null : rawContext.createGain();
  const dubWet = liteFx ? null : rawContext.createGain();
  let dubSendAmt = 0;
  if (!liteFx) {
    dubIn.gain.value = 0;
    dubDelay.delayTime.value = (60 / bpm) * 0.5;
    dubHp.type = 'highpass';
    dubHp.frequency.value = 250;
    dubHp.Q.value = 0.7;
    dubFb.gain.value = DUB_FEEDBACK;
    dubWet.gain.value = 0;
    dubIn.connect(dubDelay);
    dubDelay.connect(dubHp);
    dubHp.connect(dubFb);
    dubFb.connect(dubDelay);
    dubDelay.connect(dubWet);
    dubWet.connect(output.input ?? output);
  }
  /** Crusher curve cache — applyMasterFx re-enters setCrush on every patch. */
  let crushGrit = -1;
  /** Stored wah amount — setWah had no live state worth keeping until lite. */
  let wahAmt = 0;
  /** Soft lite: crusher and wah park behind their silence gates while the
   * stutter and the bipolar filter keep running. */
  let dynLite = false;
  /** Active dual-axis pad mode ('roll' | 'grit' | 'dub'). */
  let fxMode = 'roll';
  /** Last ramped state per dry/wet gate — a 30 Hz FX-pad move must not re-arm
   * a ramp on a leg already where it should be; initial states match the
   * Gain constructor values above. */
  const gateOn = {
    cutWet: false, cutDry: true, hpWet: false, cutIn: false, hpIn: false,
    crushWet: false, crushDry: true, crushIn: false,
    wahWet: false, wahDry: true, wahIn: false,
  };
  const gate = (node, key, on) => {
    if (gateOn[key] === on) return;
    gateOn[key] = on;
    const now = tone.immediate();
    node.gain.cancelScheduledValues(now);
    node.gain.setValueAtTime(node.gain.value, now);
    node.gain.linearRampToValueAtTime(on ? 1 : 0, now + 0.012);
  };

  input.connect(live);
  live.connect(post);
  post.connect(cutDry);
  post.connect(cutoffIn);
  cutoffIn.connect(cutoff);
  cutoff.connect(cutWet);
  post.connect(hipassIn);
  hipassIn.connect(hipass);
  hipass.connect(hpWet);
  if (liteFx) {
    cutDry.connect(output);
    cutWet.connect(output);
    hpWet.connect(output);
  } else {
    cutDry.connect(crushDry);
    cutWet.connect(crushDry);
    hpWet.connect(crushDry);
    cutDry.connect(crushIn);
    cutWet.connect(crushIn);
    hpWet.connect(crushIn);
    crushIn.connect(crusher);
    crusher.connect(crushWet);
    crushDry.connect(wahDry);
    crushWet.connect(wahDry);
    crushDry.connect(wahIn);
    crushWet.connect(wahIn);
    wahIn.connect(wah);
    wah.connect(wahLift);
    wahLift.connect(wahWet);
    wahDry.connect(output);
    wahWet.connect(output);
    // The dub send taps the fully-processed bus so filtered/gritted audio echoes.
    wahDry.connect(dubIn);
    wahWet.connect(dubIn);
  }

  let tempo = bpm;
  let division = '16n';
  let held = false;
  /** The bank currently sounding; null while idle. */
  let active = null;

  const sliceLength = () => {
    const beats = REPEAT_BEATS[division] ?? 0.25;
    return Math.min(1.9, Math.max(0.03, (60 / tempo) * beats));
  };

  /** Slice a bank can actually repeat — its delay line only holds audio
   * recorded since `armedAt`; engaging earlier than one slice into a fill
   * clamps to the filled span so the roll never wraps through dead air. */
  const fillSlice = (bank, now) => {
    const filled = Math.max(0.02, now - bank.armedAt);
    return Math.min(sliceLength(), filled);
  };

  /** Anchor for the ramps below: cancelAndHoldAtTime keeps the mid-flight
   * value (a stale `.value` read would snap); the fallback restarts from the
   * last set value, which is still sample-accurate once settled. */
  const hold = (param, at) => {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(at);
    } else {
      param.cancelScheduledValues(at);
      param.setValueAtTime(param.value, at);
    }
  };

  /** Retap a muted bank. Delay lines on the feedback path subtract one
   * render quantum of traversal latency, so the tap sits one quantum short
   * of the slice and the loop period stays sample-exact. Only safe while
   * the bank's out AND fb are settled at 0 — see the makeBank comment. */
  const armBank = (bank, seconds, at) => {
    const tap = Math.max(0.001, seconds - quantumSec);
    bank.delay.delayTime.cancelScheduledValues(at);
    bank.delay.delayTime.setValueAtTime(tap, at);
  };

  /** Reopen a bank's record gate once it is fully muted. `armedAt` stamps
   * the scheduled time so the next fillSlice() knows how much it holds. */
  const rearmRecording = (bank, at) => {
    bank.grab.gain.cancelScheduledValues(at);
    bank.grab.gain.setValueAtTime(1, at);
    bank.armedAt = at;
  };

  /** Idle retap: both banks are silent, so both taps re-seat to the current
   * slice — engage and the first switch then never touch a sounding bank.
   * Lazy banks: nothing to retap until the first FX gesture builds them. */
  const rearmIdle = (now) => {
    if (!bankA || !bankB) return;
    const slice = sliceLength();
    for (const bank of [bankA, bankB]) armBank(bank, slice, now);
  };

  const engage = () => {
    ensureBanks();
    const now = tone.immediate();
    try {
      // A bank re-engaged within one slice of its own release only holds the
      // few ms recorded since rearmRecording() — the roll would loop a ~50 ms
      // metallic buzz (probe: 48 ms period on a 125 ms slice). The standby
      // bank kept recording contiguous live input through the hold, so the
      // warmest bank always wins.
      const bank = active || (fillSlice(bankA, now) >= fillSlice(bankB, now) ? bankA : bankB);
      armBank(bank, fillSlice(bank, now), now);
      bank.grab.gain.cancelScheduledValues(now);
      bank.grab.gain.setValueAtTime(1, now);
      bank.grab.gain.linearRampToValueAtTime(0, now + 0.004);
      bank.fb.gain.cancelScheduledValues(now);
      bank.fb.gain.setValueAtTime(0, now);
      bank.fb.gain.linearRampToValueAtTime(1, now + 0.004);
      hold(live.gain, now);
      hold(bank.out.gain, now);
      live.gain.linearRampToValueAtTime(0, now + 0.005);
      bank.out.gain.linearRampToValueAtTime(1, now + 0.005);
      active = bank;
      held = true;
    } catch (error) {
      console.error(error);
      release();
    }
  };

  /** Division or BPM change while held: the roll dips through silence
   * (~11 ms) so the standby tap is written while no bank is sounding —
   * overlapping the swap would leak the tap write as a one-quantum tick
   * through the outgoing line (probe: ~7× spike; dip-swap: seam ≤ 1.5). */
  const switchBank = () => {
    const now = tone.immediate();
    const from = active;
    const to = from === bankA ? bankB : bankA;
    const half = 0.0055;
    hold(from.out.gain, now);
    hold(from.fb.gain, now);
    from.out.gain.linearRampToValueAtTime(0, now + half);
    from.fb.gain.linearRampToValueAtTime(0, now + half);
    const tArm = now + half + 0.0005;
    armBank(to, fillSlice(to, now), tArm);
    to.grab.gain.cancelScheduledValues(tArm);
    to.grab.gain.setValueAtTime(0, tArm);
    to.fb.gain.setValueAtTime(0, tArm);
    to.fb.gain.linearRampToValueAtTime(1, tArm + 0.004);
    to.out.gain.setValueAtTime(0, tArm);
    to.out.gain.linearRampToValueAtTime(1, tArm + 0.005);
    rearmRecording(from, tArm + 0.005);
    active = to;
  };

  const release = () => {
    const now = tone.immediate();
    held = false;
    const bank = active;
    if (bank) {
      /** 12 ms: 5 ms measured a 22× seam click on the loop→live handoff,
       * 10–15 ms lands below audibility (probe ratio 0.6). */
      hold(bank.fb.gain, now);
      hold(bank.out.gain, now);
      hold(live.gain, now);
      bank.fb.gain.linearRampToValueAtTime(0, now + 0.006);
      bank.out.gain.linearRampToValueAtTime(0, now + 0.012);
      live.gain.linearRampToValueAtTime(1, now + 0.012);
      rearmRecording(bank, now + 0.013);
    } else {
      hold(live.gain, now);
      live.gain.linearRampToValueAtTime(1, now + 0.012);
    }
    active = null;
  };

  return {
    input,
    output,
    setBpm(next) {
      tempo = Math.min(200, Math.max(40, Number(next) || tempo));
      if (held) switchBank();
      else rearmIdle(tone.immediate());
    },
    setDivision(next) {
      const name = REPEAT_ORDER.includes(next) ? next : REPEAT_ORDER[Math.round(Number(next))] || '16n';
      division = REPEAT_ORDER.includes(name) ? name : '16n';
      ensureBanks();
      if (held) switchBank();
      else rearmIdle(tone.immediate());
      return division;
    },
    /** Hold plays back the slice that is sounding now at full level until release. */
    setHold(next) {
      if (next && !held) engage();
      else if (!next && held) release();
      return held;
    },
    holding() {
      return held;
    },
    sliceSeconds() {
      return sliceLength();
    },
    liveGain() {
      return live.gain.value;
    },
    repeatGain() {
      return active?.out.gain.value ?? 0;
    },
    /** 0 bypasses the lowpass. Higher amounts close it from bright to dark. */
    setCutoff(amount) {
      ensureBanks();
      const value = clampFx(amount);
      cutAmount = value;
      if (value < 0.001) {
        gate(cutWet, 'cutWet', false);
        gate(cutoffIn, 'cutIn', false);
        gate(cutDry, 'cutDry', hpAmount <= 0);
        return 0;
      }
      smoothImmediate(tone, cutoff.frequency, masterCutoffHz(value), liteFx ? 0.008 : 0.006);
      gate(cutoffIn, 'cutIn', true);
      gate(cutWet, 'cutWet', true);
      gate(cutDry, 'cutDry', false);
      return value;
    },
    /** 0 bypasses the highpass. Higher amounts thin the lows out. */
    setHipass(amount) {
      ensureBanks();
      const value = clampFx(amount);
      hpAmount = value;
      if (value < 0.001) {
        gate(hpWet, 'hpWet', false);
        gate(hipassIn, 'hpIn', false);
        gate(cutDry, 'cutDry', cutAmount <= 0);
        return 0;
      }
      smoothImmediate(tone, hipass.frequency, masterHipassHz(value), liteFx ? 0.008 : 0.006);
      gate(hipassIn, 'hpIn', true);
      gate(hpWet, 'hpWet', true);
      gate(cutDry, 'cutDry', false);
      return value;
    },
    setCrush(amount) {
      if (!crusher) return 0;
      const grit = clampFx(amount);
      if (grit !== crushGrit) {
        crushGrit = grit;
        const bits = grit < 0.001 ? 16 : Math.round(12 - grit * 9);
        const steps = 2 ** bits;
        const length = 2048;
        const curve = new Float32Array(length);
        for (let i = 0; i < length; i += 1) {
          const x = (i / (length - 1)) * 2 - 1;
          curve[i] = Math.round(x * steps) / steps;
        }
        crusher.curve = curve;
      }
      const engaged = !dynLite && grit >= 0.001;
      gate(crushIn, 'crushIn', engaged);
      gate(crushWet, 'crushWet', engaged);
      gate(crushDry, 'crushDry', !engaged);
      return grit;
    },
    setWah(amount) {
      if (!wah) return 0;
      const value = clampFx(amount);
      wahAmt = value;
      const engaged = !dynLite && value >= 0.001;
      if (engaged) smoothImmediate(tone, wah.frequency, 160 * Math.pow(2400 / 160, value), 0.008);
      gate(wahIn, 'wahIn', engaged);
      gate(wahWet, 'wahWet', engaged);
      gate(wahDry, 'wahDry', !engaged);
      return engaged ? value : 0;
    },
    /** Bipolar pad sweep, -1..1: up sweeps toward bright, down toward dark.
     * Continuous through the geometric middle (~620 Hz) at the deadband edge. */
    setWahSweep(bipolar) {
      if (!wah) return 0;
      const value = Math.max(-1, Math.min(1, Number(bipolar) || 0));
      wahAmt = Math.abs(value);
      const engaged = !dynLite && wahAmt >= 0.001;
      if (engaged) {
        const mid = Math.sqrt(160 * 2400);
        smoothImmediate(tone, wah.frequency, mid * Math.pow((value > 0 ? 2400 : 160) / mid, wahAmt), 0.008);
      }
      gate(wahIn, 'wahIn', engaged);
      gate(wahWet, 'wahWet', engaged);
      gate(wahDry, 'wahDry', !engaged);
      return engaged ? value : 0;
    },
    /** Dub send 0..1: gates new input into the delay line; the wet tap stays
     * open so the recirculating tail decays on its own after release. */
    setDub(amount) {
      if (!dubIn) return 0;
      const value = clampFx(amount);
      dubSendAmt = value;
      smoothImmediate(tone, dubIn.gain, value * DUB_SEND, 0.05);
      if (value >= 0.001) smoothImmediate(tone, dubWet.gain, 1, 0.05);
      return value;
    },
    /** Tempo-synced dub delay time ('4n' | '8n' | '8n.' | '16n'); unknown ids
     * are ignored so a stale division never wedges the delay. */
    setDubDivision(division) {
      if (!dubDelay) return null;
      const beats = DUB_BEATS[division];
      if (!beats) return null;
      smoothImmediate(tone, dubDelay.delayTime, (60 / bpm) * beats, 0.02);
      return division;
    },
    /** FX pad mode: 'roll' (stutter×filter), 'grit' (crush×wah), 'dub'
     * (delay-send×filter). Switching resets the previous mode's momentaries
     * first so a held stutter or a parked send can't leak across modes. */
    setMode(next) {
      const name = FX_MODES.includes(next) ? next : 'roll';
      if (name === fxMode) return fxMode;
      fxMode = name;
      ensureBanks();
      if (held) release();
      this.setCrush(0);
      this.setWah(0);
      this.setDub(0);
      return fxMode;
    },
    mode() {
      return fxMode;
    },
    /** Soft lite: bypasses 8-bit and wah through their silence gates — the
     * stored amounts survive, so the return to Full restores them exactly. */
    setLite(on) {
      const next = Boolean(on);
      if (next === dynLite || liteFx) return dynLite;
      dynLite = next;
      this.setCrush(crushGrit < 0 ? 0 : crushGrit);
      this.setWah(wahAmt);
      this.setDub(dynLite ? 0 : dubSendAmt);
      return dynLite;
    },
    /** Live gate levels for the verify probe — 8-bit/wah park behind these. */
    liteProbe() {
      return {
        crushIn: crushIn?.gain.value ?? null,
        crushWet: crushWet?.gain.value ?? null,
        wahIn: wahIn?.gain.value ?? null,
        wahWet: wahWet?.gain.value ?? null,
      };
    },
    dispose() {
      release();
      for (const bank of [bankA, bankB]) {
        for (const part of [bank?.grab, bank?.delay, bank?.fb, bank?.out]) part?.dispose?.();
      }
      for (const node of [input, output, live, post, cutDry, cutWet, cutoffIn, cutoff, hipassIn, hpWet, hipass, crushDry, crushWet, crushIn, crusher, wahDry, wahWet, wahIn, wahLift, wah]) {
        node?.dispose?.();
      }
      for (const node of [dubIn, dubDelay, dubHp, dubFb, dubWet]) node?.disconnect?.();
    },
  };
}
