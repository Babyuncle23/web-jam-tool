/**
 * Sampler engine check (chat-3 hybrid): the GrainPlayer pool must be lazy —
 * untuned pads (pitch 0, stretch 1) play through plain AudioBufferSourceNodes,
 * and on the lite rig the bpm pads (BEAT/SCR 105) stay native too while
 * syncOf().pos still reports the real buffer position. Drums must not call
 * Tone.Player.start anymore (native buffer sources instead).
 *
 * Metrics (Tone.GrainPlayer is a read-only export, so count prototype calls):
 *   gpStart    — GrainPlayer.prototype.start calls: a grain-path trigger.
 *   playerStart — Tone.Player.prototype.start calls: drum Player-pool hits.
 *   bufStart   — native AudioBufferSourceNode.start: native hits cost exactly
 *                one; a grain pad ticks out several sources per second held.
 *   created    — createGain+createBiquadFilter+createBufferSource: lazily
 *                built pads show up here on first use, not at audio start.
 *
 * Pre-change this fails (eager grain pools, Player drums); after the hybrid
 * lands it must go green. Usage: node scripts/verify-sampler-engine.mjs [url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok));
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  protocolTimeout: 60000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

/** Patch counters after Tone exists but before the sampler is constructed. */
async function instrument(page) {
  await page.evaluate(`(() => {
    globalThis.__counts = { gpStart: 0, playerStart: 0, bufStart: 0, created: 0 };
    const wrap = (proto, key, tag) => {
      const original = proto[key];
      proto[key] = function patched(...args) {
        globalThis.__counts[tag] += 1;
        return original.apply(this, args);
      };
    };
    const tone = globalThis.Tone;
    wrap(AudioBufferSourceNode.prototype, 'start', 'bufStart');
    if (tone?.GrainPlayer?.prototype?.start) wrap(tone.GrainPlayer.prototype, 'start', 'gpStart');
    if (tone?.Player?.prototype?.start) wrap(tone.Player.prototype, 'start', 'playerStart');
    const proto = globalThis.BaseAudioContext?.prototype;
    for (const name of ['createGain', 'createBiquadFilter', 'createBufferSource']) {
      const original = proto?.[name];
      if (!original) continue;
      proto[name] = function counted(...args) {
        globalThis.__counts.created += 1;
        return original.apply(this, args);
      };
    }
  })()`);
}

async function openHost(query) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.setViewport({ width: 1366, height: 800 });
  await page.goto(`${BASE}/${query}`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(
    () => /^[A-Z2-9]{4}$/.test(document.getElementById('host-code')?.textContent || '') && globalThis.Tone?.GrainPlayer,
    { timeout: 30000 },
  );
  await instrument(page);
  await page.click('#splash-start');
  await page.waitForFunction(() => document.getElementById('audio-splash')?.hidden === true, { timeout: 30000 });
  return page;
}

const counts = (page) => page.evaluate(() => ({ ...globalThis.__counts }));
const sampler = (page, expr) => page.evaluate(`(() => { const s = globalThis.__jam.audio.sampler; return (${expr}); })()`);

/**
 * Wrap s.trigger so each hit records the phase it was handed plus the clock
 * the voice actually starts on — opts.time for scheduled loop hits, or
 * immediate() for live ones (the same fallback PadSampler.#when uses).
 */
const installBeatSpy = (page) =>
  page.evaluate(`(() => {
    const s = globalThis.__jam.audio.sampler;
    globalThis.__beatSpy = [];
    const orig = s.trigger.bind(s);
    s.trigger = (id, opts) => {
      globalThis.__beatSpy.push({
        id,
        voiceId: opts?.id,
        phase: opts?.phase,
        cycle: opts?.cycle,
        at: opts?.time ?? globalThis.Tone.immediate(),
        // Live hits phase off audibleTime() — the speaker clock — which on a
        // high-latency output sits latency+lookAhead behind immediate().
        // Comparing sess at 'at' would read that pipeline gap as a grid
        // error, so the check samples sess on the same clock the phase did.
        aud: opts?.time == null ? globalThis.__jam.audio.engine.audibleTime() : null,
      });
      return orig(id, opts);
    };
  })()`);

/**
 * Wrap-distance between the handed phase and the session position at the
 * voice's own start clock. A phase sampled at now() while the voice starts
 * at immediate() shows up as a full lookAhead lead — the 3bbea7f break.
 */
