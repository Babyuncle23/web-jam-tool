/**
 * Pad sampler — HOST audio side (Tone.js never loads on guests).
 *
 * Every sound pad has a hard-coded mode:
 *   'oneshot' — plays the buffer to its end; a re-trigger chokes that pad's
 *               own previous voice. Pads never cut each other.
 *   'gate'    — plays while held; release() fades it out. `spec.release`
 *               (seconds) overrides the default 60 ms fade-out tail.
 *
 * A pad may carry `bpm` — the source tempo stamped on the file. For those
 * pads `stretch` is LOCKED to the session tempo (`stretch = spec.bpm /
 * sessionBpm`, so a 105 bpm scratch plays faster at 120) and follows BPM
 * changes live. Edit gestures on them move pitch only — there is no manual
 * stretch on tempo-locked pads.
 *
 * A pad may also carry `sync` — a phase-locked loop pad (the BEAT drum
 * loop). The trigger position inside the session cycle decides the buffer
 * offset, so a hit that lands mid-bar enters the loop mid-bar instead of
 * restarting it, and the voice loops only `cycle` seconds of the source —
 * a 4-bar loop pad plays one bar while the session loops one bar. Callers
 * pass {phase, cycle} (seconds inside the session loop) — live hits read
 * the transport, recorded hits get it from their step.
 *
 * Per-pad tuning uses two independent axes of the GrainPlayer:
 *   `stretch` is a DURATION multiplier (×2 = twice as long, slower) — the
 *   GrainPlayer rate is speed, so it gets 1/stretch;
 *   `detune` shifts pitch without changing length.
 * Guests only send {sampleHit}/{sampleSolo}/{sampleTune} controls — all the
 * nodes below live on the host.
 *
 * Sources (meme sounds are user-provided downloads, documented in README):
 *   scratch-105.mp3 — "Scratch 105 bpm" by freesound_community, Pixabay Content License.
 *   boom-bap-90bpm.wav — "Bassy 90s Old School Boom Bap Drum Beat 90 BPM" by
 *                        Alabafruit, looperman.com (free for non-commercial
 *                        use per the site's terms); kept as WAV — an mp3's
 *                        encoder padding would skew the beat lock.
 *   vine-boom.mp3 — Vine app's stock dramatic bass hit, ~2014.
 *   anime-wow.mp3 — "Wow!" voice from Konami's Parodius! (1990), stock anime SFX;
 *                    file is cut at 2.35 s with a fade — the source rings ~4 s.
 *   omg-hell-nah.mp3 — "Oh my god bro, oh hell nah man" TikTok reaction (osofaneto, ~2019).
 *   cat-meow.mp3 — "Funny Cat Meow", Pixabay Content License.
 *   dog-bark.mp3 — "Dog Bark" by DRAGON-STUDIO, Pixabay Content License.
 *   bonk.mp3 — "Bonk Sound effect" by thecoolcookie17, Pixabay Content License.
 *   peanut-butter.mp3 — kid spells "Nutella" but says "peanut butter",
 *                    https://youtube.com/shorts/654nhKfz5Vs
 * All files are trimmed (no leading silence/room tone) and peak-normalized;
 * `gain` below matches perceived loudness (~-15.5 dBFS RMS after the
 * TARGET_PEAK normalization).
 */

import { smoothImmediate } from './effects.js';

export const SAMPLE_BANK = [
  { id: 'brah', label: 'BRUH', src: './samples/bruh.mp3', mode: 'oneshot', gain: 0.42 },
  { id: 'fah', label: 'FAH', src: './samples/fah.mp3', mode: 'oneshot', gain: 0.6 },
  { id: 'scratch105', label: 'SCR 105', src: './samples/scratch-105.mp3', mode: 'gate', bpm: 105, gain: 1.25 },
  { id: 'boombap', label: 'BEAT', src: './samples/boom-bap-90bpm.wav', mode: 'gate', bpm: 90, sync: true, gain: 1.2, guardHz: 110 },
  { id: 'vineboom', label: 'BOOM', src: './samples/vine-boom.mp3', mode: 'oneshot', gain: 0.5 },
  { id: 'animewow', label: 'WOW', src: './samples/anime-wow.mp3', mode: 'oneshot', gain: 0.5 },
  { id: 'omg', label: 'OMG', src: './samples/omg-hell-nah.mp3', mode: 'gate', gain: 0.9 },
  { id: 'meow', label: 'MEOW', src: './samples/cat-meow.mp3', mode: 'oneshot', gain: 0.75 },
  { id: 'bark', label: 'BARK', src: './samples/dog-bark.mp3', mode: 'oneshot' },
  { id: 'bonk', label: 'BONK', src: './samples/bonk.mp3', mode: 'oneshot' },
  { id: 'peanut', label: 'PEANUT', src: './samples/peanut-butter.mp3', mode: 'oneshot', gain: 0.375 },
];

export const SOLO_ACTION = 'solo';

/**
 * The 4×3 pad grid, row-major top → bottom. Empty objects are reserved slots —
 * new sounds are hard-coded in by filling a cell. The action cell 'solo' holds
 * every other voice muted while a finger is on it.
 */
