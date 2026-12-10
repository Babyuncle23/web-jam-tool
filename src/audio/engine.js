/**
 * Audio engine — HOST only.
 * Owns the Tone.js context, the master bus and the transport tempo.
 * Nothing here touches the DOM: the UI calls `start()` from a user gesture.
 */

import { createMasterFx, smoothImmediate } from './effects.js';

const DEFAULT_BPM = 120;
/** Pre-compressor master bus level. The Master sheet volume slider writes this. */
export const DEFAULT_MASTER_GAIN = 0.78;
/**
 * Lite runs the whole graph at 24 kHz: every node — oscillators, filters,
 * the convolver, delay lines — bills per sample, so the audio thread roughly
 * halves. The context is kept for re-entries: Chrome caps live AudioContexts.
 */
/** Option cascade for the lite context, widest first. Chrome 158+ honors
 * renderSizeHint (256-frame quanta double the per-callback budget); older
 * engines throw on unknown options, so each fallback sheds a flag.
 * The context deliberately stays at the DEVICE rate: a forced 24 kHz on
 * Android knocks the output off the AAudio fast path onto a deep resampler
 * buffer — measured output latency there dwarfs what the cheaper graph
 * saves. 'interactive' asks for the shortest output pipeline. */
const LITE_CONTEXT_OPTIONS = [
  { latencyHint: 'interactive', renderSizeHint: 256 },
  { latencyHint: 'interactive' },
  { latencyHint: 'balanced' },
  {},
];
/** The full rig gets the same renderSizeHint win on its device-rate context —
 * 256-frame quanta doubled the callback budget with no latency change
 * (probe: 30 → 0 underruns per 5 s idle at 44.1 kHz). 'interactive' asks for
 * the shortest output pipeline the device allows; older engines throw on
 * unknown options, so each fallback sheds a flag. */
const FULL_CONTEXT_OPTIONS = [
  { latencyHint: 'interactive', renderSizeHint: 256 },
  { latencyHint: 'interactive' },
  { latencyHint: 'balanced' },
  {},
];
/** Soft-clip ceiling for the full-mode safety shaper: linear (true unity,
 * zero tone) below ~−2 dBFS, a tanh knee above that caps peaks under 0.98.
 * Unlike a lookahead limiter it adds no samples of group delay — measured
 * master-chain latency drops 12 ms → ~6 ms with program RMS unchanged. */
const SOFT_CLIP_KNEE = 0.79;
const SOFT_CLIP_CEIL = 0.98;
/** Exported so the offline probes can measure the production shaper. */
export const softClipCurve = (() => {
  const length = 2048;
  const curve = new Float32Array(length);
  const span = SOFT_CLIP_CEIL - SOFT_CLIP_KNEE;
  for (let i = 0; i < length; i += 1) {
    const x = (i / (length - 1)) * 2 - 1;
    const a = Math.abs(x);
    curve[i] = a <= SOFT_CLIP_KNEE
      ? x
      : Math.sign(x) * (SOFT_CLIP_KNEE + span * Math.tanh((a - SOFT_CLIP_KNEE) / span));
  }
  return curve;
})();
let liteContext = null;
/** Tone's Context wrapper around liteContext — reused on every lite entry so
 * swaps do not stack Transport/Destination singletons on the raw context. */
let liteToneContext = null;
/** Device-rate context a full session gets after a lite swap. Created lazily:
 * a lite-only page never pays for a second AudioContext. */
let nativeContext = null;
/** Tone's own Context wrapper for nativeContext — captured before the first
 * swap so re-entry restores the original graph, not a fresh wrapper. */
let nativeToneContext = null;
let onLiteContext = false;

/** Park the context being left: stops any stranded node from bleeding audio
 * into the next session and frees its render thread. Closing is not an
 * option — the context is kept for re-entry (Chrome caps live contexts). */
function parkContext(raw) {
  try {
    raw?.suspend?.()?.catch?.(() => {});
  } catch {
    // A closing or already-suspended context does not matter here.
  }
}

/** Walk an option cascade widest-first; a null return leaves the caller on
 * whatever context Tone already had — better plain audio than no audio. */
