# research-v2 · 03 — Bass sound DSP: voice → instrument bus → master

> Pairs with `09-bass-demo.wav` — a 20.3 s offline render through the
> REAL chain (no re-implementation): `Tone.Offline` drove
> `createInstrumentBus` + `createMasterFx` + the engine's
> Gain(0.78) → Compressor → Limiter(-2) tail. The line was produced by the
> shipped `generateBassLine` (C·major, 32 steps @ 120 BPM) so the demo is
> exactly what the Auto button writes.

## Render recipe

Five 3.9 s segments, 0.2 s gaps, same 32-step line each time:

| seg | window | chain variant |
|---|---|---|
| A | 0.0-3.9 s | defaults — drive 0, cutoff 0.62, level 0.8 |
| B | 4.1-8.0 s | drive → 0.5 (wet gate 50 %) |
| C | 8.2-12.1 s | cutoff → 0 (8000 Hz — the OPEN end; amount 1 would be 280 Hz dark) |
| D | 12.3-16.2 s | `setLite(true)` — drive parked, cutoff survives |
| E | 16.4-20.3 s | bass + pad chords + Break drum grid @ level defaults |

Generated line (steps): `0:C1·4, 4:C1·4, 8:F1·2, 10:C1·2, 12:C1·4, 16:G1·4,
20:G1·4, 24:C2·2, 26:G1·2, 28:G1·4` — roots on the F/G bar boundaries,
fifths between anchors, one octave pop at the last bar.

## `src/audio/synth.js` — the bass voice

Velocity ladders + home octave (bass = C1) (synth.js:26-36, 60-78):

```js
const MODE_VELOCITY = {
  pad: { chords: 0.57, single: 1.18 },
  kalimba: { single: 1.3 },
  organ: { chords: 0.7 },
};
```

```js
export const DEFAULT_OCTAVE = 3;

export function defaultOctaves() {
  return {
    pad: DEFAULT_OCTAVE + 1,
    bass: DEFAULT_OCTAVE - 2,
    organ: DEFAULT_OCTAVE,
    kalimba: DEFAULT_OCTAVE + 1,
    synth: DEFAULT_OCTAVE + 1,
  };
}

export function instrumentHomeMidi(root, octave) {
  const name = NOTE_NAMES.includes(root) ? root : 'C';
  const register = Math.min(6, Math.max(1, Math.round(Number(octave)) || DEFAULT_OCTAVE));
  return noteNameToMidi(name, register);
}
```

`bassResumeId` — the mono-legato retrigger id (synth.js:465-491):

```js
const CHOKE_RELEASE = 0.04;
const BASS_END_SLACK = 0.02;

export function bassResumeId(notes, now) {
  let bestId = null;
  let bestUntil = -Infinity;
  let bestSeq = -1;
  const cutoff = (Number.isFinite(Number(now)) ? Number(now) : 0) + BASS_END_SLACK;
  for (const note of notes) {
    const until = note?.until;
    if (!(until > cutoff)) continue;
    const seq = note.seq ?? 0;
    if (until > bestUntil || (until === bestUntil && seq >= bestSeq)) {
      bestId = note.id;
      bestUntil = until;
      bestSeq = seq;
    }
  }
  return bestId;
}
```

`createMonoVoice` — the shared mono wrapper (synth.js:536-580):

```js
function createMonoVoice(tone, options, destination) {
  const synth = new tone.Synth(options).connect(destination);
  let on = false;
  let lastAttack = 0;
  return {
    kind: 'mono',
    trigger(frequencies, time, velocity) {
      const when = floorTime(tone, time, synth);
      const frequency = frequencies.find((value) => value > 0);
      if (!(frequency > 0)) return;
      lastAttack = Math.max(when, lastAttack + 0.0001);
      synth.triggerAttack(frequency, lastAttack, velocity);
      on = true;
    },
    release(_frequencies, time) {
      if (!on) return;
      const at = Math.max(floorTime(tone, time, synth), lastAttack + 0.0005);
      synth.triggerRelease(at);
      synth.oscillator.restart(at);
      on = false;
    },
    silence() {
      if (!on) return;
      try {
        const at = Math.max(tone.now(), lastAttack + 0.0005);
        synth.triggerRelease(at);
        synth.oscillator.restart(at);
      } catch {
      }
      on = false;
    },
    warmUp() {},
    dispose() {
      synth.dispose();
    },
  };
}
```