export const SAMPLER_PAD_CELLS = [
  { sample: 'boombap' },
  { sample: 'vineboom' },
  { sample: 'animewow' },
  { sample: 'meow' },
  { sample: 'scratch105' },
  { sample: 'omg' },
  { sample: 'bonk' },
  { sample: 'bark' },
  { sample: 'brah' },
  { sample: 'fah' },
  { sample: 'peanut' },
  { action: SOLO_ACTION, label: 'SOLO' },
];

export const SAMPLE_PITCH_RANGE = 12;
export const SAMPLE_STRETCH_MIN = 0.5;
export const SAMPLE_STRETCH_MAX = 2;
export const SAMPLE_VOLUME_MAX = 2;

export function clampSamplePitch(value) {
  return Math.max(-SAMPLE_PITCH_RANGE, Math.min(SAMPLE_PITCH_RANGE, Math.round(Number(value) || 0)));
}

export function clampSampleStretch(value) {
  return Math.max(SAMPLE_STRETCH_MIN, Math.min(SAMPLE_STRETCH_MAX, Number(value) || 1));
}

export function clampSampleVolume(value) {
  const v = Number(value);
  return Number.isFinite(v) ? Math.max(0, Math.min(SAMPLE_VOLUME_MAX, v)) : 1;
}

/** Initial per-sample tuning, one entry per bank row. */
export function defaultSampleParams() {
  return Object.fromEntries(SAMPLE_BANK.map((spec) => [spec.id, { pitch: 0, stretch: 1, volume: 1 }]));
}

export function sampleLabel(id) {
  return SAMPLE_BANK.find((spec) => spec.id === id)?.label || String(id || '').toUpperCase();
}

export function sampleMode(id) {
  return SAMPLE_BANK.find((spec) => spec.id === id)?.mode || 'oneshot';
}

/** Source tempo of a tempo-locked pad, or 0 for free-stretch pads. */
export function sampleBpm(id) {
  return SAMPLE_BANK.find((spec) => spec.id === id)?.bpm || 0;
}

const VOICES_PER_PAD = 3;
/**
 * Voice lease shapes shared across engines (the Chat-4 seam): a lease is
 * { leaseId, owner, kind, gen, stale, attackedAt, deadlineSteps, deadlineAbs }.
 * owner parses out of the voiceId namespace:
 *   'smp:{owner}:{sample}:{seq}' — live pad hits (kind 'live' | 'oneshot')
 *   'loop:{owner}:{voiceId}'   — recorded loop playback (kind 'loop')
 * deadlineSteps is a recorder-span in 16th steps the watchdog resolves against
 * the CURRENT step size (bpm drops stretch it); deadlineAbs is a fixed render
 * clock second for self-terminating one-shots.
 */
function leaseOwnerOf(voiceId) {
  const parts = String(voiceId ?? '').split(':');
  if (parts[0] === 'loop' || parts[0] === 'smp') return parts[1] || 'host';
  return parts[0] || 'host';
}
// Covers fetch AND decodeAudioData of the 1.9 MB beat wav — decode on a
// weak lite CPU eats most of this before the network finishes.
const LOAD_TIMEOUT_MS = 12000;
const CHOKE_SECONDS = 0.014;
const GATE_RELEASE_SECONDS = 0.06;
/** ~-38 dBFS: above encoder noise, below any real transient. */
const SILENCE_FLOOR = 0.012;
const ONSET_BACKOFF_S = 0.005;
/**
 * Samples pitched down push their spectrum under the bass — the cut rises
 * gently so -12 st still leaves the kick region clear.
 */
const BASS_GUARD_HZ = 120;

function guardHz(pitch, base = BASS_GUARD_HZ) {
  return base * Math.pow(2, Math.max(0, -(pitch || 0)) / 24);
}

/** First sample above the noise floor → seconds, with a tiny pre-onset backoff. */
function onsetSeconds(buffer) {
  const audio = buffer?.get?.() ?? buffer;
  if (!audio?.length) return 0;
  let first = Infinity;
  for (let ch = 0; ch < audio.numberOfChannels; ch += 1) {
    const data = audio.getChannelData(ch);
    for (let i = 0; i < data.length; i += 1) {
      if (Math.abs(data[i]) > SILENCE_FLOOR) {
        first = Math.min(first, i);
        break;
      }
    }
  }
  if (!Number.isFinite(first) || first === 0) return 0;
  return Math.max(0, first / audio.sampleRate - ONSET_BACKOFF_S);
}

/**
 * Source loudness varies wildly between downloads — normalize every pad to a
 * common peak so no pad sounds flat or clipped next to the others.
 * `spec.gain` is an optional extra trim on top.
 */
const TARGET_PEAK = 0.62;
const NORM_MIN = 0.25;
const NORM_MAX = 4;

function peakAmplitude(buffer) {
  const audio = buffer?.get?.() ?? buffer;
  if (!audio?.length) return 0;
  let peak = 0;
  for (let ch = 0; ch < audio.numberOfChannels; ch += 1) {
    const data = audio.getChannelData(ch);
    for (let i = 0; i < data.length; i += 1) {
      const level = Math.abs(data[i]);
      if (level > peak) peak = level;
    }
  }
  return peak;
}