function createContext(Ctor, optionSets) {
  for (const options of optionSets) {
    try {
      return new Ctor(options);
    } catch {
      // This engine rejects those options — try a narrower set.
    }
  }
  return null;
}

export class AudioEngine {
  #tone;
  #lite;
  #master = null;
  #compressor = null;
  #limiter = null;
  #masterFx = null;
  /** Raw context this engine was built on — dispose parks exactly this one,
   * never whatever context a later session may have swapped in. */
  #usedRawContext = null;
  #started = false;
  #bpm = DEFAULT_BPM;
  /** idle → starting → ready, or error if start() rejected. */
  #phase = 'idle';
  #error = null;

  constructor({ tone = globalThis.Tone, bpm = DEFAULT_BPM, lite = null } = {}) {
    if (!tone) throw new Error('Tone.js is not loaded');
    this.#tone = tone;
    this.#bpm = bpm;
    this.#lite = lite;
  }

  get tone() {
    return this.#tone;
  }

  get started() {
    return this.#started;
  }

  /** idle | starting | ready | error. The splash follows this, not a guessed timer. */
  get phase() {
    return this.#phase;
  }

  get error() {
    return this.#error;
  }

  /** Master bus every instrument chain connects into. */
  get master() {
    return this.#master;
  }

  get masterFx() {
    return this.#masterFx;
  }

  get bpm() {
    return this.#bpm;
  }

  get contextState() {
    return this.#tone.getContext().rawContext.state;
  }

  /** Actual output rate — the log line and the lite probe read it. */
  get sampleRate() {
    return this.#tone.getContext().rawContext.sampleRate;
  }

