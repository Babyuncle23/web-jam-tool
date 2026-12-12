/**
 * Loop export. MIDI is the layout. WAV is an offline mix of the same
 * instrument, drum, and master chain, including the limiter. Not a recording
 * of the live speakers. Sampler pads render only when `spec.includeSamples`
 * is set — the meme sounds are not cleared for commercial use, so the
 * default WAV is built without them (no PadSampler is even created).
 */

import { DrumMachine, TRACKS } from './drums.js';
import { createDrumBus, createInstrumentBus, createMasterFx, clampFx } from './effects.js';
import { PerformanceRecorder, SAMPLER_INSTRUMENT, TouchSynth, normalizeInstrument, resolveGesture } from './synth.js';
import { PadSampler } from './sampler.js';

export const REPEAT_GUARD = 128;
const PPQ = 480;
const DRUM_NOTES = {
  kick: 36,
  snare: 38,
  hat: 42,
  clap: 39,
  openhat: 46,
  tom: 45,
  cowbell: 56,
  rimshot: 37,
};

/** Kit 2's 7th track is a ride cymbal — GM 51; kit1 keeps the cowbell 56. */
function drumNotes(kit) {
  return kit === 'kit2' ? { ...DRUM_NOTES, cowbell: 51 } : DRUM_NOTES;
}
export const INSTRUMENT_CHANNEL = {
  pad: 0,
  bass: 1,
  organ: 2,
  kalimba: 3,
  synth: 4,
  '808': 5,
};

export function loopSeconds(bpm, steps) {
  const tempo = Math.min(200, Math.max(40, Number(bpm) || 96));
  const length = Math.max(1, Math.round(Number(steps) || 1));
  return (length / 4) * (60 / tempo);
}

export function readRepeats(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > REPEAT_GUARD) return null;
  return number;
}

function encodeVarLen(value) {
  let rest = Math.max(0, value);
  const bytes = [rest & 0x7f];
  rest >>= 7;
  while (rest > 0) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>= 7;
  }
  return bytes.reverse();
}

function pushBytes(target, bytes) {
  for (const byte of bytes) target.push(byte & 0xff);
}

