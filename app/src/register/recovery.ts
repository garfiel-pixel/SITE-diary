/* Safe Mode diagnostics bundle and backup file format (R5, G25). Pure
   functions only — the Dexie reads/writes live in recoveryDb.ts.

   The diagnostics bundle is deliberately small and privacy-safe: schema
   version, table row counts, queue counts, redacted failed clientIds, storage
   estimate and online flag. It never includes diary text, worker names, photo
   blobs, tokens or prompts. */

import type { SyncState } from "../db.ts";
import type { RegisterSyncState } from "./types.ts";

export const DIAGNOSTICS_FORMAT = "pavecon-diagnostics";
export const DIAGNOSTICS_VERSION = 1;

export const BACKUP_FORMAT = "pavecon-backup";
export const BACKUP_VERSION = 1;

export const BACKUP_TABLES = [
  "reports",
  "memo",
  "stockItems",
  "stockLocations",
  "stockLevels",
  "stockMovements",
  "stockCounts",
  "stockBalances",
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

export interface RecoveryBundleInput {
  generatedAt: number;
  schemaVersion: number;
  online: boolean;
  tables: Record<BackupTable | "photos" | "settings", number>;
  queue: {
    reports: Record<SyncState, number>;
    movements: Record<RegisterSyncState, number>;
    counts: Record<RegisterSyncState, number>;
  };
  failedClientIds: readonly string[];
  storage: { usage: number | null; quota: number | null; persisted: boolean | null };
}

export interface RecoveryBundle {
  format: typeof DIAGNOSTICS_FORMAT;
  version: number;
  generatedAt: string;
  schemaVersion: number;
  online: boolean;
  tables: Record<BackupTable | "photos" | "settings", number>;
  queue: {
    reports: Record<SyncState, number>;
    movements: Record<RegisterSyncState, number>;
    counts: Record<RegisterSyncState, number>;
  };
  failedClientIds: string[];
  storage: { usage: number | null; quota: number | null; persisted: boolean | null };
}

/** Keep a short recognisable hint, never the full idempotency key. */
export function redactClientId(id: string): string {
  const clean = id.trim();
  if (clean.length <= 6) return "…";
  return `${clean.slice(0, 3)}…${clean.slice(-3)}`;
}

export function buildRecoveryBundle(input: RecoveryBundleInput): RecoveryBundle {
  return {
    format: DIAGNOSTICS_FORMAT,
    version: DIAGNOSTICS_VERSION,
    generatedAt: new Date(input.generatedAt).toISOString(),
    schemaVersion: input.schemaVersion,
    online: input.online,
    tables: { ...input.tables },
    queue: {
      reports: { ...input.queue.reports },
      movements: { ...input.queue.movements },
      counts: { ...input.queue.counts },
    },
    failedClientIds: input.failedClientIds.map(redactClientId),
    storage: { ...input.storage },
  };
}

export function recoveryBundleJson(bundle: RecoveryBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export interface BackupData {
  reports: unknown[];
  memo: unknown[];
  stockItems: unknown[];
  stockLocations: unknown[];
  stockLevels: unknown[];
  stockMovements: unknown[];
  stockCounts: unknown[];
  stockBalances: unknown[];
}

export interface BackupFile {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  schemaVersion: number;
  photoCount: number;
  data: BackupData;
}

export type BackupParseResult =
  | { ok: true; backup: BackupFile }
  | { ok: false; reason: "invalid_json" | "invalid_format" | "invalid_data" };

/** Validate a backup file before anything is written. Photo blobs are not
 *  part of the JSON backup; photoCount records how many were on the phone. */
export function parseBackup(text: string): BackupParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "invalid_format" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== BACKUP_FORMAT || obj.version !== BACKUP_VERSION) {
    return { ok: false, reason: "invalid_format" };
  }
  const data = obj.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, reason: "invalid_data" };
  }
  const d = data as Record<string, unknown>;
  for (const table of BACKUP_TABLES) {
    if (!Array.isArray(d[table])) return { ok: false, reason: "invalid_data" };
  }
  const backupData = {} as BackupData;
  for (const table of BACKUP_TABLES) {
    backupData[table] = d[table] as unknown[];
  }
  return {
    ok: true,
    backup: {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: typeof obj.exportedAt === "string" ? obj.exportedAt : "",
      schemaVersion: typeof obj.schemaVersion === "number" ? obj.schemaVersion : 0,
      photoCount: typeof obj.photoCount === "number" ? obj.photoCount : 0,
      data: backupData,
    },
  };
}

export function backupJson(backup: BackupFile): string {
  return JSON.stringify(backup, null, 2);
}