/** Param objects (GrainPlayer.playbackRate) and plain numbers both appear here. */
function setTarget(owner, key, value) {
  const target = owner[key];
  if (target && typeof target === 'object' && 'value' in target) target.value = value;
  else owner[key] = value;
}

export class PadSampler {
  #tone;
  #output;
  /** Session tempo — bpm-tagged pads stretch to it until hand-tuned. */
  #bpm = 96;
  /** Lean rig flag — lite routes bpm pads to the native engine at pitch 0. */
  #lite = false;
  /** Buffer load promise — null until something actually asks for pads. */
  #ready = null;
  /** Hits that arrived mid-decode: key → { id, opts, at }. A still-held gate
   * key survives its release call; a stale one-shot is dropped on flush. */
  #pending = new Map();
  /** sampleId → pad record; pool/filter stay empty until #ensurePad. */
  #pads = new Map();
  /** voiceId → { pad, slot, owner, kind, gen, attackedAt, deadlineSteps, deadlineAbs }. */
  #voices = new Map();
  /** owner → generation: silence()/releaseOwner() bump it; leases written before the bump report stale. */
  #ownerGen = new Map();
  /** Sequence for fallback leases on voiceId-less gate hits — every looped
   * slot must stay addressable or it becomes an unkillable drone. */
  #anonSeq = 0;
  /** Called with the sample id each time a pad actually sounds. */
  onFire = null;
  /** Called (sampleId, sounding) when a gate pad starts or stops sounding —
   *  loop playback included, so the UI can keep the pad lit for the ride. */
  onVoice = null;

