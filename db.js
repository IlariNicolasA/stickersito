// Almacenamiento temporal de videos en IndexedDB (compartido entre background, bridge y editor).
const DB_NAME = 'stickersito';
const STORE = 'media';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => { db.close(); resolve(req ? req.result : undefined); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error); };
  });
}

export async function putMedia(blob, meta = {}) {
  const id = crypto.randomUUID();
  await withStore('readwrite', (st) => st.put({ id, blob, meta, created: Date.now() }));
  return id;
}

export function getMedia(id) {
  return withStore('readonly', (st) => st.get(id));
}

export function deleteMedia(id) {
  return withStore('readwrite', (st) => st.delete(id));
}

export function cleanupOld(maxAgeMs = 6 * 3600 * 1000) {
  const limit = Date.now() - maxAgeMs;
  return withStore('readwrite', (st) => {
    const cur = st.openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      if (c.value.created < limit) c.delete();
      c.continue();
    };
    return null;
  });
}