The bass voice in the TouchSynth constructor — `fatsawtooth ×2`,
spread 12, portamento 10 ms, −1 dB (synth.js:750-785):

```js
    const poly = lite?.lowPolyphony
      ? { pad: 8, organ: 8, kalimba: 5, synth: 6 }
      : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
    const fat = lite?.singleFat ? 1 : 0;
    const padRelease = lite?.shortTails ? 1.4 : 2.2;
    this.#voices = {
      pad: createPooledVoice(
        this.#tone,
        this.#tone.Synth,
        {
          oscillator: { type: 'fatsine', count: fat || 3, spread: 12 },
          envelope: { attack: 0.42, decay: 0.5, sustain: 0.72, release: padRelease },
          volume: -4,
        },
        inputs.pad,
        poly.pad,
      ),
      bass: createMonoVoice(
        this.#tone,
        {
          oscillator: { type: 'fatsawtooth', count: fat || 2, spread: 12 },
          envelope: { attack: 0.01, decay: 0.18, sustain: 0.75, release: 0.28 },
          portamento: 0.01,
          volume: -1,
        },
        inputs.bass,
      ),
      organ: createPooledVoice(
        this.#tone,
        this.#tone.Synth,
        {
```

Velocity + the bass take/fallback machinery — `#bassTake` rides a live
mono take, `#bassFallback` re-fires on release when the take was parked
(synth.js:934-986):

```js
  #velocity(gesture, y) {
    const mode = gesture.mode === 'chords' ? 'chords' : 'single';
    const shape = MODE_VELOCITY[gesture.instrument]?.[mode] ?? 1;
    const base = gesture.mode === 'chords' ? 0.82 : 0.35 + clamp01(y) * 0.55;
    return Math.min(1, base * shape);
  }

  warmUp() {
    for (const voice of Object.values(this.#voices)) voice.warmUp();
    return Object.keys(this.#voices).length;
  }

  #isChord(gesture) {
    return gesture?.mode === 'chords' && gesture.instrument !== 'bass' && gesture.frequencies?.length > 1;
  }

  #bassList() {
    const notes = [];
    for (const [id, note] of this.#bassNotes) notes.push({ id, ...note });
    return notes;
  }

  #bassTake(id, frequencies, velocity, until, when) {
    this.#bassSerial += 1;
    const end = Number.isFinite(Number(until)) ? Number(until) : Infinity;
    this.#bassNotes.set(id, { frequencies, velocity, until: end, seq: this.#bassSerial });
    this.#bassLead = id;
    this.#voices.bass.trigger(frequencies, when, velocity);
  }

  #bassFallback(when) {
    const nextId = bassResumeId(this.#bassList(), when);
    if (!nextId) {
      this.#bassLead = null;
      this.#voices.bass.release([], when);
      return;
    }
    const note = this.#bassNotes.get(nextId);
    this.#bassLead = nextId;
    this.#voices.bass.trigger(note.frequencies, when, note.velocity);
  }

```

`attack()` — chord choke vs the dedicated bass branch (synth.js:1010-1048):

