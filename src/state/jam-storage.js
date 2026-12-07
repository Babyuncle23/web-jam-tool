/**
 * Browser persistence for jam snapshots — IndexedDB with a synchronous
 * localStorage emergency lane.
 *
 * Autosave lives in two places at once: the `meta` object store (written
 * by the debounced autosave) and `localStorage['doggojam:autosave']`
 * (written by the debounced save AND by the pagehide/visibilitychange
 * emergency path, which must stay synchronous). readAutosave() returns
 * whichever copy is fresher by savedAt — a tab killed inside the debounce
 * window still leaves its last edit behind.
 *
 * Every call is wrapped: private mode, disabled storage and quota errors
 * degrade to nulls/{ok:false} instead of throwing into the UI.
 */

export const JAM_SLOTS = 20;

const DB_NAME = 'doggojam';
const DB_VERSION = 1;
const LS_AUTOSAVE = 'doggojam:autosave';
const LS_JAMS = 'doggojam:jams';

/* ---------------- localStorage helpers ---------------- */

function lsGet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Quota or a blocked store — the IndexedDB copy still stands.
    return false;
  }
}

function lsRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage is best-effort.
  }
}

/* ---------------- IndexedDB plumbing ---------------- */

let dbPromise;

function openDb() {
  if (dbPromise !== undefined) return dbPromise;
  if (typeof indexedDB === 'undefined') return (dbPromise = Promise.resolve(null));
  dbPromise = new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('jams')) db.createObjectStore('jams', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function reqDone(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idb(store, mode, run) {
  const db = await openDb();
  if (!db) return undefined;
  try {
    return await reqDone(run(db.transaction(store, mode).objectStore(store)));
  } catch {
    return undefined;
  }
}

/* ---------------- autosave (IDB mirror + emergency key) ---------------- */

/** Fire-and-forget write; returns a promise callers may await in tests. */
export async function writeAutosave(json, savedAt = Date.now()) {
  const record = { key: 'autosave', savedAt, json };
  await idb('meta', 'readwrite', (store) => store.put(record));
  // The mirror keeps savedAt fresh — a later emergency write only wins
  // when the debounced save never landed.
  lsSet(LS_AUTOSAVE, { savedAt, json });
  return record;
}

/** Synchronous emergency lane — safe to call inside pagehide. */
export function writeEmergency(json, savedAt = Date.now()) {
  return lsSet(LS_AUTOSAVE, { savedAt, json });
}

export async function readAutosave() {
  const fromIdb = await idb('meta', 'readonly', (store) => store.get('autosave'));
  const fromLs = lsGet(LS_AUTOSAVE);
  const pick = [fromIdb, fromLs]
    .filter((item) => item && typeof item.json === 'string' && Number.isFinite(Number(item.savedAt)))
    .sort((a, b) => Number(b.savedAt) - Number(a.savedAt))[0];
  return pick ? { savedAt: Number(pick.savedAt), json: pick.json } : null;
}

export async function clearAutosave() {
  await idb('meta', 'readwrite', (store) => store.delete('autosave'));
  lsRemove(LS_AUTOSAVE);
}

/** Ask once per session for durable storage — quiet about denials. */
export function persistStorage() {
  try {
    navigator.storage?.persist?.().catch(() => {});
  } catch {
    // Not critical — autosave still works, just evictable.
  }
}

/* ---------------- My Jams library ---------------- */

function newJamId() {
  return `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function lsJams() {
  const map = lsGet(LS_JAMS);
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

async function useIdb() {
  return (await openDb()) != null;
}

export async function listJams() {
  if (await useIdb()) {
    const all = (await idb('jams', 'readonly', (store) => store.getAll())) ?? [];
    return all
      .filter((jam) => jam && typeof jam.id === 'string')
      .sort((a, b) => Number(a.savedAt) - Number(b.savedAt))
      .map(({ id, name, savedAt }) => ({ id, name, savedAt }));
  }
  return Object.values(lsJams())
    .filter((jam) => jam && typeof jam.id === 'string')
    .sort((a, b) => Number(a.savedAt) - Number(b.savedAt))
    .map(({ id, name, savedAt }) => ({ id, name, savedAt }));
}

export async function readJam(id) {
  if (await useIdb()) {
    const jam = await idb('jams', 'readonly', (store) => store.get(id));
    return jam && typeof jam.json === 'string' ? jam : null;
  }
  const jam = lsJams()[id];
  return jam && typeof jam.json === 'string' ? jam : null;
}

export async function saveJam(name, json, { savedAt = Date.now() } = {}) {
  const existing = await listJams();
  if (existing.length >= JAM_SLOTS) return { ok: false, reason: 'full' };
  const jam = { id: newJamId(), name: String(name || 'Jam'), savedAt, json };
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.put(jam));
  else {
    const map = lsJams();
    map[jam.id] = jam;
    if (!lsSet(LS_JAMS, map)) return { ok: false, reason: 'error' };
  }
  return { ok: true, jam };
}

/** Overwrite the oldest slot in place — keeps the library at 20 entries. */
export async function replaceOldest(name, json, { savedAt = Date.now() } = {}) {
  const existing = await listJams();
  if (!existing.length) return saveJam(name, json, { savedAt });
  const oldest = existing[0];
  const jam = { id: oldest.id, name: String(name || 'Jam'), savedAt, json };
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.put(jam));
  else {
    const map = lsJams();
    map[jam.id] = jam;
    lsSet(LS_JAMS, map);
  }
  return { ok: true, jam };
}

export async function renameJam(id, name) {
  const jam = await readJam(id);
  if (!jam) return { ok: false, reason: 'missing' };
  const next = { ...jam, name: String(name || jam.name) };
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.put(next));
  else {
    const map = lsJams();
    map[id] = next;
    lsSet(LS_JAMS, map);
  }
  return { ok: true };
}

export async function deleteJam(id) {
  if (await useIdb()) await idb('jams', 'readwrite', (store) => store.delete(id));
  const map = lsJams();
  if (map[id]) {
    delete map[id];
    lsSet(LS_JAMS, map);
  }
  return { ok: true };
}