const phaseLockErr = (page, prefix) =>
  page.evaluate(`(() => {
    const tr = globalThis.Tone.getTransport();
    const hit = [...(globalThis.__beatSpy || [])].reverse().find(
      (e) => e.id === 'boombap' && String(e.voiceId || '').startsWith(${JSON.stringify(prefix)}),
    );
    if (!hit || !Number.isFinite(hit.phase)) return null;
    const steps = Math.max(1, Math.round(globalThis.__jam.noteSteps || 16));
    const ticksPerStep = (tr.PPQ || 192) / 4;
    const stepSec = 15 / (tr.bpm.value || 96);
    const cycle = Number.isFinite(hit.cycle) && hit.cycle > 0 ? hit.cycle : steps * stepSec;
    const sess = ((((tr.getTicksAtTime(hit.aud ?? hit.at) / ticksPerStep) % steps) + steps) % steps) * stepSec;
    const d = (((hit.phase - sess) % cycle) + cycle) % cycle;
    return Math.min(d, cycle - d);
  })()`);

/**
 * A real pad press must enter the beat on the session grid, and a recorded
 * beat hold must replay on-grid too. Covers both directions: live taps go
 * through fireSample→sampleLoopClock, looped hits through LoopRecorder.
 */
async function beatGridCheck(page, rig) {
  await installBeatSpy(page);
  await page.evaluate(() => document.getElementById('btn-transport').click());
  await page.click('#host-pad-mode [data-padmode="sampler"]');
  await sleep(450);
  const box = await (await page.$('#host-sampler .sampler-pad[data-sample="boombap"]')).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await sleep(300);
  await page.mouse.up();
  const liveErr = await phaseLockErr(page, 'smp:');
  check(
    `${rig}: live BEAT tap locks to the session grid`,
    liveErr != null && liveErr < 0.015,
    `err=${liveErr == null ? 'n/a' : `${(liveErr * 1000).toFixed(1)}ms`}`,
  );
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(250);
  await page.mouse.down();
  await sleep(350);
  await page.mouse.up();
  await page.evaluate(() => document.getElementById('btn-loop').click());
  let loopErr = null;
  for (let i = 0; i < 24 && loopErr == null; i += 1) {
    await sleep(500);
    loopErr = await phaseLockErr(page, 'loop:');
  }
  check(
    `${rig}: recorded BEAT replay stays on-grid`,
    loopErr != null && loopErr < 0.015,
    `err=${loopErr == null ? 'n/a' : `${(loopErr * 1000).toFixed(1)}ms`}`,
  );
  await page.evaluate(() => document.getElementById('btn-transport').click());
}

