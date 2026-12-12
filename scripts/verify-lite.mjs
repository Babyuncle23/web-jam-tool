/**
 * Lite-mode smoke: the role-screen toggle, ?lite= override, trimmed FX
 * sliders in the More sheets on host and guest, and the lite flag in
 * host:state.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollExpr(page, expression, { timeout = 20000, interval = 250 } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await page.evaluate(expression);
    if (last?.ok) return last;
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms: ${JSON.stringify(last)}`);
}

async function openHost(browser, url) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`host pageerror: ${e.message}`));
  await page.setViewport({ width: 1360, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await pollExpr(page, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await page.click('#splash-start');
  await pollExpr(page, '({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })');
  return page;
}

/** Selects the instrument, opens its More sheet, and reads the FX sliders. */
const hostFx = (page, inst) =>
  page.evaluate(`(async () => {
    document.querySelector('#instrument-row [data-instrument="${inst}"]')?.click();
    await new Promise((r) => setTimeout(r, 80));
    document.querySelector('#instrument-cards [data-more="${inst}"]')?.click();
    await new Promise((r) => setTimeout(r, 60));
    const ids = [...document.querySelectorAll('#host-fx-sliders [data-fx]')].map((i) => i.dataset.fx);
    const sliders = document.querySelectorAll('#host-fx-sliders .fx-slider').length;
    document.getElementById('host-fx-sheet').hidden = true;
    return { fx: ids, sliders };
  })()`);

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  // Role screen: the toggle exists and carries the ?lite= hint.
  const role = await browser.newPage();
  await role.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  const roleUi = await role.evaluate(`({
    check: Boolean(document.getElementById('role-lite')),
    label: document.getElementById('btn-role-host')?.textContent,
    checked: document.getElementById('role-lite')?.checked,
  })`);
  console.log('role screen:', JSON.stringify(roleUi));
  if (!roleUi.check) errors.push('role screen: no #role-lite checkbox');
  await role.close();

  // Full host: full slider sets in the More sheet; the lite pill is the
  // interactive Full↔Lite toggle (reads "full").
  const full = await openHost(browser, `${BASE}/?role=host&lite=0`);
  const fullUi = await full.evaluate(`({
    pill: (() => { const p = document.getElementById('host-lite-pill'); return { text: p?.textContent?.trim(), disabled: p?.getAttribute('aria-disabled'), hidden: p?.hidden }; })(),
    drumFx: [...document.querySelectorAll('#host-drum-fx .fx-slider')].length,
    moreButtons: document.querySelectorAll('#instrument-cards .inst-card__more').length,
    qr: Boolean(document.querySelector('#host-qr img')),
    code: document.getElementById('host-code')?.textContent,
  })`);
  const fullInstFx = await hostFx(full, 'pad');
  const fullMaster = await full.evaluate(`(() => {
    document.getElementById('btn-master')?.click();
    const n = document.querySelectorAll('#host-master-sliders .fx-slider').length;
    document.getElementById('host-master-sheet').hidden = true;
    return n;
  })()`);
  console.log('full host:', JSON.stringify({ ...fullUi, instFx: fullInstFx, masterSliders: fullMaster }));
  if (fullUi.pill?.hidden || fullUi.pill?.text !== 'full' || fullUi.pill?.disabled === 'true') {
    errors.push(`full host: lite pill should read "full" and stay tappable, got ${JSON.stringify(fullUi.pill)}`);
  }
  if (fullInstFx.fx.length !== 2) errors.push(`full host: expected 2 pad fx sliders, got ${JSON.stringify(fullInstFx)}`);
  if (fullUi.drumFx !== 1) errors.push(`full host: expected 1 drum fx slider, got ${fullUi.drumFx}`);
  if (fullMaster !== 3) errors.push(`full host: expected 3 master sliders, got ${fullMaster}`);
  if (!fullUi.qr) errors.push('full host: QR image was never painted');
  if (!/^[A-Z2-9]{4}$/.test(fullUi.code || '')) errors.push(`full host: bad session code "${fullUi.code}"`);
  await full.close();

  // Lite host: instruments run dry (bass cutoff is the only surviving node)
  // and the UI shows no FX sliders — but MORE stays: the sheet still carries
  // the volume and octave sliders.
  const lite = await openHost(browser, `${BASE}/?role=host&lite=1`);
  const liteUi = await lite.evaluate(`({
    pill: (() => { const p = document.getElementById('host-lite-pill'); return { text: p?.textContent?.trim(), disabled: p?.getAttribute('aria-disabled'), hidden: p?.hidden }; })(),
    isLite: document.getElementById('host-screen')?.classList.contains('is-lite'),
    drumFx: [...document.querySelectorAll('#host-drum-fx .fx-slider')].length,
    moreVisible: [...document.querySelectorAll('#instrument-cards .inst-card__more')]
      .filter((b) => b.getClientRects().length > 0).length,
    ctlSliders: [...document.querySelectorAll('#instrument-cards .inst-card.is-on .inst-ctl .fx-slider')].length,
    masterSliders: (() => {
      document.getElementById('btn-master')?.click();
      const n = document.querySelectorAll('#host-master-sliders .fx-slider').length;
      document.getElementById('host-master-sheet').hidden = true;
      return n;
    })(),
  })`);
  console.log('lite host:', JSON.stringify(liteUi));
  if (liteUi.pill?.hidden || liteUi.pill?.text !== 'lite' || liteUi.pill?.disabled !== 'true') {
    errors.push(`lite host: lite pill should be a static badge, got ${JSON.stringify(liteUi.pill)}`);
  }
  if (!liteUi.isLite) errors.push('lite host: #host-screen missing .is-lite');
  const liteInstFx = await hostFx(lite, 'pad');
  if (liteInstFx.fx.length !== 0) {
    errors.push(`lite host: expected no instrument fx sliders, got ${JSON.stringify(liteInstFx)}`);
  }
  if (liteInstFx.sliders !== 2) {
    errors.push(`lite host: expected volume+octave sliders in the sheet, got ${liteInstFx.sliders}`);
  }
  if (liteUi.drumFx !== 0) {
    errors.push(`lite host: expected no drum fx sliders, got ${liteUi.drumFx}`);
  }
  if (liteUi.masterSliders !== 1) {
    errors.push(`lite host: expected only the volume master slider, got ${liteUi.masterSliders}`);
  }
  if (liteUi.moreVisible !== 0) errors.push(`lite host: portrait MORE must stay hidden (inline ctls own the card), got ${liteUi.moreVisible}`);
  if (liteUi.ctlSliders !== 2) errors.push(`lite host: active card must carry volume+octave inline, got ${liteUi.ctlSliders}`);
  // Kalimba must lose the ScriptProcessor reverse entirely.
  const kalimbaFx = await hostFx(lite, 'kalimba');
  console.log('lite kalimba fx sliders:', JSON.stringify(kalimbaFx));
  if (kalimbaFx.fx.includes('reverse')) errors.push('lite host: kalimba still shows reverse');

  // The deeper cuts: own pooled context (device rate, ~14 ms output buffer)
  // and a widened lookAhead window. The drums are the tradeoff — lite bakes
  // the full drum kit just like the full rig.
  const liteAudio = await lite.evaluate(`({
    rate: globalThis.__jam?.audio?.engine?.sampleRate,
    lookAhead: globalThis.__jam?.audio?.engine?.tone?.getContext?.().lookAhead,
    usingSamples: globalThis.__jam?.audio?.drums?.sampleState?.usingSamples,
    mode: globalThis.__jam?.audio?.drums?.sampleState?.mode,
    kit: globalThis.__jam?.audio?.drums?.sampleState?.kit,
    openhat: globalThis.__jam?.audio?.drums?.sampleState?.tracks?.openhat,
    kick: globalThis.__jam?.audio?.drums?.sampleState?.tracks?.kick,
  })`);
  console.log('lite audio:', JSON.stringify(liteAudio));
  if (!(liteAudio.rate > 0)) errors.push(`lite host: sampleRate ${liteAudio.rate}, expected a live device rate`);
  if (!(liteAudio.lookAhead >= 0.03)) errors.push(`lite host: lookAhead ${liteAudio.lookAhead}, expected ~0.035`);
  if (liteAudio.usingSamples !== true) errors.push('lite host: drum kit buffers did not load');
  if (liteAudio.mode !== 'kit') errors.push(`lite host: drums must run in kit mode, got ${liteAudio.mode}`);
  if (liteAudio.kit !== 'kit1') errors.push(`lite host: default kit must be kit1, got ${liteAudio.kit}`);
  // Kit-1 voices are local WAVs now — 'wav' means the decode landed.
  if (liteAudio.openhat !== 'wav') errors.push('lite host: the kit-1 open-hat buffer did not load');
  if (liteAudio.kick !== 'wav') errors.push('lite host: kick should play the kit-1 buffer');

  // Regression (chat-8 bug #1): on the lean rig the transport UI must MOVE —
  // the strip's carrier playhead, the pad pulse and the note-roll playhead
  // are all driven by highlightStep, which only runs through Tone.Draw on
  // the live context. A Draw bound to the parked context freezes every one
  // of them while the audio keeps playing.
  await lite.click('#btn-transport');
  await lite.click('#btn-notes');
  await sleep(300);
  try {
    await pollExpr(
      lite,
      `(() => {
        const strip = document.querySelector('.rhythm-strip');
        const carrier = strip?.querySelector('.rhythm-strip__carrier');
        const cs = carrier ? getComputedStyle(carrier) : null;
        const head = document.querySelector('#host-note-tape .roll__playhead');
        const pulse = document.getElementById('host-pad')?.classList.contains('is-pulsing');
        const step = globalThis.__jam?.audio?.drums?.currentStep ?? -1;
        const running = Boolean(strip?.classList.contains('is-running') && cs?.animationName === 'strip-loop');
        return { ok: running && step >= 0, running, anim: cs?.animationName, headShown: head && !head.hidden, pulse, step };
      })()`,
      { timeout: 6000 },
    );
  } catch (error) {
    errors.push(`lite host: transport UI frozen — ${error.message}`);
  }
  const paintFlow = await lite.evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const head = document.querySelector('#host-note-tape .roll__playhead');
    const t0 = head?.style.transform ?? '';
    await sleep(450);
    const t1 = head?.style.transform ?? '';
    const strip = document.querySelector('.rhythm-strip');
    const carrier = strip?.querySelector('.rhythm-strip__carrier');
    const cs = carrier ? getComputedStyle(carrier) : null;
    return { headShown: Boolean(head) && !head.hidden, t0, t1, running: strip?.classList.contains('is-running'), anim: cs?.animationName, pulse: document.getElementById('host-pad')?.classList.contains('is-pulsing') };
  })()`);
  console.log('lite transport paint:', JSON.stringify(paintFlow));
  if (!paintFlow.headShown || paintFlow.t0 === paintFlow.t1) {
    errors.push(`lite host: note-roll playhead did not advance (${paintFlow.t0} → ${paintFlow.t1})`);
  }
  if (!paintFlow.running || paintFlow.anim !== 'strip-loop') errors.push('lite host: strip carrier not animating');
  if (!paintFlow.pulse) errors.push('lite host: pad pulse never engaged');
  await lite.click('#host-notes-close');

  // Guest on the lite host sees no FX sliders either — lite exposes no FX
  // controls, but MORE still opens the volume/octave sheet.
  const code = await lite.evaluate(`document.getElementById('host-code').textContent`);
  const guest = await browser.newPage();
  guest.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');
  await sleep(400);
  const guestFx = await guest.evaluate(`(async () => {
    document.querySelector('#controller-cards [data-more="pad"]')?.click();
    await new Promise((r) => setTimeout(r, 60));
    const fx = [...document.querySelectorAll('#controller-fx-sliders [data-fx]')].map((i) => i.dataset.fx);
    const sliders = document.querySelectorAll('#controller-fx-sliders .fx-slider').length;
    document.getElementById('controller-fx-sheet').hidden = true;
    return {
      fx,
      sliders,
      isLite: document.getElementById('controller-screen')?.classList.contains('is-lite'),
      moreVisible: [...document.querySelectorAll('#controller-cards .inst-card__more')]
        .filter((b) => b.getClientRects().length > 0).length,
      ctlSliders: [...document.querySelectorAll('#controller-cards .inst-card.is-on .inst-ctl .fx-slider')].length,
      masterSliders: (() => {
        document.getElementById('controller-master')?.click();
        const n = document.querySelectorAll('#controller-master-sliders .fx-slider').length;
        document.getElementById('controller-master-sheet').hidden = true;
        return n;
      })(),
    };
  })()`);
  console.log('guest on lite host:', JSON.stringify(guestFx));
  if (guestFx.fx.length !== 0) {
    errors.push(`guest on lite host: expected no fx sliders, got ${JSON.stringify(guestFx.fx)}`);
  }
  if (guestFx.sliders !== 2) {
    errors.push(`guest on lite host: expected volume+octave sliders in the sheet, got ${guestFx.sliders}`);
  }
  if (guestFx.isLite !== true) errors.push('guest on lite host: missing .is-lite');
  if (guestFx.moreVisible !== 0) errors.push(`guest on lite host: portrait MORE must stay hidden, got ${guestFx.moreVisible}`);
  if (guestFx.ctlSliders !== 2) errors.push(`guest on lite host: active card must carry volume+octave inline, got ${guestFx.ctlSliders}`);
  if (guestFx.masterSliders !== 1) errors.push(`guest on lite host: expected only the volume master slider, got ${guestFx.masterSliders}`);
  await guest.close();
  await lite.close();
} finally {
  await browser.close();
}

if (errors.length) {
  console.error('FAIL:', errors.join('; '));
  process.exit(1);
}
console.log('verify-lite: OK');
