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
import { encodeSession, decodeSession } from '../src/state/session-codec.js';

const BASE_URL = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SHOTS = new URL('./shots/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const DOWNLOADS = join(SHOTS, 'jam-downloads');
mkdirSync(DOWNLOADS, { recursive: true });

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
  await fresh.waitForSelector('#role-shared:not([hidden])', { timeout: 15000 });
  const sharedText = await fresh.evaluate(() => document.getElementById('role-shared').textContent);
  check('shared card offers open', /Open shared jam\?/.test(sharedText) && /Minor/.test(sharedText), true);
  await fresh.evaluate(() => document.querySelector('#role-shared .btn--primary').click());
  await fresh.waitForFunction(() => Boolean(window.__jam?.audio), { timeout: 30000 });
  check('shared hash consumed', await fresh.evaluate(() => location.hash), '');
  check('shared jam restored', await fresh.evaluate(() => window.__jam.harmony.scale), 'minor');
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

await browser.close();
const pass = results.every(Boolean);
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
