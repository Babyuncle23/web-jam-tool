/**
 * Guest sync probe: a real host + guest session on the dev server, with
 * 120ms ± 50ms injected inbound latency on the guest's 'host:pulse'
 * listener. Wire pulses arrive every 4th step carrying the ABSOLUTE step —
 * a naive anchor yanks the playhead backward on every late packet, so the
 * check counts carrier re-anchors (--loop-delay writes) during a jittered
 * window: they may only happen at boundaries, never per-packet.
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

  // Count carrier re-anchors on the guest's own rhythm strip.
  await guest.evaluate(() => {
    window.__anchors = 0;
    window.__running = new Set();
    const strip = document.querySelector('.rhythm-strip');
    const orig = strip.style.setProperty.bind(strip.style);
    strip.style.setProperty = (k, v, p) => {
      if (k === '--loop-delay') window.__anchors += 1;
      return orig(k, v, p);
    };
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
    sockState: (() => { const s = globalThis.__jam?.socket?.socket; return s ? { id: s.id, conn: s.connected } : null; })(),
    anchors: window.__anchors,
    alwaysRunning: !window.__running.has(false),
    runningNow: document.querySelector('.rhythm-strip')?.classList.contains('is-running') ?? null,
  }));
  console.log('guest metrics:', JSON.stringify(res));

  check('guest received wire pulses', res.pulses >= 8, `${res.pulses}`);
  /* ~2 pulses/sec at 120bpm × 9s ≈ 18 packets; with the latency-compensated
     anchor, only start/boundary pulses retune the carrier — not ~18 yanks. */
  check('carrier re-anchors stay rare under jitter', res.anchors <= 5, `${res.anchors}`);
  check('carrier stays is-running throughout', res.alwaysRunning && res.runningNow === true);
} finally {
  await hostBrowser.close();
  await guestBrowser.close();
}
console.log(fails ? `\n${fails} FAIL` : '\nGUEST SYNC OK');
process.exitCode = fails ? 1 : 0;
