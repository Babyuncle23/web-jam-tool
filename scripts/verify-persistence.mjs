/**
 * Persistence E2E: IndexedDB autosave + "Continue last jam", empty-start
 * protection, the My Jams library (save / rename / load / delete / 20-slot
 * cap / replace-oldest), the #jam=v1. share link, .doggo.json export+import
 * with live-guest resync and host Undo, and the export sheet at mobile
 * viewports (portrait scroll + landscape #btn-save).
 *
 * Usage: node scripts/verify-persistence.mjs   (server on :43117)
 */
import { readdirSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { encodeSession, decodeSession, encodeJamUrl } from '../src/state/session-codec.js';

const BASE_URL = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SHOTS = new URL('./shots/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const DOWNLOADS = join(SHOTS, 'jam-downloads');
mkdirSync(DOWNLOADS, { recursive: true });
// Clear leftovers from previous runs — the download checks pick by name.
import { rmSync } from 'node:fs';
for (const name of readdirSync(DOWNLOADS)) {
  if (name.endsWith('.doggo.json') || name.endsWith('.crdownload')) rmSync(join(DOWNLOADS, name));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : JSON.stringify(actual) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}${want === undefined ? '' : ` (want ${JSON.stringify(want)})`}`);
};
const within = (name, actual, lo, hi) => {
  const ok = actual >= lo && actual <= hi;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual} (want ${lo}..${hi})`);
};

const loopTotal = `(() => {
  const loops = window.__jam?.audio?.loops;
  if (!loops) return 0;
  let total = 0;
  for (const recorder of loops.values()) total += recorder.notes().length;
  return total;
})()`;

const readAutosave = `(() => new Promise((resolve) => {
  const req = indexedDB.open('doggojam', 1);
  req.onerror = () => resolve(null);
  req.onsuccess = () => {
    const db = req.result;
    if (![...db.objectStoreNames].includes('meta')) return resolve(null);
    const get = db.transaction('meta', 'readonly').objectStore('meta').get('autosave');
    get.onsuccess = () => resolve(get.result ?? null);
    get.onerror = () => resolve(null);
  };
}))()`;

const wipeStores = `(() => new Promise((resolve) => {
  const del = indexedDB.deleteDatabase('doggojam');
  del.onsuccess = del.onerror = del.onblocked = () => {
    localStorage.removeItem('doggojam:autosave');
    localStorage.removeItem('doggojam:jams');
    resolve();
  };
}))()`;

function firePointer(type, pointerId, x, y) {
  const pad = document.getElementById('host-pad');
  const rect = pad.getBoundingClientRect();
  pad.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      clientX: rect.left + rect.width * x,
      clientY: rect.top + rect.height * (1 - y),
      bubbles: true,
      pointerType: 'touch',
      isPrimary: pointerId === 1,
      pressure: 0.5,
    }),
  );
}

async function recordTap(page) {
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(150);
  await page.evaluate(firePointer, 'pointerdown', 1, 0.4, 0.6);
  await sleep(350);
  await page.evaluate(firePointer, 'pointerup', 1, 0.4, 0.6);
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(150);
}

/** A real user edit set: scale chip, bpm step, one recorded take. */
async function makeEdits(page) {
  await page.evaluate(() => document.querySelector('#harmony-row [data-scale="minor"]')?.click());
  await page.evaluate(() => document.querySelector('[data-bpm-step="1"]')?.click());
  await recordTap(page);
}

async function bootHostPage(browser, { viewport = { width: 1280, height: 800 }, url = `${BASE_URL}/?role=host` } = {}) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  page.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await page.goto(url, { waitUntil: 'networkidle2' });
  await page.waitForSelector('#splash-start');
  await page.evaluate(() => document.getElementById('splash-start').click());
  await page.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  return page;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-backgrounding-occluded-windows'],
});