try {
  // ---------------- Full rig ----------------
  const host = await openHost('?role=host');
  const boot = await counts(host);
  console.log(`full boot: ${JSON.stringify(boot)}`);
  check('full: setLite() exists', await sampler(host, `typeof s.setLite === 'function'`));

  // Native path: an untuned one-shot = exactly one buffer source, no grain.
  await host.evaluate(() => globalThis.__jam.audio.sampler.ensureLoaded?.());
  const t0 = await counts(host);
  const hit = await sampler(host, `s.trigger('brah', { id: 'probe:b1' })`);
  await sleep(300);
  const t1 = await counts(host);
  check(
    'full: brah tap plays a native source',
    hit === true && t1.bufStart - t0.bufStart === 1 && t1.gpStart === t0.gpStart,
    JSON.stringify({ hit, buf: t1.bufStart - t0.bufStart, gp: t1.gpStart - t0.gpStart }),
  );

  // Retuned pad lazily engages the grain engine.
  await host.evaluate(() => {
    const s = globalThis.__jam.audio.sampler;
    s.setParams('brah', { pitch: 4 });
    s.trigger('brah', { id: 'probe:b2' });
  });
  await sleep(400);
  const t2 = await counts(host);
  check('full: retuned pad builds GrainPlayer on demand', t2.gpStart > t1.gpStart, `gpStart ${t1.gpStart}→${t2.gpStart}`);
  await host.evaluate(() => globalThis.__jam.audio.sampler.resetParams('brah'));

  // BEAT stays a grain pad on the full rig (bpm tag → GrainPlayer).
  const beat = await sampler(host, `(() => { s.trigger('boombap', { id: 'smp:host:boombap:beat', phase: 0.5, cycle: 2 }); return s.syncOf('boombap'); })()`);
  await sleep(200);
  const t3 = await counts(host);
  check('full: BEAT keeps the grain engine (bpm pad)', t3.gpStart > t2.gpStart, `gpStart ${t2.gpStart}→${t3.gpStart}`);
  check('full: BEAT syncOf reports the loop window', beat && beat.loopEnd > beat.loopStart && beat.pos >= beat.loopStart - 0.05, JSON.stringify(beat));
  await host.evaluate(() => globalThis.__jam.audio.sampler.releasePad('boombap'));
  await sleep(300);
  check('full: releasePad cuts the BEAT voice', !(await sampler(host, `s.soundingIds.includes('boombap')`)));

  // Held gate pads loop the post-onset buffer: OMG must outlive its 3.63 s
  // file (pre-change a hold died at buffer end), and an owner-scoped
  // releasePad must still cut exactly that owner's voice. Owner 'host' —
  // any guest-named owner is dead-owned by the watchdog's first sweep.
  await host.evaluate(() => globalThis.__jam.audio.sampler.trigger('omg', { id: 'smp:host:omg:probe0' }));
  await sleep(4400);
  check('full: OMG hold sustains past buffer end (3.6s)', await sampler(host, `s.soundingIds.includes('omg')`));
  await host.evaluate(() => globalThis.__jam.audio.sampler.releasePad('omg', undefined, { owner: 'host' }));
  await sleep(400);
  check('full: owner-scoped releasePad cuts the OMG voice', !(await sampler(host, `s.soundingIds.includes('omg')`)));

  // Same for SCR105 on its native path (2.16 s file) — and on the grain
  // engine once retuned, where player.loop must hold it too.
  await host.evaluate(() => globalThis.__jam.audio.sampler.trigger('scratch105', { id: 'smp:host:scratch105:probe0' }));
  await sleep(2800);
  check('full: SCR105 hold sustains past buffer end (2.2s)', await sampler(host, `s.soundingIds.includes('scratch105')`));
  await host.evaluate(() => globalThis.__jam.audio.sampler.releasePad('scratch105', undefined, { owner: 'host' }));
  await sleep(400);
  check('full: owner-scoped releasePad cuts the SCR105 voice', !(await sampler(host, `s.soundingIds.includes('scratch105')`)));

  const sg0 = await counts(host);
  await host.evaluate(() => {
    const s = globalThis.__jam.audio.sampler;
    s.setParams('scratch105', { pitch: 3 });
    s.trigger('scratch105', { id: 'smp:host:scratch105:gr0' });
  });
  await sleep(2800);
  const sg1 = await counts(host);
  check(
    'full: retuned SCR105 sustains on the grain engine',
    sg1.gpStart > sg0.gpStart && (await sampler(host, `s.soundingIds.includes('scratch105')`)),
    JSON.stringify({ gp: sg1.gpStart - sg0.gpStart }),
  );
  await host.evaluate(() => {
    const s = globalThis.__jam.audio.sampler;
    s.releasePad('scratch105', undefined, { owner: 'host' });
    s.resetParams('scratch105');
  });
  await sleep(400);

  // A voiceId-less gate hit gets a killable anon lease — an unscoped
  // releasePad (and stopAll) can always end it.
  await host.evaluate(() => globalThis.__jam.audio.sampler.trigger('omg', {}));
  await sleep(200);
  const anon = await sampler(host, `s.leases().find((l) => l.leaseId.startsWith('smp:host:omg:anon'))`);
  check('full: voiceless gate hit owns an anon lease', anon && anon.owner === 'host' && anon.kind === 'live', JSON.stringify(anon));
  await host.evaluate(() => globalThis.__jam.audio.sampler.releasePad('omg'));
  await sleep(400);
  check('full: unscoped releasePad kills the anon voice', !(await sampler(host, `s.soundingIds.includes('omg')`)));

  // One-shots stay one-shots: BRAH ends itself at buffer end, never loops.
  await host.evaluate(() => globalThis.__jam.audio.sampler.trigger('brah', { id: 'probe:oneshot' }));
  await sleep(1100);
  check('full: one-shot ends itself (no loop)', !(await sampler(host, `s.soundingIds.includes('brah')`)));

  // Drum hits no longer run through the Tone.Player pool: start the
  // transport, count real buffer sources, expect zero Player.starts.
  await host.evaluate(() => document.getElementById('btn-transport').click());
  await sleep(2000);
  await host.evaluate(() => document.getElementById('btn-transport').click());
  const t4 = await counts(host);
  check(
    'drums: hits play native sources, never Tone.Player',
    t4.bufStart > t3.bufStart && t4.playerStart === t3.playerStart,
    JSON.stringify({ buf: t4.bufStart - t3.bufStart, players: t4.playerStart - t3.playerStart }),
  );
  // Live + looped beat hits must land on the session grid.
  await beatGridCheck(host, 'full');
  await host.close();

  // ---------------- Lite rig ----------------
  const lite = await openHost('?role=host&lite=1');
  const l0 = await counts(lite);
  console.log(`lite boot: ${JSON.stringify(l0)}`);
  await lite.evaluate(() => globalThis.__jam.audio.sampler.ensureLoaded?.());

  const lt0 = await counts(lite);
  const lhit = await sampler(lite, `s.trigger('brah', { id: 'probe:lb1' })`);
  await sleep(300);
  const lt1 = await counts(lite);
  check(
    'lite: brah tap plays a native source',
    lhit === true && lt1.bufStart - lt0.bufStart === 1 && lt1.gpStart === lt0.gpStart,
    JSON.stringify({ hit: lhit, buf: lt1.bufStart - lt0.bufStart, gp: lt1.gpStart - lt0.gpStart }),
  );

  // Lite BEAT: native looping voice — one start for the whole hold — with an
  // honest buffer position and a working gate release.
  const lb0 = await counts(lite);
  await lite.evaluate(() => globalThis.__jam.audio.sampler.trigger('boombap', { id: 'smp:host:boombap:lbeat', phase: 0.5, cycle: 2 }));
  await sleep(600);
  const lb1 = await counts(lite);
  const beatLit = await sampler(lite, `s.syncOf('boombap')`);
  check(
    'lite: BEAT loops natively (no grain ticks)',
    lb1.gpStart === lb0.gpStart && lb1.bufStart - lb0.bufStart === 1,
    JSON.stringify({ buf: lb1.bufStart - lb0.bufStart, gp: lb1.gpStart - lb0.gpStart }),
  );
  check('lite: BEAT sounding as a held gate pad', await sampler(lite, `s.soundingIds.includes('boombap')`));
  const posInWindow = beatLit && Number.isFinite(beatLit.pos) && beatLit.pos >= beatLit.loopStart - 0.05 && beatLit.pos <= beatLit.loopEnd + 0.05;
  check('lite: syncOf().pos is the honest buffer position', posInWindow, JSON.stringify(beatLit));
  await lite.evaluate(() => globalThis.__jam.audio.sampler.releasePad('boombap'));
  await sleep(350);
  check('lite: releasePad cuts the native BEAT voice', !(await sampler(lite, `s.soundingIds.includes('boombap')`)));

  // Lite SCR 105: bpm-locked gate pad plays natively with the vinyl rate —
  // and now loops its buffer, so the hold outlives the 2.16 s file.
  const ls0 = await counts(lite);
  await lite.evaluate(() => globalThis.__jam.audio.sampler.trigger('scratch105', { id: 'smp:host:scratch105:lite0' }));
  await sleep(2800);
  const scrSounding = await sampler(lite, `s.soundingIds.includes('scratch105')`);
  const ls1 = await counts(lite);
  check(
    'lite: SCR 105 gate pad loops natively past buffer end',
    scrSounding === true && ls1.gpStart === ls0.gpStart && ls1.bufStart - ls0.bufStart === 1,
    JSON.stringify({ sounding: scrSounding, buf: ls1.bufStart - ls0.bufStart, gp: ls1.gpStart - ls0.gpStart }),
  );
  await lite.evaluate(() => globalThis.__jam.audio.sampler.releasePad('scratch105'));
  await sleep(350);
  check('lite: SCR 105 release ends the voice', !(await sampler(lite, `s.soundingIds.includes('scratch105')`)));

  // Retuned non-bpm pad in lite: the hybrid rule sends it to GrainPlayer.
  const lf0 = await counts(lite);
  await lite.evaluate(() => {
    const s = globalThis.__jam.audio.sampler;
    s.setParams('fah', { pitch: 3 });
    s.trigger('fah', { id: 'probe:f3' });
  });
  await sleep(400);
  const lf1 = await counts(lite);
  check('lite: retuned pad engages the grain engine', lf1.gpStart > lf0.gpStart, `gpStart ${lf0.gpStart}→${lf1.gpStart}`);
  // Same grid-lock checks on the lean rig — its doubled lookAhead made the
  // phase-clock drift twice as audible.
  await beatGridCheck(lite, 'lite');
  await lite.close();
} finally {
  await browser.close();
}

console.log(results.every(Boolean) ? 'PASS' : 'FAIL');
process.exit(results.every(Boolean) ? 0 : 1);
