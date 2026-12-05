/**
 * WAV/MP3 encoder running off the main thread. Classic worker — no module
 * imports; lamejs arrives through importScripts(lameSrc) only for MP3.
 * encodeAudioOffThread (export-loop.js) sends channel copies as
 * Transferables, so the page's AudioBuffer is never detached.
 */

self.onmessage = (event) => {
  const { format, kbps, lameSrc, channels, sampleRate, frames } = event.data || {};
  try {
    const bytes =
      format === 'mp3' ? encodeMp3(channels, sampleRate, kbps, lameSrc) : encodeWav(channels, sampleRate, frames);
    postMessage({ ok: true, bytes }, [bytes instanceof ArrayBuffer ? bytes : bytes.buffer]);
  } catch (error) {
    postMessage({ ok: false, error: String(error?.message || error) });
  }
};

function encodeWav(channels, sampleRate, frames) {
  const bytesPerSample = 2;
  const block = channels.length * bytesPerSample;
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
  view.setUint16(22, channels.length, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * block, true);
  view.setUint16(32, block, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels.length; channel += 1) {
      const sample = Math.max(-1, Math.min(1, channels[channel][frame] || 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return buffer;
}

function toInt16(data) {
  const out = new Int16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, data[i] || 0));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

function encodeMp3(channels, sampleRate, kbps, lameSrc) {
  if (!globalThis.lamejs?.Mp3Encoder) importScripts(lameSrc);
  const lame = globalThis.lamejs;
  if (!lame?.Mp3Encoder) throw new Error('MP3 encoder is not loaded yet.');
  const count = Math.min(2, Math.max(1, channels.length));
  const encoder = new lame.Mp3Encoder(count, sampleRate, kbps || 192);
  const left = toInt16(channels[0]);
  const right = count > 1 ? toInt16(channels[1]) : null;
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