```js
  attack(touch = {}) {
    const id = touch.id ?? 'default';
    const when = touch.time ?? this.#tone.now();
    const gesture = this.#resolve(touch);
    const voice = this.#voices[gesture.instrument];
    if (touch.chordGroup || this.#isChord(gesture)) {
      const group = touch.chordGroup || id;
      if (!touch.chordGroup) this.#chokeOthers(gesture.instrument, group, when);
      const mine = this.#active.get(id);
      if (mine?.chordGroup) this.#chokeVoice(id, when);
      else if (mine) this.release(id, when);
      this.#chopped.delete(id);
      voice.trigger(gesture.frequencies, when, this.#velocity(gesture, touch.y), { id });
      this.#active.set(id, {
        instrument: gesture.instrument,
        frequencies: gesture.frequencies,
        midis: gesture.soundingMidis,
        rootMidi: gesture.harmonicRoot,
        degree: gesture.degree,
        direction: gesture.direction,
        y: clamp01(touch.y),
        chordGroup: group,
      });
      return gesture;
    }
    if (gesture.instrument === 'bass') {
      const mine = this.#active.get(id);
      if (mine && mine.instrument !== 'bass') this.release(id, when);
      const velocity = this.#velocity(gesture, touch.y);
      this.#bassTake(id, gesture.frequencies, velocity, touch.until, when);
      this.#active.set(id, {
        instrument: gesture.instrument,
        frequencies: gesture.frequencies,
        midis: gesture.soundingMidis,
        rootMidi: gesture.harmonicRoot,
        degree: gesture.degree,
        direction: gesture.direction,
        y: clamp01(touch.y),
      });
```

## `src/audio/effects.js` — the bass bus

Defaults + the blend/wet helpers (effects.js:84-164):

```js
export function defaultFxState() {
  return {
    pad: { reverb: 0.35, chorus: 0.3 },
    bass: { drive: 0, cutoff: 0.62 },
    organ: { chorus: 0, room: 1 },
    kalimba: { delay: 0, reverb: 0.5 },
    synth: { room: 0.5, chorus: 0 },
    drums: { cutoff: 0 },
  };
}

export function defaultLevels() {
  return { pad: 0.45, bass: 0.8, organ: 0.8, kalimba: 0.8, synth: 0.8 };
}
```

```js
function blend(stops, amount) {
  const t = clampFx(amount);
  if (t <= 0.5) return stops[0] + ((stops[1] - stops[0]) * t) / 0.5;
  return stops[1] + ((stops[2] - stops[1]) * (t - 0.5)) / 0.5;
}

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

function sendLevel(wet, kind) {
  return Math.sin((clampFx(wet) * Math.PI) / 2) * makeupFromWets({ [kind]: wet });
}
```

Bus skeleton — input gain → chain → mix (effects.js:185-215):

```js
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
  const DARKEN_DB = { pad: -4.5, organ: -8, kalimba: -8, synth: -8 };
  const chain = (instrument, input, ...rest) => {
    let previous = input;
    for (const node of rest) {
      previous.connect(node);
      previous = node;
    }
    finish(instrument, previous, { darkenDb: DARKEN_DB[instrument] ?? 0 });
  };
```

The bass chain — parallel drive (Distortion .4 / 2×) gated dry/wet into a
750 Hz low-pass, Q .5, −24 dB/oct (effects.js:283-306):

```js
  const padIn = keep(new tone.Gain(1));
  const padChorus = liteFx ? null : keep(new tone.Chorus({ frequency: 0.35, delayTime: 3.2, depth: 0.45, wet: 0 }));
  const padLfo = lazyLfo(padChorus);
  chain('pad', padIn, ...[padChorus].filter(Boolean), makeUp('pad'));

  const bassIn = keep(new tone.Gain(1));
  const driveIn = liteFx ? null : keep(new tone.Gain(0));
  const bassDrive = liteFx ? null : keep(new tone.Distortion({ distortion: 0.4, wet: 1, oversample: '2x' }));
  const driveWet = liteFx ? null : keep(new tone.Gain(0));
  const driveDry = liteFx ? null : keep(new tone.Gain(1));
  const bassFilter = keep(new tone.Filter({ type: 'lowpass', frequency: 750, Q: 0.5, rolloff: -24 }));
  chain('bass', bassIn, ...[driveDry, bassFilter].filter(Boolean), makeUp('bass'));
  if (bassDrive) {
    bassIn.connect(driveIn);
    driveIn.connect(bassDrive);
    bassDrive.connect(driveWet);
    driveWet.connect(bassFilter);
  }
```