  constructor(engine, { params = {}, lite = null, eager = false } = {}) {
    this.#tone = engine.tone;
    this.#output = new this.#tone.Gain(1);
    if (lite != null) this.#lite = Boolean(lite);
    for (const spec of SAMPLE_BANK) {
      this.#pads.set(spec.id, {
        spec,
        /** High-pass per pad (lazy — see #ensurePad and guardHz). */
        filter: null,
        buffer: null,
        offset: 0,
        params: {
          pitch: clampSamplePitch(params[spec.id]?.pitch),
          stretch: clampSampleStretch(params[spec.id]?.stretch),
          volume: clampSampleVolume(params[spec.id]?.volume ?? 1),
        },
        /** Peak-normalized level for the pad's voices (set after load). */
        vol: 1,
        /** Last emitted gate-sounding state — onVoice dedupes on it. */
        voiceOn: false,
        /** In-flight #decode promise — dedupes asks, null when nothing runs. */
        loading: null,
        pool: [],
        cursor: 0,
        lastSync: null,
      });
    }
    // Tempo-locked pads start already fitted to the session tempo.
    for (const pad of this.#pads.values()) {
      if (pad.spec.bpm) pad.params.stretch = this.#autoStretch(pad);
    }
    if (eager) this.#ensureLoad();
  }

  /** The node the sampler feeds — wired straight to the master gain. */
  get output() {
    return this.#output;
  }

  /**
   * Resolves when the pad buffers are in. Before anything asked for them
   * (ensureLoaded(), a hit, {eager: true} in the constructor) this resolves
   * immediately — startAudio never blocks on pads nobody may open.
   */
  get ready() {
    return this.#ready ?? Promise.resolve(this);
  }

  /** First real need pulls the pad buffers; idempotent. Dead pads retry. */
  ensureLoaded() {
    this.#ensureLoad();
    // A settled #ready doesn't mean done: a pad whose decode timed out at
    // boot gets re-kicked here so it can't stay bricked for the session.
    for (const pad of this.#pads.values()) {
      if (!pad.buffer && !pad.loading) this.#loadPad(pad);
    }
    return this.#ready;
  }

  #ensureLoad() {
    if (!this.#ready) {
      this.#ready = this.#load().finally(() => this.#flushPending());
    }
    return this.#ready;
  }

  /**
   * Fire the taps queued while buffers decoded. A fresh one-shot still lands;
   * a stale one does not (the ear stopped listening for it). A gate pad fires
   * whenever it is still held — its release key leaves the map only when the
   * finger's note-off already arrived.
   */
  #flushPending() {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) {
      const pad = this.#pads.get(entry.id);
      // A pad whose load just failed keeps its silence — the hit dies here and
      // the next real tap kicks the retry. Hits on pads still decoding fall
      // through and re-park inside trigger().
      if (!pad?.buffer && !pad?.loading) continue;
      const fresh = performance.now() - entry.at <= 180;
      if (!fresh && pad?.spec.mode !== 'gate') continue;
      // A queued sync hit carries the tap-time phase: walk it forward by the
      // decode delay so a beat held through the load still locks to the grid.
      // A stopped transport doesn't move the session phase either — skip.
      if (pad.spec.sync && Number.isFinite(entry.opts.phase) && this.#tone.getTransport().state === 'started') {
        const lag = (performance.now() - entry.at) / 1000;
        const cycle = entry.opts.cycle;
        entry.opts.phase = Number.isFinite(cycle) && cycle > 0
          ? (entry.opts.phase + lag) % cycle
          : entry.opts.phase + lag;
      }
      this.trigger(entry.id, entry.opts);
    }
  }

  /** Lite rig switch — the flag only steers future triggers. */
  setLite(on) {
    this.#lite = Boolean(on);
    return this.#lite;
  }

  /**
   * Mixer gate — a soloed instrument voice silences the sampler too (the
   * sampler has no own solo/mute flag; the pad's held SOLO is the opposite:
   * it mutes everything else, not this bus).
   */
  setAudible(on) {
    smoothImmediate(this.#tone, this.#output.gain, on ? 1 : 0, 0.02);
  }

  paramsOf(id) {
    const params = this.#pads.get(id)?.params;
    return params ? { ...params } : null;
  }

  /** The stretch a bpm-tagged pad wants at the current session tempo. */
  #autoStretch(pad) {
    return pad.spec.bpm ? clampSampleStretch(pad.spec.bpm / this.#bpm) : 1;
  }

  /**
   * The session tempo changed: re-fit every bpm-tagged pad — their stretch
   * is locked to the tempo, edits cannot override it. Returns the ids whose
   * stretch moved, so the caller can repaint badges and push the new params
   * to guests. No #ensureLoad() here — setBpm also runs at startAudio,
   * before any intent to play; the stretch lands on params either way.
   */
  setBpm(bpm) {
    const next = Math.min(200, Math.max(40, Number(bpm) || 96));
    if (next === this.#bpm) return [];
    this.#bpm = next;
    const changed = [];
    for (const [id, pad] of this.#pads) {
      if (!pad.spec.bpm) continue;
      const stretch = this.#autoStretch(pad);
      if (stretch === pad.params.stretch) continue;
      pad.params.stretch = stretch;
      changed.push(id);
      for (const slot of pad.pool) {
        if (this.#slotActive(slot)) this.#applyVoiceParams(pad, slot);
      }
    }
    return changed;
  }

  /**
   * Back to neutral: pitch 0 and — for bpm-tagged pads — the tempo-matched
   * stretch again. Non-bpm pads get ×1.
   */
  resetParams(id) {
    const pad = this.#pads.get(id);
    if (!pad) return null;
    this.#ensureLoad();
    pad.params.pitch = 0;
    pad.params.stretch = this.#autoStretch(pad);
    pad.params.volume = 1;
    if (pad.filter) smoothImmediate(this.#tone, pad.filter.frequency, guardHz(0, pad.spec.guardHz), 0.015);
    for (const slot of pad.pool) {
      if (slot.sounding) this.#applyVoiceParams(pad, slot);
    }
    return { ...pad.params };
  }

  /**
   * Fetch + decode one pad's wav. A failure leaves pad.buffer null so a later
   * trigger/ensureLoaded re-kicks — a boot-time timeout must not brick a pad.
   */
  async #decode(pad) {
    try {
      const buffer = new this.#tone.ToneAudioBuffer();
      await Promise.race([
        buffer.load(pad.spec.src),
        new Promise((_, reject) => setTimeout(() => reject(new Error('sample load timeout')), LOAD_TIMEOUT_MS)),
      ]);
      if (!buffer.loaded || !(buffer.duration > 0)) throw new Error(`missing sample ${pad.spec.src}`);
      pad.buffer = buffer;
      // Skip encoder delay and any leading hush baked into the file.
      pad.offset = onsetSeconds(buffer);
      const peak = peakAmplitude(buffer);
      if (peak > 0) {
        const norm = (TARGET_PEAK / peak) * (pad.spec.gain ?? 1);
        pad.vol = Math.max(NORM_MIN, Math.min(NORM_MAX, norm));
      }
    } catch {
      // A missing file leaves the pad silent instead of breaking the boot.
    }
  }

  /**
   * One pad's buffer — pad.loading dedupes concurrent asks and its settle
   * flushes hits queued while it decoded.
   */
  #loadPad(pad) {
    if (pad.buffer) return Promise.resolve(this);
    pad.loading ??= this.#decode(pad).finally(() => {
      pad.loading = null;
      this.#flushPending();
    });
    return pad.loading;
  }

  /**
   * Buffer fetch only — no filter, no voices, no grain machinery until the
   * pad actually plays. Kicked by ensureLoaded()/eager construction.
   */
  async #load() {
    await Promise.all([...this.#pads.values()].map((pad) => this.#loadPad(pad)));
    return this;
  }

  /**
   * Whether the pad buffers are in — a load failure counts as loaded so a
   * missing file keeps its siblings playing instead of blanking the mixer.
   */
  get loaded() {
    return [...this.#pads.values()].some((pad) => pad.buffer);
  }

  /** Gate pads report their sounding state once per actual change. */
  #emitVoice(pad) {
    if (pad.spec.mode !== 'gate') return;
    const on = pad.pool.some((slot) => slot.sounding);
    if (on === pad.voiceOn) return;
    pad.voiceOn = on;
    this.onVoice?.(pad.spec.id, on);
  }

  /** Any slot making sound — probes check ring-out survives mode switches. */
  get sounding() {
    return [...this.#pads.values()].some((pad) => pad.pool.some((slot) => slot.sounding));
  }

  /**
   * Loop-window info for BEAT/SCR pads so the client view can draw the
   * playhead sweeping the loop. `pos` is the live position inside the loop
   * in buffer seconds; null when nothing is sounding.
   */
  syncOf(id) {
    this.#ensureLoad();
    const pad = this.#pads.get(id);
    if (!pad) return null;
    const slot = pad.pool.find((item) => item.sounding);
    let pos = null;
    if (slot?.source) {
      // Native voice — advance buffer pos by elapsed context seconds × rate.
      const raw = this.#output.context.rawContext;
      const elapsed = Math.max(0, (raw?.currentTime ?? 0) - slot.startedAt) * slot.rate;
      const win = slot.loopEnd - slot.loopStart;
      pos =
        slot.looping && win > 0
          ? slot.loopStart + (((slot.startOffset - slot.loopStart) + elapsed) % win)
          : slot.startOffset + elapsed;
    } else {
      const clock = slot?.player?._clock;
      const ticks = clock ? clock.getTicksAtTime(this.#tone.now()) * (slot.player._grainSize || 0) : null;
      pos = Number.isFinite(ticks) ? ticks : null;
    }
    return { ...(pad.lastSync || {}), pos };
  }

  /** Pad ids with a sounding slot — probe aid (sounding alone can't say which). */
  get soundingIds() {
    return [...this.#pads.entries()].filter(([, pad]) => pad.pool.some((slot) => slot.sounding)).map(([id]) => id);
  }

  /**
   * Voice-lease contract (shared with TouchSynth — see leaseOwnerOf): every
   * sounding voice as a normalized row the watchdog can reason about without
   * knowing Tone.js internals.
   */
  leases() {
    const rows = [];
    for (const [voiceId, entry] of this.#voices) {
      rows.push({
        leaseId: voiceId,
        // loop:{player}:{voiceId} → the recorder-local voiceId, else the pad.
        voiceId: String(voiceId).startsWith('loop:') ? String(voiceId).split(':').slice(2).join(':') : entry.pad,
        owner: entry.owner,
        kind: entry.kind,
        gen: entry.gen,
        stale: entry.gen !== (this.#ownerGen.get(entry.owner) ?? 0),
        attackedAt: entry.attackedAt,
        deadlineSteps: entry.deadlineSteps,
        deadlineAbs: entry.deadlineAbs,
      });
    }
    return rows;
  }

  /** Current owner generation — leases written before the last bump are stale. */
  genOf(owner) {
    return this.#ownerGen.get(owner) ?? 0;
  }

  /** Invalidate every lease the owner writes from now on's view of history. */
  bumpGen(owner) {
    this.#ownerGen.set(owner, (this.#ownerGen.get(owner) ?? 0) + 1);
  }

  /**
   * The owner's live voices — `smp:{owner}:` only. Recorded `loop:{owner}:`
   * voices survive a departing player by design (peer:leave keeps the loop).
   */
  releaseOwner(owner) {
    const n = this.#voices.size;
    this.releaseMatching(`smp:${owner}:`);
    this.bumpGen(owner);
    return n - this.#voices.size;
  }

  /** Retune one pad. A voice that is still sounding follows the new values. */
  setParams(id, { pitch, stretch, volume } = {}) {
    const pad = this.#pads.get(id);
    if (!pad) return;
    this.#ensureLoad();
    if (pitch !== undefined) pad.params.pitch = clampSamplePitch(pitch);
    // Tempo-locked pads own their stretch — gestures cannot move it.
    if (stretch !== undefined && !pad.spec.bpm) {
      pad.params.stretch = clampSampleStretch(stretch);
    }
    if (volume !== undefined) pad.params.volume = clampSampleVolume(volume);
    if (pad.filter) smoothImmediate(this.#tone, pad.filter.frequency, guardHz(pad.params.pitch, pad.spec.guardHz), 0.015);
    for (const slot of pad.pool) {
      if (!slot.sounding) continue;
      this.#applyVoiceParams(pad, slot);
    }
  }

  /**
   * Build the pad's chain on first use — the high-pass plus three slot
   * gains. No GrainPlayer, no buffers touched here; a pad that never plays
   * never costs a node.
   */
  #ensurePad(pad) {
    if (pad.filter) return;
    pad.filter = new this.#tone.Filter(guardHz(pad.params.pitch, pad.spec.guardHz), 'highpass').connect(
      this.#output,
    );
    /** Butterworth Q — the default resonance added ~+3 dB at cutoff and
     * spiked the boombap transient right through the guard. */
    pad.filter.Q.value = Math.SQRT1_2;
    for (let i = 0; i < VOICES_PER_PAD; i += 1) {
      const gain = new this.#tone.Gain(1).connect(pad.filter);
      pad.pool.push({
        pad,
        gain,
        sounding: false,
        voiceId: null,
        startedAt: -Infinity,
        player: null,
        /** live AudioBufferSourceNode on the native path, else null. */
        source: null,
        /** Native-loop bookkeeping for syncOf: buffer seconds + rate. */
        startOffset: 0,
        rate: 1,
        looping: false,
        loopStart: 0,
        loopEnd: 0,
      });
    }
  }

  /**
   * GrainPlayer is built per slot and only when the pad's engine is grain —
   * a tuned pad or, on the full rig, the bpm pads. `onstop` cleans up the
   * slot, with the 120 ms pull-up guard: `player.stop(when)` right before
   * `player.start(when)` fires onstop immediately; anything ringing longer
   * than 120 ms is a real end or release.
   */
  #ensureGrain(slot) {
    if (slot.player) return slot.player;
    const pad = slot.pad;
    // playbackRate/detune must ride in through the constructor: the player
    // schedules its tick-clock frequency at `now` — a fresh player gets a
    // same-tick default-frequency event that would win getValueAtTime over
    // a later setTarget and skew every synced start offset.
    const player = new this.#tone.GrainPlayer({
      grainSize: 0.16,
      overlap: 0.04,
      loop: false,
      playbackRate: 1 / pad.params.stretch,
      detune: pad.params.pitch * 100,
    });
    player.buffer = pad.buffer;
    player.connect(slot.gain);
    player.onstop = () => {
      if (this.#tone.now() - slot.startedAt < 0.12) return;
      slot.sounding = false;
      if (slot.voiceId && this.#voices.get(slot.voiceId)?.slot === slot) {
        this.#voices.delete(slot.voiceId);
      }
      slot.voiceId = null;
      this.#emitVoice(pad);
    };
    slot.player = player;
    return player;
  }

  /**
   * Engine per pad state. Native is free (a plain buffer source): every pad
   * at neutral tuning goes native, and in lite so do the bpm pads — rate
   * 1/stretch is the vinyl-style tempo fit and keeps them beat-locked. Full
   * mode keeps bpm pads on GrainPlayer, and any pad the user retuned needs
   * grains to shift pitch without dragging tempo.
   */
  #useNative(pad) {
    const { pitch, stretch } = pad.params;
    if (pitch === 0 && stretch === 1) return true;
    return this.#lite && Boolean(pad.spec.bpm) && pitch === 0;
  }

  /** Anything that can still make sound on this slot. */
  #slotActive(slot) {
    return slot.sounding || slot.source != null || slot.player?.state === 'started';
  }

  /**
   * Live retune of a slot's voice. A native source only takes the stretch
   * (vinyl — pitch never bends a native voice; a retuned pad re-triggers on
   * grains anyway). A grain voice takes detune + playbackRate.
   */
  #applyVoiceParams(pad, slot) {
    /* Live retune: immediate() keeps a held-pad slide on the render clock —
     * tone.now() would lag every move by the full lookAhead. */
    const now = this.#tone.immediate();
    slot.source?.playbackRate.setTargetAtTime(1 / pad.params.stretch, now, 0.03);
    if (slot.player?.state === 'started') {
      setTarget(slot.player, 'detune', pad.params.pitch * 100);
      setTarget(slot.player, 'playbackRate', 1 / pad.params.stretch);
    }
    slot.gain.gain.setTargetAtTime(pad.vol * pad.params.volume, now, 0.03);
  }

  /**
   * Lower bound for trigger times: on a live context a past time must clamp
   * to now+1ms or the start bursts immediately. Offline renders skip the
   * floor — the offline clock runs ahead of event times and clamping smears
   * hits. The context is the node's own, never the global getContext() —
   * the chat-2 lesson: an offline render swaps the global one.
   */
  #when(time) {
    const context = this.#output.context;
    const floor = context.isOffline ? 0 : (context.rawContext?.currentTime ?? 0) + 0.001;
    return Math.max(floor, Number.isFinite(time) ? time : this.#tone.immediate());
  }

  /**
   * Fire a pad. `time` is transport seconds (defaults to now); `id` is an
   * optional voice key so gate pads can be released individually; `phase`
   * and `cycle` land sync pads on the caller's playhead.
   */
  trigger(id, { time, id: voiceId, phase, cycle, untilSteps } = {}) {
    this.#ensureLoad();
    const pad = this.#pads.get(id);
    if (!pad?.buffer) {
      if (pad) {
        // Park the hit for the settle flush — a cold tap once dropped silently
        // here. A pad whose earlier load failed gets its retry kicked by the
        // same tap; the parked entry dies only if that retry fails too.
        if (!pad.loading) this.#loadPad(pad);
        this.#pending.set(voiceId ?? `${id}:tap`, { id, opts: { time, id: voiceId, phase, cycle, untilSteps }, at: performance.now() });
      }
      return false;
    }
    this.#ensurePad(pad);
    const when = this.#when(time);
    for (const slot of pad.pool) {
      if (!this.#slotActive(slot)) continue;
      slot.sounding = false;
      if (slot.voiceId) {
        this.#voices.delete(slot.voiceId);
        slot.voiceId = null;
      }
      const gain = slot.gain.gain;
      gain.cancelScheduledValues(when);
      gain.setValueAtTime(gain.value, when);
      gain.linearRampToValueAtTime(0, when + CHOKE_SECONDS);
      if (slot.source) {
        try {
          slot.source.stop(when + CHOKE_SECONDS + 0.002);
        } catch {
          // Source already ended.
        }
        slot.source = null;
      }
    }
    const slot = pad.pool[pad.cursor % pad.pool.length];
    pad.cursor += 1;
    const gain = slot.gain.gain;
    gain.cancelScheduledValues(when);
    gain.setValueAtTime(0, when);
    gain.linearRampToValueAtTime(pad.vol * pad.params.volume, when + 0.003);
    let offset = pad.offset;
    pad.lastSync = null;
    if (this.#useNative(pad)) {
      const buffer = pad.buffer.get ? pad.buffer.get() : pad.buffer;
      const source = this.#output.context.rawContext.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = 1 / pad.params.stretch;
      if (pad.spec.sync) {
        // Native offsets/loop points are buffer seconds — the transport
        // phase/cycle come in playback seconds, so they land unscaled.
        const stretch = pad.params.stretch;
        const sourceSecs = Math.max(0.05, buffer.duration - pad.offset);
        const cycleBuf = Math.min(Number.isFinite(cycle) ? cycle / stretch : Infinity, sourceSecs);
        const loopStart = pad.offset;
        const loopEnd = loopStart + Math.max(0.05, cycleBuf);
        offset = loopStart + (Number.isFinite(phase) ? (phase / stretch) % (loopEnd - loopStart) : 0);
        source.loop = true;
        source.loopStart = loopStart;
        source.loopEnd = loopEnd;
        slot.looping = true;
        slot.loopStart = loopStart;
        slot.loopEnd = loopEnd;
        pad.lastSync = { offset, loopStart, loopEnd };
      } else if (pad.spec.mode === 'gate') {
        // A held gate pad loops the whole post-onset buffer — without this a
        // hold simply played the file once and died at buffer end (omg 3.6s,
        // scratch105 2.2s) while the finger was still down.
        source.loop = true;
        source.loopStart = pad.offset;
        source.loopEnd = buffer.duration;
        slot.looping = true;
        slot.loopStart = pad.offset;
        slot.loopEnd = buffer.duration;
      } else {
        slot.looping = false;
      }
      source.connect(slot.gain.input ?? slot.gain);
      source.onended = () => {
        source.disconnect();
        if (slot.source !== source) return;
        slot.source = null;
        slot.sounding = false;
        if (slot.voiceId && this.#voices.get(slot.voiceId)?.slot === slot) {
          this.#voices.delete(slot.voiceId);
        }
        slot.voiceId = null;
        this.#emitVoice(pad);
      };
      slot.startOffset = offset;
      slot.rate = 1 / pad.params.stretch;
      source.start(when, offset);
      slot.source = source;
    } else {
      const player = this.#ensureGrain(slot);
      setTarget(player, 'detune', pad.params.pitch * 100);
      setTarget(player, 'playbackRate', 1 / pad.params.stretch);
      // The tick-clock frequency is pinned AT `when`: the AudioContext
      // clock moves in ~3 ms quanta, so setValueAtTime(..., now) can land a
      // quantum after the start time and _start would read the stale rate —
      // entering the loop at offset×1 instead of offset×playbackRate.
      player._clock?.frequency?.setValueAtTime?.(player.playbackRate / player._grainSize, when);
      if (pad.spec.sync) {
        const stretch = pad.params.stretch;
        const source = Math.max(0.05, pad.buffer.duration - pad.offset);
        const cycleBuf = Math.min(Number.isFinite(cycle) ? cycle / stretch : Infinity, source);
        const loopStart = pad.offset;
        const loopEnd = loopStart + Math.max(0.05, cycleBuf);
        offset = loopStart + (Number.isFinite(phase) ? (phase / stretch) % (loopEnd - loopStart) : 0);
        player.loop = true;
        player.loopStart = loopStart;
        player.loopEnd = loopEnd;
        pad.lastSync = { offset, loopStart, loopEnd };
      } else if (pad.spec.mode === 'gate') {
        // Same hold contract on the grain engine: loop the post-onset buffer
        // so the voice sustains until a real release.
        player.loop = true;
        player.loopStart = pad.offset;
        player.loopEnd = pad.buffer.duration;
      } else if (player.loop) {
        player.loop = false;
      }
      try {
        player.stop(when);
      } catch {
        // This slot was idle, so the start below is its first hit.
      }
      try {
        player.start(when, offset * pad.params.stretch);
      } catch {
        return false;
      }
    }
    slot.startedAt = when;
    slot.sounding = true;
    // A voiceId-less gate hit still gets a killable lease: with the buffer
    // looped, a '' id slot would drone forever — owner-scoped releases can't
    // see it, and only stopAll would end it. Owner 'host' — the page-local
    // owner, exempt from the watchdog's guest TTL; any other owner would be
    // dead-owned at the next sweep and the hit would cut almost instantly.
    const leaseId = voiceId ?? (pad.spec.mode === 'gate' ? `smp:host:${id}:anon${this.#anonSeq++}` : null);
    if (leaseId) {
      slot.voiceId = leaseId;
      const owner = leaseOwnerOf(leaseId);
      const kind = String(leaseId).startsWith('loop:') ? 'loop' : pad.spec.mode === 'gate' ? 'live' : 'oneshot';
      this.#voices.set(leaseId, {
        pad: id,
        slot,
        owner,
        kind,
        gen: this.#ownerGen.get(owner) ?? 0,
        attackedAt: when,
        // 'untilSteps' is the recorder's span in 16th steps — the watchdog
        // resolves it against the live step size so a bpm drop never
        // amputates a tail.
        deadlineSteps: kind === 'loop' && untilSteps != null && Number.isFinite(Number(untilSteps)) ? Number(untilSteps) : null,
        // A one-shot is self-terminating at buffer end — watchdog margin on top.
        deadlineAbs: kind === 'oneshot' ? when + (pad.buffer.duration ?? 0) * pad.params.stretch + 0.5 : null,
      });
    }
    this.#emitVoice(pad);
    this.onFire?.(id);
    return true;
  }

  /** Release a single voice (the id passed to trigger as opts.id). */
  release(voiceId, time) {
    this.#ensureLoad();
    this.#pending.delete(voiceId);
    const entry = this.#voices.get(voiceId);
    // A one-shot cannot be cut by a note-off: its voice rings to the buffer
    // end (onended/onstop clears it) and dies by trigger-choke or stopAll.
    if (!entry || entry.slot.pad.spec.mode !== 'gate') return;
    const when = time ?? this.#tone.immediate();
    this.#voices.delete(voiceId);
    entry.slot.voiceId = null;
    this.#stopSlot(entry.slot, when);
  }

  /**
   * End a gate pad by name: every live voice that is not a recorded loop
   * hit fades over the pad's release window. Trigger pads ignore this.
   * `owner` scopes the release to one player's `smp:{owner}:{id}:` voices —
   * a finger lift must never cut another player's hold on the same pad.
   */
  releasePad(id, time, { owner } = {}) {
    this.#ensureLoad();
    const owned = (key) =>
      !String(key).startsWith('loop:') && (!owner || String(key).startsWith(`smp:${owner}:${id}:`));
    for (const [key, entry] of this.#pending) {
      // A finger lift cancels only ITS queued hits — a recorded loop hit
      // parked mid-decode is not the finger's to release.
      if (entry.id === id && owned(key)) this.#pending.delete(key);
    }
    const pad = this.#pads.get(id);
    if (pad?.spec.mode !== 'gate') return;
    const when = time ?? this.#tone.immediate();
    for (const slot of pad.pool) {
      const voiceId = String(slot.voiceId || '');
      const owned = !voiceId.startsWith('loop:') && (!owner || voiceId.startsWith(`smp:${owner}:${id}:`));
      if (this.#slotActive(slot) && owned) {
        this.#stopSlot(slot, when);
      }
    }
  }

  /** Fade one slot over the pad's release window. */
  #stopSlot(slot, time) {
    const when = Math.max(0, time);
    const release = slot.pad.spec.release ?? GATE_RELEASE_SECONDS;
    if (this.#slotActive(slot)) {
      const gain = slot.gain.gain;
      gain.cancelScheduledValues(when);
      gain.setValueAtTime(gain.value, when);
      gain.linearRampToValueAtTime(0, when + release);
    }
    slot.sounding = false;
    if (slot.voiceId) {
      this.#voices.delete(slot.voiceId);
      slot.voiceId = null;
    }
    const prev = slot.source;
    if (prev) {
      slot.source = null;
      try {
        prev.stop(when + release + 0.002);
      } catch {
        // Source already ended.
      }
    }
    try {
      slot.player?.stop(when + release);
    } catch {
      // Grain player already idle.
    }
    this.#emitVoice(slot.pad);
  }

  /** Cut every voice whose id starts with `prefix` (e.g. `loop:peerId:`). */
  releaseMatching(prefix, time) {
    this.#ensureLoad();
    for (const key of [...this.#pending.keys()]) {
      if (String(key).startsWith(prefix)) this.#pending.delete(key);
    }
    const targets = [...this.#voices.keys()].filter((v) => String(v).startsWith(prefix));
    for (const voiceId of targets) this.release(voiceId, time);
  }

  /** Hard stop for mode switches, park and dispose. */
  stopAll(time) {
    // No #ensureLoad: empty pools stop empty anyway — a teardown must not
    // start a phantom fetch (lite→full swap disposes a fresh sampler).
    this.#pending.clear();
    const when = Math.max(0, time ?? this.#tone.immediate());
    for (const pad of this.#pads.values()) {
      for (const slot of pad.pool) this.#stopSlot(slot, when);
    }
    for (const entry of this.#voices.values()) this.bumpGen(entry.owner);
    this.#voices.clear();
  }

  dispose() {
    this.stopAll();
    for (const pad of this.#pads.values()) {
      for (const slot of pad.pool) {
        try {
          slot.source?.stop();
        } catch {
          // Source already idle.
        }
        slot.source?.disconnect();
        slot.player?.dispose();
        slot.gain.dispose();
      }
      pad.pool = [];
      pad.filter?.dispose();
    }
    this.#output.dispose();
  }
}
