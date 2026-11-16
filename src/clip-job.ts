const DB_NAME = "SafeCallRecorderClip";
const STORE = "jobs";

export type ClipJobRecord = {
  id: string;
  name: string;
  createdAt: number;
  mime?: string;
  bytes?: ArrayBuffer;
  sessionId?: string;
  bitrate?: number;
  durationHintMs?: number;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("打不开剪辑数据"));
  });
}

function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = run(tx.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("剪辑数据读写失败"));
      })
  );
}

export async function saveClipJob(job: ClipJobRecord): Promise<void> {
  const existing = await withStore<ClipJobRecord[]>("readonly", (store) => store.getAll());
  const stale = existing.filter((item) => item.id !== job.id && Date.now() - item.createdAt > 6 * 60 * 60 * 1000);
  await withStore("readwrite", (store) => {
    for (const item of stale) store.delete(item.id);
    return store.put(job);
  });
}

export function loadClipJob(id: string): Promise<ClipJobRecord | undefined> {
  return withStore<ClipJobRecord | undefined>("readonly", (store) => store.get(id));
}
