// IndexedDB cache. Falls back to memory if IndexedDB is unavailable (some private modes).
const DB_NAME = 'chess-weakspots';
const DB_VERSION = 1;
const STORES = ['analysis', 'months'];

let dbPromise = null;
const memory = { analysis: new Map(), months: new Map() };
export let persistent = true;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') { persistent = false; resolve(null); return; }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (_) { persistent = false; resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { persistent = false; resolve(null); };
    req.onblocked = () => { persistent = false; resolve(null); };
  });
  return dbPromise;
}

function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r && r.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export async function get(store, key) {
  const db = await open();
  if (!db) return memory[store].get(key);
  try { return await tx(db, store, 'readonly', (s) => s.get(key)); } catch (_) { return memory[store].get(key); }
}

export async function put(store, key, value) {
  const db = await open();
  memory[store].set(key, value);
  if (!db) return;
  try { await tx(db, store, 'readwrite', (s) => s.put(value, key)); } catch (_) { /* quota etc.: keep in memory */ }
}

export async function clear(store) {
  const db = await open();
  memory[store].clear();
  if (!db) return;
  await tx(db, store, 'readwrite', (s) => s.clear());
}

export async function count(store) {
  const db = await open();
  if (!db) return memory[store].size;
  return tx(db, store, 'readonly', (s) => s.count());
}
