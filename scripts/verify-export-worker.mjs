/**
 * Export-worker probe: encodeAudioOffThread must encode WAV/MP3 inside a
 * classic Worker (lamejs lands via importScripts there, never in the page),
 * hand back the same byte shapes as wavBytes/mp3Bytes, leave the rendered
 * AudioBuffer intact (channel copies, not transferred live buffers), and
 * report null when a Worker cannot run so the caller falls back.
 *
 * Usage: node scripts/verify-export-worker.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const LAME = 'https://cdn.jsdelivr.net/npm/@breezystack/lamejs@1.2.7/dist/lamejs.iife.js';
const fails = [];
const ok = (cond, name) => {
  console.log(cond ? `ok   ${name}` : `FAIL ${name}`);
  if (!cond) fails.push(name);
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 90000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => globalThis.__jam !== undefined, { timeout: 20000 });
  await page.click('#splash-start');
  await page.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', {
    timeout: 20000,
  });

  const result = await page.evaluate(async (lameSrc) => {
    const mod = await import('/src/audio/export-loop.js');
    if (typeof mod.encodeAudioOffThread !== 'function') return { skip: true };
    const spec = {
      bpm: 120, steps: 32, repeats: 1, notes: [],
      drums: { rimshot: [{ on: true, division: 1 }] },
      players: [], root: 'C', scale: 'major',
      effects: {}, levels: {}, octaves: {}, mute: {}, solo: {},
      masterFx: {}, drumPitch: 0,
    };
    const rendered = await mod.renderLoopAudio(globalThis.Tone, spec);
    const frames = rendered.get().length;
    const wav = await mod.encodeAudioOffThread(rendered, { format: 'wav' });
    const mp3 = await mod.encodeAudioOffThread(rendered, { format: 'mp3', kbps: 192, lameSrc });
    return {
      frames,
      afterFrames: rendered.get().length,
      wav: wav && {
        head: String.fromCharCode(...new Uint8Array(wav, 0, 4)),
        bytes: wav.byteLength,
      },
      mp3: mp3 && {
        head: (mp3[0] === 0x49 && mp3[1] === 0x44 && mp3[2] === 0x33) || (mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0),
        bytes: mp3.length,
      },
      lameInPage: Boolean(globalThis.lamejs),
      // Source buffer must survive: a transferred channel would be detached.
      wavStillRenders: mod.wavBytes(rendered).byteLength > 0,
    };
  }, LAME);

  if (result.skip) {
    console.log('SKIP — encodeAudioOffThread not exported yet');
    await browser.close();
    process.exit(0);
  }
  console.log(JSON.stringify(result, null, 1));
  ok(result.wav?.head === 'RIFF' && result.wav.bytes > 100000, 'WAV encoded off-thread');
  ok(result.mp3?.head && result.mp3.bytes > 10000, 'MP3 encoded off-thread');
  ok(result.lameInPage === false, 'lamejs stayed out of the main thread');
  ok(result.frames === result.afterFrames && result.wavStillRenders, 'rendered buffer not detached by transfer');

  // Worker gone → the helper reports null and the sync path still works.
  const fallback = await page.evaluate(async () => {
    const mod = await import('/src/audio/export-loop.js');
    const NativeWorker = globalThis.Worker;
    const spec = {
      bpm: 120, steps: 16, repeats: 1, notes: [],
      drums: {}, players: [], root: 'C', scale: 'major',
      effects: {}, levels: {}, octaves: {}, mute: {}, solo: {},
      masterFx: {}, drumPitch: 0,
    };
    const rendered = await mod.renderLoopAudio(globalThis.Tone, spec);
    try {
      globalThis.Worker = undefined;
      const out = await mod.encodeAudioOffThread(rendered, { format: 'wav', timeoutMs: 3000 });
      return { out, syncHead: String.fromCharCode(...new Uint8Array(mod.wavBytes(rendered), 0, 4)) };
    } finally {
      globalThis.Worker = NativeWorker;
    }
  });
  ok(fallback.out === null && fallback.syncHead === 'RIFF', 'workerless env reports null; sync fallback encodes');
} finally {
  await browser.close();
}
if (fails.length) {
  console.log(`\n${fails.length} FAIL: ${fails.join(', ')}`);
  process.exit(1);
}
console.log('\nEXPORT WORKER OK');
