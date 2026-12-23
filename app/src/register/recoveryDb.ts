/* Dexie side of Safe Mode and backup/restore (R5, G25). Kept apart from the
   pure recovery.ts helpers so node --test can load those without a database. */

import { db } from "../db.ts";
import type { MemoRow, Report, SyncState } from "../db.ts";
import type {
  RegisterSyncState,
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "./types.ts";
import { rebuildBalances } from "./ledger.ts";
import {
  BACKUP_FORMAT,
  BACKUP_TABLES,
  BACKUP_VERSION,
  backupJson,
  buildRecoveryBundle,
  parseBackup,
  type BackupFile,
  type BackupTable,
  type RecoveryBundle,
} from "./recovery.ts";

const REPORT_STATES: readonly SyncState[] = ["draft", "saved", "uploading", "uploaded"];
const REGISTER_STATES: readonly RegisterSyncState[] = [
  "pending",
  "uploading",
  "uploaded",
  "failed",
];

function zeroReports(): Record<SyncState, number> {
  return { draft: 0, saved: 0, uploading: 0, uploaded: 0 };
}

function zeroRegister(): Record<RegisterSyncState, number> {
  return { pending: 0, uploading: 0, uploaded: 0, failed: 0 };
}

async function readStorage(): Promise<{
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}> {
  let usage: number | null = null;
  let quota: number | null = null;
  let persisted: boolean | null = null;
  try {
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    const est = await nav?.storage?.estimate?.();
    if (est) {
      usage = typeof est.usage === "number" ? est.usage : null;
      quota = typeof est.quota === "number" ? est.quota : null;
    }
    const p = await nav?.storage?.persisted?.();
    if (typeof p === "boolean") persisted = p;
  } catch {
    /* storage estimate unavailable: keep nulls */
  }
  return { usage, quota, persisted };
}

/** Collect the privacy-safe diagnostics bundle (no diary text, photos,
 *  worker names, tokens or prompts). */
export async function collectRecoveryBundle(): Promise<RecoveryBundle> {
  const [
    reports,
    photos,
    memo,
    settings,
    items,
    locations,
    levels,
    movements,
    counts,
    balances,
  ] = await Promise.all([
    db.reports.toArray(),
    db.photos.count(),
    db.memo.count(),
    db.settings.count(),
    db.stockItems.toArray(),
    db.stockLocations.toArray(),
    db.stockLevels.toArray(),
    db.stockMovements.toArray(),
    db.stockCounts.toArray(),
    db.stockBalances.count(),
  ]);

  const reportQueue = zeroReports();
  for (const r of reports) {
    if (REPORT_STATES.includes(r.syncState)) reportQueue[r.syncState] += 1;
  }
  const movementQueue = zeroRegister();
  for (const m of movements) {
    if (REGISTER_STATES.includes(m.syncState)) movementQueue[m.syncState] += 1;
  }
  const countQueue = zeroRegister();
  for (const c of counts) {
    if (REGISTER_STATES.includes(c.syncState)) countQueue[c.syncState] += 1;
  }
  const failedClientIds = [
    ...movements.filter((m) => m.syncState === "failed").map((m) => m.clientId),
    ...counts.filter((c) => c.syncState === "failed").map((c) => c.clientId),
  ];

  return buildRecoveryBundle({
    generatedAt: Date.now(),
    schemaVersion: db.verno,
    online:
      typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
        ? navigator.onLine
        : true,
    tables: {
      reports: reports.length,
      photos,
      memo,
      settings,
      stockItems: items.length,
      stockLocations: locations.length,
      stockLevels: levels.length,
      stockMovements: movements.length,
      stockCounts: counts.length,
      stockBalances: balances,
    },
    queue: {
      reports: reportQueue,
      movements: movementQueue,
      counts: countQueue,
    },
    failedClientIds,
    storage: await readStorage(),
  });
}

/** Logical export of diaries + register tables (photo blobs are counted, not
 *  embedded). */
export async function exportBackup(): Promise<{ json: string; backup: BackupFile }> {
  const [
    reports,
    memo,
    items,
    locations,
    levels,
    movements,
    counts,
    balances,
    photoCount,
  ] = await Promise.all([
    db.reports.toArray(),
    db.memo.toArray(),
    db.stockItems.toArray(),
    db.stockLocations.toArray(),
    db.stockLevels.toArray(),
    db.stockMovements.toArray(),
    db.stockCounts.toArray(),
    db.stockBalances.toArray(),
    db.photos.count(),
  ]);
  const backup: BackupFile = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    schemaVersion: db.verno,
    photoCount,
    data: {
      reports,
      memo,
      stockItems: items,
      stockLocations: locations,
      stockLevels: levels,
      stockMovements: movements,
      stockCounts: counts,
      stockBalances: balances,
    },
  };
  return { json: backupJson(backup), backup };
}

export type RestoreResult =
  | { ok: true; counts: Record<BackupTable, number> }
  | { ok: false; reason: "invalid_json" | "invalid_format" | "invalid_data" };

/** Validate then replace diaries + register tables in one transaction.
 *  Balances are rebuilt from the restored movements afterwards. Settings
 *  (activation) and photo blobs are left untouched. */
export async function restoreBackup(text: string): Promise<RestoreResult> {
  const parsed = parseBackup(text);
  if (!parsed.ok) return parsed;
  const d = parsed.backup.data;
  await db.transaction(
    "rw",
    [
      "reports",
      "memo",
      "stockItems",
      "stockLocations",
      "stockLevels",
      "stockMovements",
      "stockCounts",
      "stockBalances",
    ],
    async () => {
      await db.reports.clear();
      await db.reports.bulkPut(d.reports as Report[]);
      await db.memo.clear();
      await db.memo.bulkPut(d.memo as MemoRow[]);
      await db.stockItems.clear();
      await db.stockItems.bulkPut(d.stockItems as StockItem[]);
      await db.stockLocations.clear();
      await db.stockLocations.bulkPut(d.stockLocations as StockLocation[]);
      await db.stockLevels.clear();
      await db.stockLevels.bulkPut(d.stockLevels as StockLevel[]);
      await db.stockMovements.clear();
      await db.stockMovements.bulkPut(d.stockMovements as StockMovement[]);
      await db.stockCounts.clear();
      await db.stockCounts.bulkPut(d.stockCounts as StockCount[]);
      await db.stockBalances.clear();
      await db.stockBalances.bulkPut(d.stockBalances as StockBalance[]);
    }
  );
  await rebuildBalances();
  const counts = {} as Record<BackupTable, number>;
  for (const table of BACKUP_TABLES) counts[table] = d[table].length;
  return { ok: true, counts };
}

/** Clear the service-worker / Cache Storage caches only. IndexedDB (diaries,
 *  drafts and the stock ledger) is never touched. */
export async function clearAppCache(): Promise<number> {
  if (typeof caches === "undefined") return 0;
  const keys = await caches.keys();
  let removed = 0;
  for (const key of keys) {
    if (await caches.delete(key)) removed += 1;
  }
  return removed;
}
