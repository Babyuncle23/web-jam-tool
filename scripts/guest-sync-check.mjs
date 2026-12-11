/**
 * Guest sync probe: a real host + guest session on the dev server, with
 * 120ms ± 50ms injected inbound latency on the guest's 'host:pulse'
 * listener. Wire pulses arrive every 4th step carrying the ABSOLUTE step —
 * a naive anchor yanks the playhead backward on every late packet. The
 * playhead is rAF-driven now (the delay is rewritten every frame), so the
 * check measures the user-visible invariant instead of write counts: on
 * each --loop-delay write it computes the carrier's rendered position
 * before and after the write at the animation's current time — a jump
 * over half a step is a visible yank, which must never happen per-packet.
 *
 * Usage: node scripts/guest-sync-check.mjs  (dev server on :43117)
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Two separate browser processes, one page each — a second tab in the same
   browser would background the host, and host.js parks its transport on
   visibilitychange→hidden (beginPark), which freezes the pulse stream the
   probe is measuring. Real usage is two devices anyway. */
const launch = () =>
  puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    protocolTimeout: 60000,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
const hostBrowser = await launch();
const guestBrowser = await launch();

let fails = 0;
const check = (name, ok, detail = '') => {
  if (!ok) fails += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
};

try {
  /* ---- host ---------------------------------------------------------- */
  const host = await hostBrowser.newPage();
  host.on('pageerror', (e) => console.log(`  [host pageerror] ${e.message}`));
  host.on('dialog', (d) => { console.log(`  [host dialog] ${d.type()}: ${d.message()}`); d.dismiss().catch(() => {}); });
  await host.setViewport({ width: 390, height: 844 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await host.waitForFunction('document.body.dataset.view === "host" && Boolean(globalThis.__jam)', { timeout: 20000, polling: 500 });
  await host.click('#splash-start');
  await host.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000, polling: 500 });
  const joinUrl = await host.evaluate(() => globalThis.__jam.joinUrl);
  const code = new URL(joinUrl).searchParams.get('code');
  check('host join url carries a session code', /^[A-Z0-9]{4}$/.test(code ?? ''), code);

  // Start transport while the host is still the only page — avoids a
  // renderer stall we see when toggling it right after a guest joins.
  await host.evaluate(() => {
    if (!globalThis.__jam?.audio?.engine?.transportRunning) document.getElementById('btn-transport')?.click();
  });
  const transportOn = await host
    .waitForFunction(() => Boolean(globalThis.__jam?.audio?.engine?.transportRunning), { timeout: 10000, polling: 250 })
    .then(() => true).catch(() => false);
  check('host transport running', transportOn);

  /* ---- guest ------------------------------------------------------------ */
  const guest = await guestBrowser.newPage();
  guest.on('pageerror', (e) => console.log(`  [guest pageerror] ${e.message}`));
  guest.on('dialog', (d) => { console.log(`  [guest dialog] ${d.type()}: ${d.message()}`); d.dismiss().catch(() => {}); });
  guest.on('console', (m) => { if (m.type() === 'error') console.log(`  [guest console] ${m.text()}`); });
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await guest.waitForFunction('document.body.dataset.view === "controller" && Boolean(globalThis.__jam)', { timeout: 30000, polling: 500 });

  /* Inject 120ms ± 50ms inbound latency: socket.io dispatches inbound
     packets through `onevent` — wrap it so every host:pulse packet lands
     70–170ms late, exactly the volatile-wire conditions that used to make
     the carrier saw-tooth. */
  const wrapped = await guest.evaluate(() => {
    const sock = globalThis.__jam?.socket?.socket;
    if (!sock || typeof sock.onevent !== 'function') return { ok: false, why: 'no raw socket' };
    window.__pulses = 0;
    window.__pkts = {};
    window.__pulseTrace = true; // controller's per-pulse diag (lag/target/clock)
    const orig = sock.onevent.bind(sock);
    sock.onevent = (packet) => {
      const n = packet?.data?.[0];
      window.__pkts[n] = (window.__pkts[n] || 0) + 1;
      if (n === 'host:pulse') {
        window.__pulses += 1;
        return setTimeout(() => orig(packet), 120 + (Math.random() * 100 - 50));
      }
      return orig(packet);
    };
    return { ok: true };
  });
  check('guest pulse path wrapped for latency injection', wrapped.ok, JSON.stringify(wrapped));

  /* Instrument the host: count every socket.pulse() call (reliable vs
     volatile) so we can tell "host never emits" from "wire drops". */
  await host.evaluate(() => {
    const js = globalThis.__jam.socket;
    const orig = js.pulse.bind(js);
    window.__sent = { reliable: 0, volatile: 0 };
    js.pulse = (step, opts = {}) => {
      window.__sent[opts.reliable ? 'reliable' : 'volatile'] += 1;
      return orig(step, opts);
    };
  });
  const hostState = await host.evaluate(() => {
    const raw = globalThis.__jam?.audio?.engine?.tone?.getContext?.().rawContext;
    return {
      peers: document.querySelector('[id*="peer"], .peers, [class*="peer"]')?.textContent ?? null,
      ctx: raw?.state ?? null, now: raw?.currentTime ?? null,
      ticks0: globalThis.__jam?.audio?.engine?.tone?.getTransport?.().ticks ?? null,
      vis: document.visibilityState,
    };
  });
  console.log('  host state:', JSON.stringify(hostState));
  // Headless backgrounds the host tab once the guest opens — its audio
  // clock can suspend, freezing transport.ticks and every Draw-scheduled
  // pulse. Nudge the context back to life for the probe.
  await host.evaluate(() => globalThis.__jam?.audio?.engine?.tone?.getContext?.().rawContext?.resume?.());
  await sleep(800);
  const hostState2 = await host.evaluate(() => {
    const e = globalThis.__jam?.audio?.engine;
    const t = e?.tone?.getTransport?.();
    const raw = e?.tone?.getContext?.().rawContext;
    return {
      ctx: raw?.state, now: raw?.currentTime, toneNow: e?.tone?.now?.(),
      tstate: t?.state, seconds: t?.seconds, ticks: t?.ticks, bpm: t?.bpm?.value, ppq: t?.PPQ,
      drumRunning: e && Object.keys(e.drums ?? {}).length ? 'obj' : null,
    };
  });
  console.log('  host after resume:', JSON.stringify(hostState2));

  // Notes sheet open gives the guest something to extrapolate on.
  const health = await guest.evaluate(() => ({
    vis: document.visibilityState, view: document.body.dataset.view,
    btn: Boolean(document.getElementById('controller-notes')),
    pulses: window.__pulses ?? -1,
  })).catch((e) => ({ evalErr: e.message }));
  console.log('  guest health:', JSON.stringify(health));
  await guest.evaluate(() => document.getElementById('controller-notes')?.click());
  await guest.waitForFunction('!document.getElementById("controller-notes-sheet").hidden', { timeout: 10000, polling: 500 });

  // Watch the guest carrier's RENDERED position each frame — under the
  // rAF transform drive the metric is the frame-to-frame jump in the
  // playhead's on-screen position (what the user sees), regardless of
  // which mechanism wrote it.
  await guest.evaluate(() => {
    window.__anchors = 0;
    window.__yanks = 0;
    window.__yankLog = [];
    window.__maxJump = 0;
    window.__running = new Set();
    const strip = document.querySelector('.rhythm-strip');
    const carrier = strip.querySelector('.rhythm-strip__carrier');
    const track = strip.querySelector('.rhythm-strip__track') || strip;
    const n = () => Math.max(1, parseFloat(getComputedStyle(strip).getPropertyValue('--steps')) || 16);
    const posNow = () => {
      const w = track.getBoundingClientRect().width;
      const m = getComputedStyle(carrier).transform.match(/matrix\(([^)]+)\)/);
      if (!w || !m) return null;
      const frac = parseFloat(m[1].split(',')[4]) / w + 1; // translateX ∈ [-w, 0] → pos ∈ [0, n)
      return ((frac % 1) + 1) % 1 * n();
    };
    const ls = () => parseFloat(getComputedStyle(strip).getPropertyValue('--loop-seconds')) || 0;
    /* The animation's own timing state, so a yank can be told apart:
       currentTime written wrong vs a transform/duration glitch. */
    const animInfo = () => {
      const a = carrier.getAnimations?.()[0];
      if (!a) return null;
      return { ct: +(a.currentTime ?? 0).toFixed(1), dur: +(a.effect?.getComputedTiming?.().duration ?? 0).toFixed(1), ps: a.playState };
    };
    let last = null;
    let lastLs = 0;
    let lastFrameAt = 0;
    const frame = (now) => {
      const pos = posNow();
      const curLs = ls();
      /* A starved rAF (main thread busy >~100ms) shows the carrier frozen
         then catching up — that diff is accumulated advance, not a
         per-write yank. Only diff adjacent frames. */
      const adjacent = now - lastFrameAt <= 100;
      lastFrameAt = now;
      if (pos != null && last != null && adjacent) {
        const d = Math.abs(pos - last);
        const jump = Math.min(d, n() - d);
        window.__maxJump = Math.max(window.__maxJump, Math.round(jump * 100) / 100);
        if (jump > 0.5) {
          window.__yanks += 1;
          const dbg = globalThis.__jam?.dbg ?? {};
          window.__yankLog.push(`${Math.round(now)}ms ${last.toFixed(2)}->${pos.toFixed(2)} ls ${lastLs}->${curLs} anim ${JSON.stringify(animInfo())} clk ${JSON.stringify(dbg)}`);
        }
      }
      if (pos != null) { last = pos; lastLs = curLs; window.__samples = (window.__samples ?? 0) + 1; }
      if (window.__watch) requestAnimationFrame(frame);
    };
    window.__watch = true;
    requestAnimationFrame(frame);
    new MutationObserver(() => {
      window.__running.add(strip.classList.contains('is-running'));
    }).observe(strip, { attributes: true, attributeFilter: ['class'] });
  });

  await sleep(9000); // ~18 volatile pulses at 120bpm (one every 4 steps)
  const sent = await host.evaluate(() => ({
    sent: window.__sent,
    peers: document.querySelector('[id*="peer"], .peers, [class*="peer"]')?.textContent ?? null,
    ticks: globalThis.__jam?.audio?.engine?.tone?.getTransport?.().ticks ?? null,
  }));
  console.log('host metrics:', JSON.stringify(sent));
  const res = await guest.evaluate(() => ({
    pulses: window.__pulses,
    pkts: window.__pkts,
    trace: globalThis.__pulseTrace,
    sockState: (() => { const s = globalThis.__jam?.socket?.socket; return s ? { id: s.id, conn: s.connected } : null; })(),
    samples: (window.__watch = false, window.__samples ?? 0),
    yanks: window.__yanks,
    yankLog: window.__yankLog,
    maxJump: window.__maxJump,
    alwaysRunning: !window.__running.has(false),
    runningNow: document.querySelector('.rhythm-strip')?.classList.contains('is-running') ?? null,
  }));
  console.log('guest metrics:', JSON.stringify(res));

  check('guest received wire pulses', res.pulses >= 8, `${res.pulses}`);
  /* ~2 pulses/sec at 120bpm × 9s ≈ 18 packets; the slew-corrected clock may
     re-seek every frame but must never produce a visible (>0.5-step) yank —
     warmup rebases and pulse slews are both capped under the gate, so the
     budget is now ZERO: even the initial anchor must converge quietly. */
  check('carrier never yanks under jitter', res.yanks === 0, `yanks=${res.yanks} maxJump=${res.maxJump} frames=${res.samples}`);
  check('carrier stays is-running throughout', res.alwaysRunning && res.runningNow === true);
} finally {
  await hostBrowser.close();
  await guestBrowser.close();
}
console.log(fails ? `\n${fails} FAIL` : '\nGUEST SYNC OK');
process.exitCode = fails ? 1 : 0;