/* ---------- 1. autosave → reload → Continue last jam ---------- */
{
  const prep = await browser.newPage();
  await prep.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await prep.evaluate(wipeStores);
  await prep.close();

  const host = await bootHostPage(browser);
  await makeEdits(host);
  await sleep(3300); // the 2.5 s debounce must have landed
  const saved = await host.evaluate(readAutosave);
  check('autosave written after edits', Boolean(saved?.json), true);
  const doc = decodeSession(saved.json);
  check('autosave scale', doc.scale, 'minor');
  check('autosave bpm', doc.bpm, 121);
  check('autosave notes', doc.players.find((p) => p.playerId === 'host')?.events.length >= 2, true);

  // ?role=host auto-enters — the picker (and its cards) need a bare URL.
  await host.goto(BASE_URL, { waitUntil: 'networkidle2' });
  await host.waitForSelector('#role-resume:not([hidden])', { timeout: 15000 });
  const cardText = await host.evaluate(() => document.getElementById('role-resume').textContent);
  check('continue card names the jam', /Minor/.test(cardText), true);
  await host.evaluate(() => document.querySelector('#role-resume .btn--primary').click());
  await host.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  check('continued scale', await host.evaluate(() => window.__jam.harmony.scale), 'minor');
  check('continued bpm', await host.evaluate(() => window.__jam.bpm), 121);
  check('continued notes', await host.evaluate(loopTotal) >= 1, true);

  /* ---------- 2. empty-start protection ---------- */
  const savedAfterContinue = await host.evaluate(readAutosave);
  const clean = await bootHostPage(browser);
  await sleep(3300); // no edits — the stored autosave must survive intact
  check('clean boot flags no edits', await clean.evaluate(() => window.__jam.userEdited), false);
  const stillSaved = await clean.evaluate(readAutosave);
  check('autosave untouched by clean boot', JSON.parse(stillSaved.json).scale === 'minor' && stillSaved.savedAt >= savedAfterContinue.savedAt - 1, true);
  await clean.close();

  /* ---------- 3. My Jams library ---------- */
  await host.bringToFront();
  await host.evaluate(() => document.getElementById('btn-export').click());
  await host.waitForSelector('#host-export-sheet:not([hidden])');
  await host.evaluate(() => document.getElementById('jam-save').click());
  await host.waitForSelector('#jam-library:not([hidden]) .jam-row', { timeout: 10000 });
  const rowName = await host.evaluate(() => document.querySelector('#jam-library .jam-row__name').value);
  check('auto-named slot', /Minor · 121 BPM/.test(rowName), true);

  // Rename via the text input.
  await host.evaluate(() => {
    const input = document.querySelector('#jam-library .jam-row__name');
    input.value = 'Rainy loop';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(400);
  const renamed = await host.evaluate(() => document.querySelector('#jam-library .jam-row__name').value);
  check('rename lands in the row', renamed, 'Rainy loop');

  // Load reverts a later edit.
  await host.evaluate(() => document.querySelector('#harmony-row [data-scale="major"]')?.click());
  await host.evaluate(() => document.querySelector('#jam-library .jam-row .btn--ghost').click()); // Load
  await sleep(600);
  check('jam load restores scale', await host.evaluate(() => window.__jam.harmony.scale), 'minor');

  // Delete removes the row and the slot.
  await host.evaluate(() => [...document.querySelectorAll('#jam-library .jam-row .btn--ghost')].pop().click());
  await sleep(400);
  check('slot deleted', await host.evaluate(() => document.querySelectorAll('#jam-library .jam-row').length), 0);

  // 20-slot cap → honest message + replace-oldest affordance.
  await host.evaluate(async () => {
    const { saveJam } = await import('/src/state/jam-storage.js');
    const json = JSON.stringify((await import('/src/state/session-codec.js')).encodeSession(window.__jam.sessionSnapshot()));
    for (let i = 0; i < 20; i += 1) await saveJam(`jam ${i}`, json);
  });
  await host.evaluate(() => document.getElementById('jam-save').click());
  await host.waitForSelector('#jam-replace:not([hidden])', { timeout: 10000 });
  const errorText = await host.evaluate(() => document.getElementById('export-error').textContent);
  check('cap message shown', /full \(20\/20\)/.test(errorText), true);
  await host.evaluate(() => document.getElementById('jam-replace').click());
  await sleep(500);
  check('replace-oldest kept 20', await host.evaluate(() => document.querySelectorAll('#jam-library .jam-row').length), 20);
  // Tidy the library back down for later checks.
  await host.evaluate(async () => {
    const { listJams, deleteJam } = await import('/src/state/jam-storage.js');
    for (const jam of await listJams()) await deleteJam(jam.id);
  });

  /* ---------- 4. #jam=v1. share link ---------- */
  const shareUrl = await host.evaluate(
    async () => `${location.origin}${location.pathname}#jam=${await (await import('/src/state/session-codec.js')).encodeJamUrl(window.__jam.sessionSnapshot())}`,
  );
  check('share payload shape', /#jam=v1\.[A-Za-z0-9_-]+$/.test(shareUrl), true);
  const fresh = await browser.newPage();
  await fresh.setViewport({ width: 1280, height: 800 });
  fresh.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await fresh.goto(shareUrl, { waitUntil: 'networkidle2' });
  /* Bare #jam now goes straight to host — no role screen, no shared card. */
  await fresh.waitForFunction(() => Boolean(window.__jam), { timeout: 30000 });
  check('shared link opens host view', await fresh.evaluate(() => document.body.dataset.view), 'host');
  check('shared splash idle (tappable)', await fresh.evaluate(() => document.getElementById('audio-splash').dataset.phase), 'idle');
  check('shared jam hydrated pre-audio', await fresh.evaluate(() => window.__jam.harmony.scale), 'minor');
  check('shared hash kept for reload', await fresh.evaluate(() => /#jam=v1\./.test(location.hash)), true);
  await fresh.evaluate(() => document.getElementById('splash-start').click());
  await fresh.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  check('shared notes', await fresh.evaluate(loopTotal) >= 1, true);
  await fresh.close();

  /* ---------- 5. .doggo.json export + import + guest resync + undo ---------- */
  const cdp = await host.createCDPSession();
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS });
  await host.evaluate(() => document.getElementById('jam-save-file').click());
  let file = null;
  for (let i = 0; i < 40 && !file; i += 1) {
    await sleep(250);
    file = readdirSync(DOWNLOADS).find((name) => name.endsWith('.doggo.json'));
  }
  check(`file downloaded (${file || 'none'})`, Boolean(file), true);
  if (file) {
    const fileDoc = decodeSession(readFileSync(join(DOWNLOADS, file), 'utf8'));
    check('file decodes', fileDoc.scale, 'minor');
    check('file keeps host track', fileDoc.players.filter((player) => player.playerId === 'host').length, 1);
  }

  // A guest tab joins before the file load — it must see the swap live.
  const code = await host.evaluate(() => window.__jam.code);
  const guest = await browser.newPage();
  await guest.setViewport({ width: 1280, height: 800 });
  guest.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await guest.goto(`${BASE_URL}/?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
  await guest.waitForFunction(() => Boolean(window.__jam?.bpm), { timeout: 30000 });
  await host.bringToFront();

  // Craft a file whose state provably differs (bpm 99, pentatonic, one bass note).
  const foreign = {
    bpm: 99, root: 'A', scale: 'pentatonic', noteSteps: 16, drumSteps: 16,
    drums: { kick: [{ on: true }] },
    players: [{ playerId: 'touring', events: [
      { voiceId: 'x', step: 2, type: 'on', x: 0.5, y: 0.5, mode: 'single', instrument: 'bass', direction: 'down', degree: 0 },
      { voiceId: 'x', step: 6, type: 'up', x: 0.5, y: 0.5, mode: 'single', instrument: 'bass', direction: 'up', degree: 0 },
    ] }],
  };
  const filePath = join(DOWNLOADS, 'foreign.doggo.json');
  writeFileSync(filePath, JSON.stringify(encodeSession(foreign)));
  const input = await host.$('#jam-file-input');
  await input.uploadFile(filePath);
  await sleep(900);
  check('file load swapped bpm', await host.evaluate(() => window.__jam.bpm), 99);
  check('file load swapped scale', await host.evaluate(() => window.__jam.harmony.scale), 'pentatonic');
  const saved1 = await host.evaluate(() => window.__jam.loopFor('saved:1')?.notes().length ?? -1);
  check('peer became saved:1 with notes', saved1, 1);
  await sleep(600);
  check('guest saw the new bpm', await guest.evaluate(() => window.__jam.bpm), 99);
  check('guest saw the new scale', await guest.evaluate(() => window.__jam.harmony.scale), 'pentatonic');
  const guestNotes = await guest.evaluate(() => window.__jam.playerNotes);
  check('guest mirrors saved:1', guestNotes['saved:1'], 1);

  // Host undo rolls the whole file load back.
  await host.evaluate(() => document.getElementById('btn-loop-undo').click());
  await sleep(600);
  check('undo drops the loaded track', await host.evaluate(() => window.__jam.loopFor('saved:1')?.notes().length ?? 0), 0);
  await guest.close();
  await host.close();
}

/* ---------- 6. export sheet at mobile viewports ---------- */
{
  const page = await bootHostPage(browser, { viewport: { width: 390, height: 844 } });
  await page.evaluate(() => document.getElementById('btn-export').click());
  await page.waitForSelector('#host-export-sheet:not([hidden])');
  await sleep(300);
  const reached = await page.evaluate(() => {
    const card = document.querySelector('#host-export-sheet .fx-sheet__card');
    card.scrollTop = card.scrollHeight;
    const done = document.getElementById('export-close').getBoundingClientRect();
    return done.bottom <= innerHeight + 1 && done.top >= 0;
  });
  check('390×844: every block reachable', reached, true);
  await page.close();

  // The landscape chrome rules are gated on pointer:coarse — emulate touch.
  const phone = await browser.newPage();
  await phone.emulate({
    viewport: { width: 844, height: 390, isMobile: true, hasTouch: true, isLandscape: true },
    userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
  });
  phone.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await phone.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
  await phone.waitForSelector('#splash-start');
  await phone.evaluate(() => document.getElementById('splash-start').click());
  await phone.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  const topbarHidden = await phone.evaluate(() => getComputedStyle(document.querySelector('.host-app > .topbar')).display === 'none');
  check('844×390: topbar hidden', topbarHidden, true);
  const saveVisible = await phone.evaluate(() => {
    const button = document.getElementById('btn-save');
    return button && getComputedStyle(button).display !== 'none';
  });
  check('844×390: #btn-save visible', saveVisible, true);
  await phone.evaluate(() => document.getElementById('btn-save').click());
  await phone.waitForSelector('#host-export-sheet:not([hidden])');
  await sleep(300);
  const scrolled = await phone.evaluate(() => {
    const card = document.querySelector('#host-export-sheet .fx-sheet__card');
    card.scrollTop = card.scrollHeight;
    const done = document.getElementById('export-close').getBoundingClientRect();
    return done.bottom <= innerHeight + 1 && done.top >= 0;
  });
  check('844×390: sheet opens + scrolls to Done', scrolled, true);
  await phone.close();
}

/* ---------- 7. ?role=host#jam= deep link: splash idle, hydrated, no hang ---------- */
{
  // Seed an autosave the link load must NOT clobber (decision 3A).
  const seed = await browser.newPage();
  await seed.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await seed.evaluate(wipeStores);
  await seed.evaluate(async () => {
    const { writeAutosave } = await import('/src/state/jam-storage.js');
    const { encodeSession } = await import('/src/state/session-codec.js');
    await writeAutosave(
      JSON.stringify(
        encodeSession({ bpm: 77, root: 'D', scale: 'minor', noteSteps: 16, drumSteps: 16, players: [] }),
      ),
    );
  });
  await seed.close();

  const snap = {
    bpm: 99, root: 'A', scale: 'pentatonic', noteSteps: 16, drumSteps: 16,
    drums: { kick: [{ on: true }] },
    players: [{ playerId: 'host', events: [
      { voiceId: 'v', step: 0, type: 'on', x: 0.4, y: 0.5, mode: 'single', instrument: 'synth', direction: 'up', degree: 2 },
      { voiceId: 'v', step: 4, type: 'up', x: 0.4, y: 0.5, mode: 'single', instrument: 'synth', direction: 'down', degree: 2 },
    ] }],
  };
  const payload = await encodeJamUrl(snap);

  const deep = await browser.newPage();
  await deep.setViewport({ width: 1280, height: 800 });
  deep.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await deep.goto(`${BASE_URL}/?role=host#jam=${payload}`, { waitUntil: 'networkidle2' });
  // __jam lands at the end of createHostView — hydrate has already run.
  await deep.waitForFunction(() => Boolean(window.__jam), { timeout: 30000 });
  check('deep link: splash phase idle (not loading)', await deep.evaluate(() => document.getElementById('audio-splash').dataset.phase), 'idle');
  check('deep link: Start button visible (no hang)', await deep.evaluate(() => !document.getElementById('splash-start').hidden), true);
  check('deep link: splash names the loaded jam', await deep.evaluate(() => /Loaded “/.test(document.getElementById('splash-detail').textContent)), true);
  check('deep link: DOM hydrated pre-audio', await deep.evaluate(() => window.__jam?.bpm === 99 && document.getElementById('root-name')?.textContent === 'A'), true);
  check('deep link: no audio until the tap', await deep.evaluate(() => Boolean(window.__jam?.audio)), false);
  // The 1.2 s debounce window comes and goes — no write may happen.
  await sleep(1600);
  const seedAfter = await deep.evaluate(readAutosave);
  check('3A: link load leaves autosave alone', decodeSession(seedAfter.json).bpm === 77, true);
  await deep.evaluate(() => document.getElementById('splash-start').click());
  await deep.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  check('deep link: scale after tap', await deep.evaluate(() => window.__jam.harmony.scale), 'pentatonic');
  check('deep link: notes landed', await deep.evaluate(loopTotal) >= 1, true);
  // Draining the parked hydrate is still not an edit.
  await sleep(1600);
  check('3A: post-audio autosave still intact', decodeSession((await deep.evaluate(readAutosave)).json).bpm === 77, true);
  check('3A: still no edit flagged', await deep.evaluate(() => window.__jam.userEdited), false);
  // A real edit flips it — and the debounced autosave now writes.
  await deep.evaluate(() => document.querySelector('#harmony-row [data-scale="major"]')?.click());
  check('3A: real edit flags dirty', await deep.evaluate(() => window.__jam.userEdited), true);
  await sleep(1600);
  check('3A: autosave lands after edit', decodeSession((await deep.evaluate(readAutosave)).json).scale === 'major', true);
  // Background session dial: the room opens without blocking boot.
  await deep.waitForFunction(() => (window.__jam?.code || '').length >= 4, { timeout: 30000 });
  check('deep link: session opened in background', await deep.evaluate(() => document.getElementById('host-socket-status').dataset.state), 'online');
  await deep.close();
}

/* ---------- 7b. bare #jam= link → straight to host; junk suffix tolerated ---------- */
{
  const snap = {
    bpm: 88, root: 'F', scale: 'major', noteSteps: 16, drumSteps: 16,
    players: [{ playerId: 'host', events: [
      { voiceId: 'v', step: 0, type: 'on', x: 0.4, y: 0.5, mode: 'single', instrument: 'synth', direction: 'up', degree: 0 },
      { voiceId: 'v', step: 8, type: 'up', x: 0.4, y: 0.5, mode: 'single', instrument: 'synth', direction: 'down', degree: 0 },
    ] }],
  };
  const payload = await encodeJamUrl(snap);

  // Bare #jam link (no ?role=) — the entry a shared messenger link produces.
  const bare = await browser.newPage();
  await bare.setViewport({ width: 390, height: 844 });
  bare.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await bare.goto(`${BASE_URL}/#jam=${payload}`, { waitUntil: 'networkidle2' });
  await bare.waitForFunction(() => Boolean(window.__jam), { timeout: 30000 });
  check('bare #jam: straight to host view', await bare.evaluate(() => document.body.dataset.view), 'host');
  check('bare #jam: splash idle (no hang)', await bare.evaluate(() => document.getElementById('audio-splash').dataset.phase), 'idle');
  check('bare #jam: hydrated (bpm 88, root F)', await bare.evaluate(() => window.__jam?.bpm === 88 && document.getElementById('root-name')?.textContent === 'F'), true);
  check('bare #jam: no audio until tap', await bare.evaluate(() => Boolean(window.__jam?.audio)), false);
  await bare.close();

  // Messenger-appended junk after the payload must not kill the link — one
  // page reloaded per suffix (fewer targets, same coverage).
  const junk = await browser.newPage();
  await junk.setViewport({ width: 390, height: 844 });
  junk.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  for (const [tag, suffix] of [['utm', '&utm_source=chat'], ['2nd fragment', '#more'], ['trailing %20', '%20']]) {
    await junk.goto(`${BASE_URL}/#jam=${payload}${suffix}`, { waitUntil: 'networkidle2' });
    await junk.waitForFunction(() => Boolean(window.__jam) || document.body.dataset.view === 'role', { timeout: 30000 });
    check(`bare #jam +${tag}: still opens host`, await junk.evaluate(() => document.body.dataset.view), 'host');
    check(`bare #jam +${tag}: hydrated`, await junk.evaluate(() => window.__jam?.bpm === 88), true);
  }
  await junk.close();

  // A truly broken link lands on a visible error, never a silent role screen.
  const broke = await browser.newPage();
  await broke.setViewport({ width: 390, height: 844 });
  broke.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await broke.goto(`${BASE_URL}/#jam=v1.corrupt-payload`, { waitUntil: 'networkidle2' });
  await broke.waitForFunction(() => document.body.dataset.view, { timeout: 30000 });
  const err = await broke.evaluate(() => ({
    view: document.body.dataset.view,
    text: document.getElementById('join-error')?.textContent ?? '',
    visible: Boolean(document.getElementById('join-error')?.offsetParent) || getComputedStyle(document.getElementById('join-error') ?? document.body).display !== 'none',
  }));
  check('broken #jam: visible error, no hang', err.view === 'role' && err.text.length > 0 && err.visible, true);
  await broke.close();
}

/* ---------- 8. autoplay stall → 3 s watchdog returns a tappable Start ---------- */
{
  const stall = await browser.newPage();
  await stall.setViewport({ width: 1280, height: 800 });
  stall.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await stall.evaluateOnNewDocument(() => {
    globalThis.__stallAudio = true;
    const proto = AudioContext.prototype;
    const orig = proto.resume;
    proto.resume = function patchedResume() {
      return globalThis.__stallAudio ? new Promise(() => {}) : orig.call(this);
    };
  });
  const payload = await encodeJamUrl({ bpm: 90, root: 'C', scale: 'major', players: [] });
  await stall.goto(`${BASE_URL}/#jam=${payload}`, { waitUntil: 'networkidle2' });
  /* Bare #jam goes straight to host — the splash Start tap is the real
     gesture path; with resume() stalled the watchdog must hand the splash
     back instead of hanging. */
  await stall.waitForFunction(() => Boolean(window.__jam), { timeout: 30000 });
  await stall.waitForFunction(() => document.getElementById('audio-splash').dataset.phase === 'idle', { timeout: 15000 });
  await stall.evaluate(() => document.getElementById('splash-start').click());
  await sleep(4500); // > 3 s watchdog
  check('stall: splash back to idle', await stall.evaluate(() => document.getElementById('audio-splash').dataset.phase), 'idle');
  check('stall: Start re-enabled', await stall.evaluate(() => !document.getElementById('splash-start').hidden && !document.getElementById('splash-start').disabled), true);
  await stall.evaluate(() => { globalThis.__stallAudio = false; });
  await stall.evaluate(() => document.getElementById('splash-start').click());
  await stall.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  check('stall: retry after gesture starts audio', await stall.evaluate(() => window.__jam.bpm), 90);
  await stall.close();
}

/* ---------- 9. malformed links + hashchange ---------- */
{
  const role = await browser.newPage();
  role.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await role.goto(`${BASE_URL}/#jam=v1.bogus`, { waitUntil: 'networkidle2' });
  await sleep(600);
  check('bad link: join-error shown', await role.evaluate(() => {
    const e = document.getElementById('join-error');
    return !e.hidden && /broken or truncated/.test(e.textContent);
  }), true);
  check('bad link: hash cleared', await role.evaluate(() => location.hash), '');
  // Regex-miss payload (messenger-mangled + char) → same honest error.
  await role.goto(`${BASE_URL}/#jam=v1.bad+chars`, { waitUntil: 'networkidle2' });
  await sleep(600);
  check('mangled link: join-error shown', await role.evaluate(() => {
    const e = document.getElementById('join-error');
    return !e.hidden && /broken or truncated/.test(e.textContent);
  }), true);
  // Pasting a link into the open tab paints the card — no reload needed.
  const payload = await encodeJamUrl({ bpm: 88, root: 'E', scale: 'dorian', players: [] });
  await role.evaluate((p) => { location.hash = `#jam=${p}`; }, payload);
  await role.waitForSelector('#role-shared:not([hidden])', { timeout: 10000 });
  check('hashchange: card appears', /Dorian|88 BPM/.test(await role.evaluate(() => document.getElementById('role-shared').textContent)), true);
  // ?role=host + bad link → honest error on the picker, never a hang.
  await role.close();
  const badDeep = await browser.newPage();
  badDeep.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await badDeep.goto(`${BASE_URL}/?role=host#jam=v1.zzz`, { waitUntil: 'networkidle2' });
  await sleep(600);
  check('bad deep link: role screen + visible error', await badDeep.evaluate(
    () => document.body.dataset.view === 'role' && /broken or truncated/.test(document.getElementById('join-error')?.textContent || ''),
  ), true);
  check('bad deep link: hash cleared', await badDeep.evaluate(() => location.hash), '');
  await badDeep.close();
  // A good link pasted over a RUNNING host hydrates in place.
  const live = await browser.newPage();
  live.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await live.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
  await live.waitForSelector('#host-screen:not([hidden])', { timeout: 20000 });
  const livePayload = await encodeJamUrl({ bpm: 140, root: 'G', scale: 'major', players: [] });
  await live.evaluate((p) => { location.hash = `#jam=${p}`; }, livePayload);
  await live.waitForFunction(() => window.__jam?.bpm === 140, { timeout: 10000 });
  check('hashchange on host: hydrated', true, true);
  check('hashchange on host: hash cleared', await live.evaluate(() => location.hash), '');
  await live.close();
}

/* ---------- 10. share panel: insecure context, CompressionStream, paste ---------- */
{
  const page = await bootHostPage(browser);
  // Insecure LAN simulation: no share/clipboard APIs at all.
  await page.evaluate(() => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  });
  await page.evaluate(() => document.getElementById('btn-export').click());
  await page.waitForSelector('#host-export-sheet:not([hidden])');
  await page.waitForSelector('#share-panel:not([hidden])', { timeout: 10000 });
  check('share panel: URL prefilled', await page.evaluate(() => document.getElementById('share-link-url').value.includes('#jam=v1.')), true);
  check('share panel: field is selectable', await page.evaluate(() => getComputedStyle(document.getElementById('share-link-url')).userSelect === 'text'), true);
  await page.evaluate(() => document.getElementById('share-link-copy').click());
  await sleep(400);
  check('insecure copy: status (not error) reports', await page.evaluate(() => {
    const s = document.getElementById('export-status');
    const e = document.getElementById('export-error');
    return !s.hidden && /copied|Copy the link/.test(s.textContent) && (e.hidden || !e.textContent);
  }), true);
  // QR toggle — small links keep the button.
  await page.evaluate(() => document.getElementById('share-link-qr').click());
  await page.waitForFunction(() => !document.getElementById('share-link-qrbox').hidden, { timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelector('#share-link-qrbox img, #share-link-qrbox canvas') || /unavailable/.test(document.getElementById('share-link-qrbox').textContent),
    { timeout: 25000 },
  );
  check('share panel: QR renders or reports', true, true);

  // Paste jam — both the URL form and raw JSON hydrate.
  const pasteUrl = `${BASE_URL}/#jam=${await encodeJamUrl({ bpm: 66, root: 'F', scale: 'minor', players: [] })}`;
  await page.evaluate((u) => {
    document.getElementById('jam-paste').value = u;
    document.getElementById('jam-paste-load').click();
  }, pasteUrl);
  await page.waitForFunction(() => window.__jam?.bpm === 66, { timeout: 10000 });
  check('paste jam: URL form', true, true);
  const rawJson = JSON.stringify(encodeSession({ bpm: 55, root: 'B', scale: 'major', players: [] }));
  await page.evaluate((j) => {
    document.getElementById('jam-paste').value = j;
    document.getElementById('jam-paste-load').click();
  }, rawJson);
  await page.waitForFunction(() => window.__jam?.bpm === 55, { timeout: 10000 });
  check('paste jam: JSON form', true, true);
  check('paste jam: input cleared', await page.evaluate(() => document.getElementById('jam-paste').value), '');

  // Oversized file rejected BEFORE reading.
  const bigPath = join(DOWNLOADS, 'big.doggo.json');
  writeFileSync(bigPath, 'x'.repeat(600 * 1024));
  const fileInput = await page.$('#jam-file-input');
  await fileInput.uploadFile(bigPath);
  await sleep(500);
  check('oversized file: rejected pre-read', await page.evaluate(() => /too large/.test(document.getElementById('export-error').textContent)), true);
  check('oversized file: jam untouched', await page.evaluate(() => window.__jam.bpm), 55);
  await page.close();

  // No CompressionStream: explicit fallback, zero unhandled rejections.
  const noCS = await browser.newPage();
  noCS.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  const rejections = [];
  await noCS.evaluateOnNewDocument(() => {
    window.CompressionStream = undefined;
    window.__rej = [];
    window.addEventListener('unhandledrejection', (e) => window.__rej.push(String(e.reason)));
  });
  await noCS.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
  await noCS.waitForSelector('#splash-start');
  await noCS.evaluate(() => document.getElementById('splash-start').click());
  await noCS.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  await noCS.evaluate(() => document.getElementById('btn-export').click());
  await noCS.waitForSelector('#host-export-sheet:not([hidden])');
  await sleep(800);
  check('no CompressionStream: share panel hidden', await noCS.evaluate(() => document.getElementById('share-panel').hidden), true);
  check('no CompressionStream: fallback status', await noCS.evaluate(() => /newer browser|\.doggo\.json/.test(document.getElementById('export-status').textContent)), true);
  check('no CompressionStream: no unhandled rejections', await noCS.evaluate(() => window.__rej.length), 0);
  await noCS.close();
}

/* ---------- 11. POST /api/download ---------- */
{
  const payloadJson = JSON.stringify(encodeSession({ bpm: 88, root: 'E', scale: 'major', players: [] }));
  const res = await fetch(`${BASE_URL}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'tést 🎵', payload: payloadJson }),
  });
  check('download: status', res.status, 200);
  check('download: octet-stream', (res.headers.get('content-type') || '').includes('application/octet-stream'), true);
  check('download: nosniff', res.headers.get('x-content-type-options'), 'nosniff');
  check('download: attachment filename', /\.doggo\.json"/.test(res.headers.get('content-disposition') || ''), true);
  const body = await res.text();
  check('download: body round-trips decodeSession', decodeSession(body).bpm, 88);
  check('download: canonical re-encode (v1 doc)', JSON.parse(body).v === 1, true);

  const big = await fetch(`${BASE_URL}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'x', payload: 'x'.repeat(520 * 1024) }),
  });
  check('download: >512KB rejected', big.status, 413);
  const bad = await fetch(`${BASE_URL}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'x', payload: 'not a jam' }),
  });
  check('download: bad JSON rejected', bad.status, 400);

  // Browser path: mobile emulation — no file-share → form POST inside the
  // hidden iframe must land a real download without killing the socket.
  const mobile = await browser.newPage();
  mobile.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await mobile.emulate({
    viewport: { width: 390, height: 844, isMobile: true, hasTouch: true },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  });
  await mobile.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
  await mobile.waitForSelector('#splash-start');
  await mobile.evaluate(() => document.getElementById('splash-start').click());
  await mobile.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  // Desktop Chrome emulating a phone still answers canShare() — stub the
  // share APIs out so the .doggo.json save takes the server POST branch.
  await mobile.evaluate(() => {
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
  });
  const mcdp = await mobile.createCDPSession();
  await mcdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS });
  const before = new Set(readdirSync(DOWNLOADS));
  await mobile.evaluate(() => document.getElementById('btn-export').click());
  await mobile.waitForSelector('#host-export-sheet:not([hidden])');
  await mobile.evaluate(() => document.getElementById('jam-save-file').click());
  let posted = null;
  for (let i = 0; i < 60 && !posted; i += 1) {
    await sleep(250);
    posted = readdirSync(DOWNLOADS).find((n) => n.endsWith('.doggo.json') && !before.has(n) && !n.endsWith('.crdownload'));
  }
  check('mobile POST: .doggo.json downloaded', Boolean(posted), true);
  if (posted) check('mobile POST: file decodes', JSON.parse(readFileSync(join(DOWNLOADS, posted), 'utf8')).v === 1 && Boolean(decodeSession(readFileSync(join(DOWNLOADS, posted), 'utf8'))), true);
  check('mobile POST: socket survived', await mobile.evaluate(() => window.__jam.socket.connected), true);
  check('mobile POST: status line', await mobile.evaluate(() => /Download started|opened|copied/i.test(document.getElementById('export-status').textContent)), true);
  await mobile.close();
}

/* ---------- 12. jam-storage: deleteDatabase recovery + honest failure ---------- */
{
  const page = await bootHostPage(browser);
  await page.evaluate(async () => {
    const { saveJam } = await import('/src/state/jam-storage.js');
    await saveJam('pre-kill', '{}');
  });
  // deleteDatabase while our handle is open must not hang (onversionchange
  // frees it) — then ops reopen or mirror to localStorage.
  const deleted = await page.evaluate(() => Promise.race([
    new Promise((resolve) => {
      const d = indexedDB.deleteDatabase('doggojam');
      d.onsuccess = d.onerror = d.onblocked = () => resolve('done');
    }),
    new Promise((resolve) => setTimeout(() => resolve('stuck'), 8000)),
  ]));
  check('storage: deleteDatabase never blocks', deleted, 'done');
  const after = await page.evaluate(async () => {
    const { saveJam, readJam } = await import('/src/state/jam-storage.js');
    const r = await saveJam('post-kill', '{"x":1}');
    const back = r.ok ? await readJam(r.jam.id) : null;
    return { ok: r.ok, json: back?.json ?? null };
  });
  check('storage: save recovers after kill', after.ok, true);
  check('storage: jam readable', after.json, '{"x":1}');
  // Both stores broken → the result must be honest, never a fake ok:true.
  // deleteDatabase first so the cached dbPromise is dropped, then stub both
  // backends — the write must surface ok:false instead of pretending.
  const doomed = await page.evaluate(async () => {
    const { saveJam } = await import('/src/state/jam-storage.js');
    const origOpen = indexedDB.open;
    const origSet = Storage.prototype.setItem;
    indexedDB.open = () => {
      const req = {};
      setTimeout(() => req.onerror?.(), 0);
      return req;
    };
    Storage.prototype.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
    try {
      await new Promise((res) => {
        const d = indexedDB.deleteDatabase('doggojam');
        d.onsuccess = d.onerror = d.onblocked = res;
      });
      return await saveJam('doomed', '{}');
    } finally {
      indexedDB.open = origOpen;
      Storage.prototype.setItem = origSet;
    }
  });
  check('storage: total failure reports ok:false', doomed.ok === false && doomed.reason === 'error', true);
  await page.close();
}

/* ---------- 13. share controls: ≥44px + no horizontal overflow ---------- */
{
  for (const [w, h] of [[320, 568], [390, 844]]) {
    const p = await bootHostPage(browser, { viewport: { width: w, height: h } });
    await p.evaluate(() => document.getElementById('btn-export').click());
    await p.waitForSelector('#host-export-sheet:not([hidden])');
    await sleep(500);
    check(`${w}×${h}: no horizontal overflow`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    const short = await p.evaluate(() => {
      const nodes = [
        ...document.querySelectorAll('#share-panel .btn, #jam-paste-load, #jam-copy-json, #share-link-url, #jam-paste'),
      ];
      return nodes
        .filter((n) => n.offsetParent !== null)
        .filter((n) => n.getBoundingClientRect().height < 44)
        .map((n) => n.id || n.className);
    });
    check(`${w}×${h}: share controls ≥44px`, short, []);
    await p.close();
  }
}

await browser.close();
const pass = results.every(Boolean);
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
