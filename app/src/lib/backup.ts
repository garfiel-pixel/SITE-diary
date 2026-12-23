/* Pre-upgrade backup for the Dexie v2 → v3 migration.
   Runs before Dexie opens the database: if the existing database is at
   IndexedDB version 20 (Dexie v2), reports, memo and settings are copied to
   a separate database so nothing is lost if the upgrade is interrupted.
   Photos are not touched by the additive migration and are not copied. */

const DB_NAME = "pavecon-site-diary";
const BACKUP_DB = "pavecon-site-diary-backup";
const IDB_V2 = 20; // Dexie multiplies its version by 10
const IDB_V3 = 30;

export interface PreV3Backup {
  key: "pre-v3";
  at: number;
  fromVersion: number;
  data: { reports?: unknown[]; memo?: unknown[]; settings?: unknown[] };
}

function openExisting(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME);
    } catch {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      /* The database did not exist; never create one just to inspect it. */
      try {
        req.transaction?.abort();
      } catch {
        /* ignore */
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

function readAll(db: IDBDatabase, store: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(store, "readonly");
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result as unknown[]);
      req.onerror = () => reject(req.error);
    } catch (err) {
      reject(err);
    }
  });
}

function openBackup(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(BACKUP_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("backups")) {
        db.createObjectStore("backups", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Copy reports, memo and settings before a v2 database is upgraded to v3. */
export async function backupBeforeV3(): Promise<boolean> {
  try {
    if (typeof indexedDB === "undefined") return false;
    const listed = await indexedDB.databases?.();
    if (listed && !listed.some((d) => d.name === DB_NAME)) return false;

    const current = await openExisting();
    if (!current) return false;
    const version = current.version;
    if (version < IDB_V2 || version >= IDB_V3) {
      current.close();
      return false;
    }

    const data: PreV3Backup["data"] = {};
    for (const store of ["reports", "memo", "settings"] as const) {
      if (current.objectStoreNames.contains(store)) {
        data[store] = await readAll(current, store);
      }
    }
    current.close();

    const backupDb = await openBackup();
    await new Promise<void>((resolve, reject) => {
      const tx = backupDb.transaction("backups", "readwrite");
      tx.objectStore("backups").put({
        key: "pre-v3",
        at: Date.now(),
        fromVersion: version,
        data,
      } satisfies PreV3Backup);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    backupDb.close();
    return true;
  } catch {
    /* Backup failure must never block the app from booting. */
    return false;
  }
}

export async function readPreV3Backup(): Promise<PreV3Backup | null> {
  try {
    const listed = await indexedDB.databases?.();
    if (listed && !listed.some((d) => d.name === BACKUP_DB)) return null;
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      const req = indexedDB.open(BACKUP_DB);
      req.onupgradeneeded = () => {
        try {
          req.transaction?.abort();
        } catch {
          /* ignore */
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    if (!db) return null;
    const row = await new Promise<PreV3Backup | null>((resolve) => {
      try {
        const tx = db.transaction("backups", "readonly");
        const req = tx.objectStore("backups").get("pre-v3");
        req.onsuccess = () => resolve((req.result as PreV3Backup | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    db.close();
    return row;
  } catch {
    return null;
  }
}

export async function downloadPreV3Backup(): Promise<boolean> {
  const backup = await readPreV3Backup();
  if (!backup) return false;
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `pavecon-site-diary-pre-v3-backup-${new Date(backup.at).toISOString().slice(0, 10)}.json`;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