`apply.bass` — drive wetness is a sin/cos crossfade; cutoff blends 8000→900→280 Hz (effects.js:363-375):

```js
    bass: {
      drive: (amount) => {
        if (!bassDrive) return;
        bassDrive.distortion = blend([0, 0.4, 0.72], amount);
        const wet = blend([0, 0.5, 0.82], amount);
        wetNow.bass.drive = wet;
        driveIn.gain.rampTo(wet > 0.001 ? 1 : 0, 0.015);
        driveWet.gain.rampTo(Math.sin((wet * Math.PI) / 2), 0.05);
        driveDry.gain.rampTo(Math.cos((wet * Math.PI) / 2), 0.05);
        punch('bass');
      },
      cutoff: (amount) => bassFilter.frequency.rampTo(blend([8000, 900, 280], amount), 0.05),
    },
```

`setEffect` + `setLite` + `setLevel` — soft lite parks every send/wet
EXCEPT the bass cutoff (effects.js:435-471):

```js
  return {
    mix,
    inputs,
    ready: Promise.all(readiness),
    setEffect(instrument, id, value) {
      const amount = clampFx(value);
      (lastFx[instrument] ??= {})[id] = amount;
      if (!dynLite || (instrument === 'bass' && id === 'cutoff')) {
        apply[instrument]?.[id]?.(amount);
      }
      return amount;
    },
    setLite(on) {
      const next = Boolean(on);
      if (next === dynLite || liteFx) return dynLite;
      dynLite = next;
      for (const [instrument, parts] of Object.entries(apply)) {
        for (const [id, fn] of Object.entries(parts)) {
          if (instrument === 'bass' && id === 'cutoff') continue;
          fn(next ? 0 : lastFx[instrument]?.[id] ?? 0);
        }
      }
      return dynLite;
    },
    setLevel(instrument, value) {
      const amount = clampFx(value);
      inputs[instrument]?.gain.rampTo(amount, 0.04);
      return amount;
    },
    setAudible(instrument, audible) {
      voiceGains[instrument]?.gain.rampTo(audible ? 1 : 0, 0.03);
    },
```

## `src/audio/engine.js` — the master chain

Context consts + the renderSizeHint cascades (engine.js:9-43):

```js
const DEFAULT_BPM = 120;
export const DEFAULT_MASTER_GAIN = 0.78;
const LITE_SAMPLE_RATE = 24000;
const LITE_CONTEXT_OPTIONS = [
  { sampleRate: LITE_SAMPLE_RATE, latencyHint: 'balanced', renderSizeHint: 256 },
  { sampleRate: LITE_SAMPLE_RATE, latencyHint: 'balanced' },
  { sampleRate: LITE_SAMPLE_RATE },
];
const FULL_CONTEXT_OPTIONS = [
  { latencyHint: 'balanced', renderSizeHint: 256 },
  { latencyHint: 'balanced' },
  {},
];
let liteContext = null;
let liteToneContext = null;
let nativeContext = null;
let nativeToneContext = null;
```

`start()` — wiring Gain → Compressor → masterFx → Limiter(-2)
(engine.js:205-250):

```js
  async start() {
    if (this.#started) return this;
    this.#phase = 'starting';
    this.#error = null;
    try {
      this.#pickContext();
      this.#usedRawContext = this.#tone.getContext()?.rawContext ?? null;
      await this.#tone.start();
      if (this.#lite?.oneDynamics) {
        this.#limiter = new this.#tone.Compressor({
          threshold: -12,
          ratio: 4,
          attack: 0.006,
          release: 0.2,
          knee: 10,
        }).toDestination();
      } else {
        this.#limiter = new this.#tone.Limiter(-2).toDestination();
        this.#compressor = new this.#tone.Compressor({
          threshold: -16,
          ratio: 2.2,
          attack: 0.012,
          release: 0.22,
          knee: 8,
        });
      }
      const context = this.#tone.getContext();
      const ahead = this.#lite?.wideLookAhead ? 0.06 : 0.03;
      if (Number(context.lookAhead) !== ahead) context.lookAhead = ahead;
      const interval = this.#lite?.wideLookAhead ? 0.025 : 0.012;
      if (Number(context.updateInterval) !== interval) context.updateInterval = interval;
      this.#masterFx = createMasterFx(this.#tone, this.#bpm, this.#lite);
      this.#compressor?.connect(this.#masterFx.input);
      this.#masterFx.output.connect(this.#limiter);
      this.#master = new this.#tone.Gain(DEFAULT_MASTER_GAIN).connect(this.#compressor ?? this.#masterFx.input);
      this.#tone.getTransport().bpm.value = this.#bpm;
      this.#started = true;
      this.#phase = 'ready';
      return this;
```