  /**
   * The context time of the sample the speaker is playing NOW. The graph
   * clock (immediate()/currentTime) is the render position; on mobile the
   * DAC sits 30–250 ms behind it, so a playhead or a recorded stamp read off
   * the render clock leads the beat the ear actually hears.
   * Preferred source: getOutputTimestamp()'s contextTime↔performanceTime
   * pair, extrapolated to now. Android Chrome can report {0,0} right after
   * start/resume — then, or when the implied delay is insane (a >600 ms
   * "delay" means a stale pair after a freeze, negative means the pair is
   * ahead of the render clock), fall back to outputLatency+baseLatency,
   * clamped 0–500 ms; missing fields just mean audible = render clock.
   */
  audibleTime() {
    const raw = this.#tone.getContext()?.rawContext;
    const ctxNow = raw?.currentTime ?? 0;
    let cand = NaN;
    try {
      const ts = raw?.getOutputTimestamp?.();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        cand = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
      }
    } catch {
      // A thrown timestamp is the same as a missing one.
    }
    const delay = ctxNow - cand;
    if (Number.isFinite(cand)) {
      if (delay >= 0 && delay <= 0.6) return cand;
      if (delay < 0) return ctxNow;
    }
    const lat = Math.min(0.5, Math.max(0, (raw?.outputLatency || 0) + (raw?.baseLatency || 0)));
    return ctxNow - lat;
  }

  /** Probe hook: the device's real output pipeline numbers. */
  latencyInfo() {
    const raw = this.#tone.getContext()?.rawContext;
    let ts = null;
    try {
      const got = raw?.getOutputTimestamp?.();
      if (got) ts = { contextTime: got.contextTime, performanceTime: got.performanceTime };
    } catch {
      ts = null;
    }
    const ctxNow = raw?.currentTime ?? 0;
    return {
      sampleRate: raw?.sampleRate ?? null,
      baseLatency: raw?.baseLatency ?? null,
      outputLatency: raw?.outputLatency ?? null,
      outTs: ts,
      audibleDelayMs: Math.round((ctxNow - this.audibleTime()) * 10000) / 10,
    };
  }

  /** Chrome's underrun counters for the live context — perf probes read it.
   * Tone 15's Context facade keeps the real AudioContext under
   * _nativeEventTarget; a directly-injected context is already raw. */
  playbackStats() {
    const wrap = this.#tone.getContext()?.rawContext;
    const Ctor = globalThis.AudioContext;
    const raw = Ctor && wrap && !(wrap instanceof Ctor) && wrap._nativeEventTarget instanceof Ctor
      ? wrap._nativeEventTarget
      : wrap;
    return raw?.playbackStats ?? null;
  }

  /**
   * Point Tone at the right context for this rig before anything is built:
   * lite gets its own pooled context, full gets a managed device-rate one
   * (256-frame quanta when the engine supports renderSizeHint). Must run
   * before tone.start()/getContext() builds nodes — after a swap the old
   * context strands whatever was constructed on it. The swap back matters on
   * re-entry: without it a full session after a lite one would silently keep
   * rendering at 24 kHz. Old Safari/Firefox may refuse the options — then
   * the session just keeps a default context.
   */
  #pickContext() {
    if (typeof this.#tone.setContext !== 'function') return;
    const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Ctor) return;
    try {
      if (this.#lite?.lowSampleRate) {
        if (!onLiteContext) {
          // Park whatever Tone currently runs — the managed native context
          // or the lazily-created default — it renders again on re-entry.
          const current = this.#tone.getContext()?.rawContext;
          liteContext ??= createContext(Ctor, LITE_CONTEXT_OPTIONS);
          if (!liteContext) return;
          liteToneContext ??= new this.#tone.Context(liteContext);
          this.#tone.setContext(liteToneContext);
          onLiteContext = true;
          // Park only a context we actually left — never the lite one itself.
          if (current && current !== liteContext) parkContext(current);
        }
        return;
      }
      if (onLiteContext) {
        if (!nativeToneContext) {
          nativeContext ??= createContext(Ctor, FULL_CONTEXT_OPTIONS);
          if (nativeContext) nativeToneContext = new this.#tone.Context(nativeContext);
        }
        if (!nativeToneContext) return;
        this.#tone.setContext(nativeToneContext);
        onLiteContext = false;
        parkContext(liteContext);
        return;
      }
      // Full on Tone's lazily-created default context: swap it for the
      // managed 256-quantum one before a single node is built. The default
      // context's module-level singletons park with it — nothing in the app
      // reaches them (drums paint via the machine's own context.draw).
      if (!nativeToneContext) {
        const current = this.#tone.getContext()?.rawContext;
        nativeContext ??= createContext(Ctor, FULL_CONTEXT_OPTIONS);
        if (!nativeContext) return;
        nativeToneContext = new this.#tone.Context(nativeContext);
        this.#tone.setContext(nativeToneContext);
        if (current && current !== nativeContext) parkContext(current);
      }
    } catch {
      // Context creation can fail at the browser's AudioContext cap — keep
      // whatever context Tone already has rather than break audio start.
      // onLiteContext is left as it was: a failed swap-back retries next time.
    }
  }

  /** Must be called from a user gesture ("Start Audio"); browsers block audio otherwise. */
  async start() {
    if (this.#started) return this;
    this.#phase = 'starting';
    this.#error = null;
    try {
      this.#pickContext();
      this.#usedRawContext = this.#tone.getContext()?.rawContext ?? null;
      await this.#tone.start();
      if (this.#lite?.oneDynamics) {
        /** Lite's single dynamics node sits after the FX chain in the
         * limiter seat: a firmer knee/ratio catches peaks the way the
         * limiter did, at one DynamicsCompressorNode instead of two. */
        this.#limiter = new this.#tone.Compressor({
          threshold: -12,
          ratio: 4,
          attack: 0.006,
          release: 0.2,
          knee: 10,
        }).toDestination();
      } else {
        /** Full mode keeps the musical compressor but swaps the lookahead
         * limiter for a zero-delay soft-clip shaper in the same seat —
         * oversample 'none' keeps it at ~0 group delay and free on CPU. */
        this.#limiter = new this.#tone.WaveShaper(softClipCurve, 2048).toDestination();
        this.#limiter.oversample = 'none';
        this.#compressor = new this.#tone.Compressor({
          threshold: -16,
          ratio: 2.2,
          attack: 0.012,
          release: 0.22,
          knee: 8,
        });
      }
      const context = this.#tone.getContext();
      /** Lite widens the window: the transport clock wakes less often and a
       * weak CPU gets jitter headroom, at ~30 ms more latency. lookAhead is
       * assigned first — its setter rewrites updateInterval to ahead/2 — and
       * the finer wake-up is then set explicitly. */
      const ahead = this.#lite?.wideLookAhead ? 0.06 : 0.025;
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
    } catch (error) {
      this.#phase = 'error';
      this.#error = error instanceof Error ? error : new Error(String(error));
      throw this.#error;
    }
  }

  setBpm(bpm) {
    this.#bpm = Math.min(200, Math.max(40, Number(bpm) || DEFAULT_BPM));
    if (this.#started) {
      const bpmParam = this.#tone.getTransport().bpm;
      // A preview ramp may still be in flight — clear it or it overwrites the commit.
      bpmParam.cancelScheduledValues?.(this.#tone.immediate());
      bpmParam.value = this.#bpm;
      this.#masterFx?.setBpm(this.#bpm);
    }
    return this.#bpm;
  }

  /**
   * Live tempo preview: ramps the transport toward `bpm` without touching the
   * committed #bpm or masterFx — a held stutter must not re-grab its slice on
   * every slider tick. rampTo self-cancels the previous ramp on the next call.
   */
  previewBpm(bpm) {
    const next = Math.min(200, Math.max(40, Number(bpm) || this.#bpm || DEFAULT_BPM));
    if (this.#started) smoothImmediate(this.#tone, this.#tone.getTransport().bpm, next, 0.02);
    return next;
  }

  /** Live retune of the scheduler window — the dynamic-lite toggle and the
   * auto-adaptation use it. Order matters: the lookAhead setter rewrites
   * updateInterval to ahead/2, so the finer wake-up is assigned after. */
  setLookAhead(lookAhead, updateInterval) {
    if (!this.#started) return;
    const context = this.#tone.getContext();
    if (Number(context.lookAhead) !== lookAhead) context.lookAhead = lookAhead;
    if (Number(updateInterval) > 0 && Number(context.updateInterval) !== updateInterval) {
      context.updateInterval = updateInterval;
    }
  }

  setMasterVolume(gain) {
    if (this.#master) smoothImmediate(this.#tone, this.#master.gain, Math.min(1, Math.max(0, gain)), 0.02);
  }

  /** Current master level, before a fade. */
  masterGain() {
    const value = this.#master?.gain?.value;
    return Number.isFinite(value) ? value : DEFAULT_MASTER_GAIN;
  }

  /** Even fade so a backgrounded tab does not cut the bus in one click. */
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

  /** Chrome pauses the context in the background. This brings it back. */
  async resumeContext() {
    try {
      await this.#tone.start();
    } catch {
      // Already running, or the context will resume on the raw node below.
    }
    const raw = this.#tone.getContext()?.rawContext;
    if (raw && raw.state !== 'running' && typeof raw.resume === 'function') await raw.resume();
  }

  /** Park the clock at the top of the loop so the next start is in phase. */
  rewindTransport() {
    if (!this.#started) return;
    const transport = this.#tone.getTransport();
    try {
      if (transport.state === 'started') transport.stop();
    } catch {
      // The context was already suspended.
    }
    transport.position = 0;
  }

  startTransport() {
    if (this.#started) this.#tone.getTransport().start();
  }

  stopTransport() {
    if (this.#started) this.#tone.getTransport().stop();
  }

  get transportRunning() {
    return this.#started && this.#tone.getTransport().state === 'started';
  }

  dispose() {
    this.stopTransport();
    // Park the context this engine used — any node that survived the dispose
    // pass goes silent here instead of bleeding into the next session.
    parkContext(this.#usedRawContext);
    this.#master?.dispose();
    this.#compressor?.dispose();
    this.#masterFx?.dispose();
    this.#limiter?.dispose();
    this.#master = null;
    this.#compressor = null;
    this.#masterFx = null;
    this.#limiter = null;
    this.#started = false;
    this.#phase = 'idle';
  }
}