function chunk(type, body) {
  const out = [...type.split('').map((char) => char.charCodeAt(0))];
  const size = body.length;
  out.push((size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff);
  out.push(...body);
  return out;
}

function noteMidis(note, { root, scale, octaves }) {
  const exact = Number(note.midi);
  if (Number.isFinite(exact)) return [Math.round(exact)];
  const instrument = normalizeInstrument(note.instrument);
  const gesture = resolveGesture({
    x: note.x,
    y: note.y,
    mode: note.mode,
    instrument,
    degree: note.degree,
    root,
    scale,
    octave: octaves?.[instrument],
  });
  return (gesture.soundingMidis || []).filter((midi) => Number.isFinite(midi)).map((midi) => Math.round(midi));
}

function stepSpan(start, end, steps) {
  let duration = end - start;
  if (!(duration > 0)) duration = steps - start;
  return Math.max(1, Math.min(steps, duration));
}

/**
 * One SMF of the loop, repeated `repeats` times.
 * Notes of every instrument, plus drum steps on channel 10.
 */
export function buildLoopMidi({
  bpm = 96,
  steps = 32,
  repeats = 1,
  notes = [],
  drums = {},
  root = 'C',
  scale = 'major',
  octaves = {},
  drumKit = 'kit1',
} = {}) {
  const times = readRepeats(repeats) ?? 1;
  const noteMap = drumNotes(drumKit);
  const length = Math.max(1, Math.round(steps));
  const ticksPerStep = PPQ / 4;
  const loopTicks = length * ticksPerStep;
  const tempo = Math.min(200, Math.max(40, Number(bpm) || 96));
  const events = [];
  const add = (tick, bytes) => events.push({ tick: Math.max(0, tick), bytes });

  for (let copy = 0; copy < times; copy += 1) {
    const origin = copy * loopTicks;
    for (const note of notes) {
      // Sample hits carry no pitch — they stay out of the MIDI layout.
      if (note.instrument === SAMPLER_INSTRUMENT) continue;
      const start = Math.max(0, Math.min(length - 1, Math.round(Number(note.step) || 0)));
      const end = Number.isFinite(Number(note.endStep)) ? Math.round(Number(note.endStep)) : start + 1;
      const span = stepSpan(start, end, length);
      const channel = INSTRUMENT_CHANNEL[normalizeInstrument(note.instrument)] ?? 0;
      for (const midi of noteMidis(note, { root, scale, octaves })) {
        const pitch = Math.max(0, Math.min(127, midi));
        add(origin + start * ticksPerStep, [0x90 | channel, pitch, 96]);
        add(origin + (start + span) * ticksPerStep, [0x80 | channel, pitch, 0]);
      }
    }
    for (const track of TRACKS) {
      const row = drums[track.id] || [];
      const pitch = noteMap[track.id];
      if (pitch == null) continue;
      for (let step = 0; step < length; step += 1) {
        const slot = row[step];
        if (!slot?.on) continue;
        const hits = slot.division === 3 ? 3 : 1;
        for (let hit = 0; hit < hits; hit += 1) {
          const tick = origin + step * ticksPerStep + Math.floor((hit * ticksPerStep) / hits);
          add(tick, [0x99, pitch, 110]);
          add(tick + Math.max(1, Math.floor(ticksPerStep / (hits * 2))), [0x89, pitch, 0]);
        }
      }
    }
  }

  events.sort((a, b) => a.tick - b.tick);
  const track = [];
  const micros = Math.round(60000000 / tempo);
  pushBytes(track, [0x00, 0xff, 0x51, 0x03, (micros >>> 16) & 0xff, (micros >>> 8) & 0xff, micros & 0xff]);
  let cursor = 0;
  for (const event of events) {
    pushBytes(track, encodeVarLen(event.tick - cursor));
    pushBytes(track, event.bytes);
    cursor = event.tick;
  }
  pushBytes(track, encodeVarLen(Math.max(0, times * loopTicks - cursor)));
  pushBytes(track, [0xff, 0x2f, 0x00]);
  const header = chunk('MThd', [0x00, 0x00, 0x00, 0x01, (PPQ >>> 8) & 0xff, PPQ & 0xff]);
  return new Uint8Array([...header, ...chunk('MTrk', track)]);
}

export function wavBytes(audioBuffer) {
  const raw = typeof audioBuffer.get === 'function' ? audioBuffer.get() : audioBuffer;
  const channels = raw.numberOfChannels;
  const rate = raw.sampleRate;
  const frames = raw.length;
  const bytesPerSample = 2;
  const block = channels * bytesPerSample;
  const dataSize = frames * block;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const write = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * block, true);
  view.setUint16(32, block, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataSize, true);
  const data = [];
  for (let channel = 0; channel < channels; channel += 1) data.push(raw.getChannelData(channel));
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const sample = Math.max(-1, Math.min(1, data[channel][frame] || 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return buffer;
}

/**
 * Offline render of `repeats` loops as a ToneAudioBuffer. Same bus order
 * as the live host: instruments and drums into the master gain,
 * compressor, stutter/cutoff/8-bit/wah, limiter.
 */
export async function renderLoopAudio(tone, spec) {
  const times = readRepeats(spec.repeats);
  if (!times) throw new Error('Repeats must be a whole number from 1 to 128.');
  // A 0.7 s tail keeps the ride ring and FX decay inside the file.
  const seconds = loopSeconds(spec.bpm, spec.steps) * times + 0.7;
  const rendered = await tone.Offline(async () => {
    const context = tone.getContext();
    if (Number(context.lookAhead) > 0) context.lookAhead = 0;
    tone.getTransport().bpm.value = Math.min(200, Math.max(40, Number(spec.bpm) || 96));
    const limiter = new tone.Limiter(-2).toDestination();
    const compressor = new tone.Compressor({
      threshold: -15,
      ratio: 2.0,
      attack: 0.012,
      release: 0.15,
      knee: 8,
    });
    const masterFx = createMasterFx(tone, spec.bpm);
    masterFx.setDivision(spec.masterFx?.division || '16n');
    masterFx.setCutoff(spec.masterFx?.cutoff || 0);
    masterFx.setHipass(spec.masterFx?.hipass || 0);
    masterFx.setCrush(spec.masterFx?.grit || 0);
    masterFx.setWah(spec.masterFx?.wah || 0);
    compressor.connect(masterFx.input);
    masterFx.output.connect(limiter);
    const master = new tone.Gain(clampFx(spec.masterFx?.volume ?? 0.78)).connect(compressor);
    const engine = { tone };
    const bus = createInstrumentBus(tone);
    const drumsFx = createDrumBus(tone);
    const sampler = spec.includeSamples ? new PadSampler(engine, { params: spec.sampleParams, eager: true }) : null;
    await Promise.all([bus.ready, drumsFx.ready, sampler?.ready]);
    const synth = new TouchSynth(engine, bus, { root: spec.root, scale: spec.scale });
    for (const [id, octave] of Object.entries(spec.octaves || {})) synth.setInstrumentOctave(id, octave);
    const drums = new DrumMachine(engine);
    drums.onKick = (time) => bus.duckLowEnd(time);
    await drums.loadKit(spec.drumKit);
    drums.setLength(spec.steps);
    drums.setPitch(spec.drumPitch || 0);
    drums.output.connect(drumsFx.input);
    drumsFx.output.connect(master);
    bus.mix.connect(master);
    sampler?.output.connect(master);
    for (const [instrument, levels] of Object.entries(spec.effects || {})) {
      if (instrument === 'drums') {
        for (const [id, level] of Object.entries(levels)) drumsFx.setEffect(id, level);
      } else {
        for (const [id, level] of Object.entries(levels)) bus.setEffect(instrument, id, level);
      }
    }
    for (const [instrument, level] of Object.entries(spec.levels || {})) bus.setLevel(instrument, level);
    const voices = ['pad', 'bass', 'organ', 'kalimba', 'synth', '808', 'drums'];
    const anySolo = voices.some((id) => spec.solo?.[id]);
    for (const id of voices) {
      const heard = !spec.mute?.[id] && (!anySolo || spec.solo?.[id]);
      if (id === 'drums') drumsFx.setAudible(heard);
      else bus.setAudible(id, heard);
    }
    for (const track of TRACKS) {
      const row = spec.drums?.[track.id] || [];
      for (let step = 0; step < spec.steps; step += 1) {
        const slot = row[step];
        drums.setStep(track.id, step, Boolean(slot?.on), slot?.division === 3 ? 3 : 1);
      }
    }
    const players = new Map();
    for (const bundle of spec.players || []) {
      const recorder = new PerformanceRecorder(engine, synth, {
        playerId: bundle.playerId,
        loopSteps: spec.steps,
        sampler,
      });
      recorder.restoreEvents(bundle.events || []);
      players.set(bundle.playerId, recorder);
    }
    tone.getTransport().bpm.value = spec.bpm;
    drums.start();
    tone.getTransport().start(0);
    return { drums, synth, bus, drumsFx, masterFx, limiter, compressor, master, players };
  }, seconds, 2, 44100);
  return rendered;
}

export async function renderLoopWav(tone, spec) {
  return wavBytes(await renderLoopAudio(tone, spec));
}

function toInt16(data) {
  const out = new Int16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, data[i] || 0));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

/**
 * MP3 encode of the rendered buffer through lamejs. The library is not in
 * the bundle — the caller lazy-loads the CDN script first, so this expects
 * `globalThis.lamejs` to be ready and says so when it is not.
 */
export function mp3Bytes(audioBuffer, kbps = 192) {
  const lame = globalThis.lamejs;
  if (!lame?.Mp3Encoder) throw new Error('MP3 encoder is not loaded yet.');
  const raw = typeof audioBuffer.get === 'function' ? audioBuffer.get() : audioBuffer;
  const channels = Math.min(2, Math.max(1, raw.numberOfChannels));
  const encoder = new lame.Mp3Encoder(channels, raw.sampleRate, kbps);
  const left = toInt16(raw.getChannelData(0));
  const right = channels > 1 ? toInt16(raw.getChannelData(1)) : null;
  const parts = [];
  let size = 0;
  const push = (data) => {
    if (!data?.length) return;
    const bytes = new Uint8Array(data);
    parts.push(bytes);
    size += bytes.length;
  };
  const CHUNK = 1152 * 64;
  for (let i = 0; i < left.length; i += CHUNK) {
    const slice = left.subarray(i, i + CHUNK);
    push(right ? encoder.encodeBuffer(slice, right.subarray(i, i + CHUNK)) : encoder.encodeBuffer(slice));
  }
  push(encoder.flush());
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Encode the rendered buffer in a classic worker (export-worker.js) so the
 * main thread stays free for the transport. Channel data goes over as
 * transferable copies — the source AudioBuffer is never detached, so the
 * caller can still fall back to wavBytes/mp3Bytes. Resolves to the same
 * byte shapes as those encoders, or null whenever a worker cannot do the
 * job (no Worker support, a CSP block, a worker error, or a timeout) —
 * the caller then encodes inline instead.
 */
export async function encodeAudioOffThread(
  audioBuffer,
  { format = 'wav', kbps = 192, lameSrc, timeoutMs = 30000 } = {},
) {
  if (typeof Worker !== 'function') return null;
  const raw = typeof audioBuffer.get === 'function' ? audioBuffer.get() : audioBuffer;
  const channels = [];
  for (let channel = 0; channel < raw.numberOfChannels; channel += 1) {
    channels.push(raw.getChannelData(channel).slice());
  }
  let worker;
  try {
    worker = new Worker(new URL('./export-worker.js', import.meta.url));
  } catch {
    return null;
  }
  let timer = 0;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      if (timeoutMs > 0) timer = setTimeout(() => done(null), timeoutMs);
      worker.onmessage = (event) => done(event.data?.ok ? event.data.bytes : null);
      worker.onerror = () => done(null);
      worker.onmessageerror = () => done(null);
      try {
        worker.postMessage(
          { format, kbps, lameSrc, channels, sampleRate: raw.sampleRate, frames: raw.length },
          channels.map((channel) => channel.buffer),
        );
      } catch {
        done(null);
      }
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

/**
 * POST a .doggo.json payload to /api/download through a hidden
 * iframe-targeted form — the server answers Content-Disposition: attachment,
 * which mobile browsers treat as a native download without leaving the page
 * (the socket stays up). A quick same-origin preflight keeps a sleeping or
 * unreachable server (Render free wake-up, dead LAN host) from silently
 * swallowing the tap.
 */
async function postJamDownload(bytes, filename) {
  try {
    const probe = await fetch('/api/lan', { signal: AbortSignal.timeout(2500) });
    if (!probe.ok) return false;
  } catch {
    return false;
  }
  try {
    let frame = document.querySelector('iframe[name="dl-frame"]');
    if (!frame) {
      frame = document.createElement('iframe');
      frame.name = 'dl-frame';
      frame.hidden = true;
      document.body.append(frame);
    }
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = '/api/download';
    form.target = 'dl-frame';
    form.hidden = true;
    for (const [key, value] of [
      ['name', filename],
      ['payload', new TextDecoder().decode(bytes)],
    ]) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = key;
      input.value = value;
      form.append(input);
    }
    document.body.append(form);
    form.submit();
    setTimeout(() => form.remove(), 5000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Save on desktop, share sheet on phones. The <a download> click is a
 * no-op on most mobile browsers, so when the platform can send files
 * (navigator.share level 2 — secure contexts only) the file goes out
 * through the system sheet instead: "Save to Files" on iOS, the share
 * targets on Android. On insecure LAN sessions .doggo.json callers pass
 * `postDownload` so a server form-POST drives the native download; anything
 * else (or a dead server) falls back to a blob preview, then the anchor.
 */
export async function exportFile(bytes, filename, mime, { postDownload = false } = {}) {
  const file = typeof File === 'function' ? new File([bytes], filename, { type: mime }) : null;
  // Share only on phones/tablets — desktop Chrome also answers canShare,
  // and a share pane there would replace the instant download users have.
  const mobile =
    /android|iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (mobile) {
    if (file && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      } catch (error) {
        if (error?.name === 'AbortError') return 'aborted';
        // Most likely the render outlived the tap's user activation — the
        // caller keeps the bytes and arms a "tap to save" retry instead of
        // silently clicking the anchor, which is dead on mobile anyway.
        return 'retry';
      }
    }
    if (postDownload && (await postJamDownload(bytes, filename))) return 'posted';
    // No file sharing (plain http on a LAN): open the blob so the file can
    // be saved from the preview — better than the ignored anchor click.
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const tab = window.open(url, '_blank');
    if (tab) {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return 'opened';
    }
    URL.revokeObjectURL(url);
  }
  saveBlob(bytes, filename, mime);
  return 'downloaded';
}

export function saveBlob(bytes, filename, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Slow mobile download managers can outlive a short delay — keep the blob
  // alive a full minute so the picker never hits a revoked URL.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return blob;
}