setBpm / setLookAhead / setMasterVolume / duck+restore (engine.js:258-301):

```js
  setBpm(bpm) {
    this.#bpm = Math.min(200, Math.max(40, Number(bpm) || DEFAULT_BPM));
    if (this.#started) {
      this.#tone.getTransport().bpm.value = this.#bpm;
      this.#masterFx?.setBpm(this.#bpm);
    }
    return this.#bpm;
  }

  setLookAhead(lookAhead, updateInterval) {
    if (!this.#started) return;
    const context = this.#tone.getContext();
    if (Number(context.lookAhead) !== lookAhead) context.lookAhead = lookAhead;
    if (Number(updateInterval) > 0 && Number(context.updateInterval) !== updateInterval) {
      context.updateInterval = updateInterval;
    }
  }

  setMasterVolume(gain) {
    if (this.#master) this.#master.gain.rampTo(Math.min(1, Math.max(0, gain)), 0.05);
  }

  masterGain() {
    const value = this.#master?.gain?.value;
    return Number.isFinite(value) ? value : DEFAULT_MASTER_GAIN;
  }

  duckMaster(seconds = 0.18) {
    const gain = this.masterGain();
    this.#master?.gain?.rampTo(0, seconds);
    return gain;
  }

  restoreMaster(gain, seconds = 0.18) {
    const value = Math.min(1, Math.max(0, Number(gain) || 0));
    this.#master?.gain?.rampTo(value, seconds);
    return value;
  }

```

## 09-bass-demo.wav — measured diagnostics

Peak/RMS are dBFS; band shares are energy % in <80 / 80-400 / 400-2k /
>2k Hz; mono 44.1 kHz.

| seg | time | peak | rms | <80 Hz | 80-400 | 400-2k | >2k | reading |
|---|---|---|---|---|---|---|---|---|
| A default | 0-3.9 | -5.6 | -16.9 | 64.3 | 24.3 | 11.3 | 0.1 | clean saw, energy below the 750 Hz filter knee |
| B drive .5 | 4.1-8.0 | -4.6 | -12.2 | 78.1 | 12.2 | 9.6 | 0.1 | +4.7 dB rms — the drive's own level, not clip |
| C cutoff 0 | 8.2-12.1 | -5.7 | -17.1 | 66.1 | 23.3 | 7.7 | 2.9 | filter fully open: >2k harmonics appear that the ~750 Hz default knee absorbed |
| D lite | 12.3-16.2 | -7.5 | -18.4 | 65.7 | 23.1 | 11.1 | 0.1 | drive parked ⇒ A-equivalent, −1.9 dB peak margin |
| E mix | 16.4-20.3 | 0.0 | -15.5 | 52.2 | 20.6 | 23.4 | 3.9 | limiter at 0 dBFS ceiling with drums+pad stacked |

Register check (Goertzel on the C-chord windows of seg A/D): during the C1
steps, energy at 32.7 Hz ≈ energy at 65.4 Hz — the saw's 2nd harmonic reads
as loud as the fundamental, but the dominant low peak is 49.1 Hz (G1, the
most-repeated note). No octave-up error: the written `midi`/`degree`
values are C1-space and during G1 steps 49 Hz dominates 40× over C2-band.
In the mix segment the bass still owns the <80 Hz band (52 %) while
drums+pad fill 400-2k — the stack sits where the low-pass leaves it.
