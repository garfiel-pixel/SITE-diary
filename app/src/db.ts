/* Dexie is the only store in the app. No localStorage except the tiny
   pre-paint theme flag in index.html. */

import Dexie, { type EntityTable, type Table } from "dexie";
import type { WeatherKey, LossKey, Unit } from "./config.ts";
import {
  normalizeSiteKey,
  normaliseShift,
  shiftRank,
  SITE_KEY_VERSION,
  type Shift,
} from "./lib/siteKey.ts";
import type {
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "./register/types.ts";

export type { Shift };

export type SyncState = "draft" | "saved" | "uploading" | "uploaded";

export interface EquipmentRow {
  id: string;
  name: string;
  hours: number;
}
export interface MaterialRow {
  id: string;
  name: string;
  qty: number;
  unit: Unit;
  /** Stock item this diary row was matched to when it was added (R4). The
      row stays a diary note; the link only offers “Take from stock”. */
  stockItemId?: string;
}
export interface WorkforcePerson {
  id: string;
  name: string;
  role: string;
}
export interface Workforce {
  groups: [string, string];
  a: WorkforcePerson[];
  b: WorkforcePerson[];
}
export interface Toolbox {
  topic: string;
  presenter: string;
  time: string;
  presentIds: string[];
  notes: string;
}

export interface Report {
  id: string; // crypto.randomUUID()
  date: string; // "YYYY-MM-DD"
  shift: Shift; // "day" | "night" — part of the business key
  project: string;
  site: string;
  siteKey: string; // normalizeSiteKey(project, site)
  siteKeyVersion: number;
  weather: { am: WeatherKey | null; pm: WeatherKey | null };
  timeLost: { reason: LossKey | null; hours: number };
  equipment: EquipmentRow[];
  materials: MaterialRow[];
  workforce: Workforce;
  wip: string;
  visitors: string;
  instructions: string;
  toolbox: Toolbox | null;
  recordedBy: string;
  recordedAt: number | null;
  isSample: boolean;
  syncState: SyncState;
  updatedAt: number;
}

export interface PhotoRow {
  id: string;
  reportId: string;
  groupId: string | null; // bundle sharing one caption
  blob: Blob;
  w: number;
  h: number;
  description: string;
  takenAt: number;
}

export interface MemoRow {
  kind: string; // "equipment" | "material" | "trade" | "topic" | "presenter" | "project" | "site" | "recordedby" | "visitor"
  value: string;
  uses: number;
  lastUsed: number;
  meta?: {
    hours?: number;
    qty?: number;
    unit?: Unit;
    count?: number;
  };
}

export class DiaryDB extends Dexie {
  reports!: EntityTable<Report, "id">;
  photos!: EntityTable<PhotoRow, "id">;
  register!: EntityTable<{ id: string; name: string }, "id">;
  memo!: EntityTable<MemoRow, never>;
  settings!: EntityTable<{ key: string; value: unknown }, "key">;
  stockItems!: EntityTable<StockItem, "id">;
  stockLocations!: EntityTable<StockLocation, "id">;
  stockLevels!: EntityTable<StockLevel, "id">;
  stockMovements!: EntityTable<StockMovement, "id">;
  stockCounts!: EntityTable<StockCount, "id">;
  stockBalances!: Table<StockBalance, [string, string]>;

  constructor() {
    super("pavecon-site-diary");
    this.version(1).stores({
      reports: "id, date, syncState, updatedAt",
      photos: "id, reportId, groupId",
      register: "id, &name",
      memo: "[kind+value], kind, uses, lastUsed",
      settings: "key",
    });

    /* v1 stored one row per role plus a headcount. v2 stores one row per
       person. Expand old counts honestly as unnamed people, keeping the first
       person's id so existing toolbox attendance still points at a real row. */
    this.version(2)
      .stores({
        reports: "id, date, syncState, updatedAt",
        photos: "id, reportId, groupId",
        register: "id, &name",
        memo: "[kind+value], kind, uses, lastUsed",
        settings: "key",
      })
      .upgrade(async (tx) => {
        await tx
          .table("reports")
          .toCollection()
          .modify((report: LegacyReport) => {
            const wf = report.workforce;
            if (!wf) return;
            const idMap = new Map<string, string>();

            const people = (rows: LegacyCrew[] | undefined): WorkforcePerson[] => {
              const out: WorkforcePerson[] = [];
              for (const row of rows ?? []) {
                const oldId = row.id ?? crypto.randomUUID();
                if (typeof row.count === "number" && !row.role) {
                  const count = Math.max(0, Math.floor(row.count));
                  for (let i = 0; i < count; i++) {
                    const id = i === 0 ? oldId : `${oldId}~${i}`;
                    out.push({
                      id,
                      name: "",
                      role: (row.name ?? "").trim() || "Unknown role",
                    });
                  }
                  if (count > 0) idMap.set(oldId, oldId);
                } else {
                  out.push({
                    id: oldId,
                    name: (row.name ?? "").trim(),
                    role: (row.role ?? "").trim() || "Unknown role",
                  });
                  idMap.set(oldId, oldId);
                }
              }
              return out;
            };

            const groups = wf.groups;
            const a = people(wf.a);
            const b = people(wf.b);
            report.workforce = {
              groups: [
                typeof groups?.[0] === "string" ? groups[0] : "Own crew",
                typeof groups?.[1] === "string" ? groups[1] : "Subcontractors",
              ],
              a,
              b,
            };

            if (report.toolbox?.presentIds) {
              const ids = new Set([...a, ...b].map((p) => p.id));
              report.toolbox.presentIds = report.toolbox.presentIds
                .map((id) => idMap.get(id) ?? id)
                .filter((id) => ids.has(id));
            }
          });
      });

    /* v3: every report gets a business slot (siteKey, date, shift). The
       old rows keep their ids and photos; blank project/site rows become
       __unassigned__ until updateReportSlot() assigns them. */
    this.version(3)
      .stores({
        reports: "id, date, syncState, updatedAt, siteKey, [siteKey+date+shift]",
        photos: "id, reportId, groupId",
        register: "id, &name",
        memo: "[kind+value], kind, uses, lastUsed",
        settings: "key",
      })
      .upgrade(async (tx) => {
        await tx
          .table("reports")
          .toCollection()
          .modify((report: LegacyReportV3) => {
            report.shift = normaliseShift(report.shift);
            report.siteKey = normalizeSiteKey(report.project ?? "", report.site ?? "");
            report.siteKeyVersion = SITE_KEY_VERSION;
          });
      });

    /* v4: register ledger tables. Additive only — reports, photos, memo,
       settings and the old register table keep their rows and indexes.
       Movements and counts are append-only; stockBalances is a rebuildable
       cache; clientId is the idempotency key for every movement and count. */
    this.version(4).stores({
      reports: "id, date, syncState, updatedAt, siteKey, [siteKey+date+shift]",
      photos: "id, reportId, groupId",
      register: "id, &name",
      memo: "[kind+value], kind, uses, lastUsed",
      settings: "key",
      stockItems: "id, name, category, active",
      stockLocations: "id, name, kind, siteKey, active",
      stockLevels: "id, [itemId+locationId], itemId, locationId, active",
      stockMovements:
        "id, &clientId, itemId, locationId, date, type, transferId, reportId, reversesId, countId, [itemId+locationId]",
      stockCounts: "id, &clientId, locationId, date, status, postedAt",
      stockBalances: "[itemId+locationId], itemId, locationId, lastMovementAt",
    });
  }
}

interface LegacyCrew {
  id?: string;
  name?: string;
  role?: string;
  count?: number;
}
interface LegacyReportV3 {
  project?: string;
  site?: string;
  shift?: string;
  siteKey?: string;
  siteKeyVersion?: number;
}

interface LegacyReport {
  workforce?: {
    groups?: [string, string];
    a?: LegacyCrew[];
    b?: LegacyCrew[];
  };
  toolbox?: { presentIds?: string[] } | null;
}

export const db = new DiaryDB();

// ---- settings helpers ------------------------------------------------
export async function getSetting<T>(key: string): Promise<T | undefined> {
  const row = await db.settings.get(key);
  return row?.value as T | undefined;
}
export async function setSetting(key: string, value: unknown) {
  await db.settings.put({ key, value });
}

/** Bump a memo entry (usage count + last-used + optional last values). */
export async function bumpMemo(
  kind: string,
  value: string,
  meta?: MemoRow["meta"]
) {
  if (!value.trim()) return;
  const existing = await db.memo.get([kind, value]);
  const uses = (existing?.uses ?? 0) + 1;
  const nextMeta = { ...(existing?.meta ?? {}), ...(meta ?? {}) };
  await db.memo.put({ kind, value, uses, lastUsed: Date.now(), meta: nextMeta });
}

export function reportById(id: string): Promise<Report | undefined> {
  return db.reports.get(id);
}

/** Reports for a calendar date, day shift first, then by site name. */
export async function reportsForDate(date: string): Promise<Report[]> {
  const all = await db.reports.where("date").equals(date).toArray();
  return all.sort(
    (a, b) =>
      shiftRank(a.shift) - shiftRank(b.shift) ||
      a.site.localeCompare(b.site) ||
      a.id.localeCompare(b.id)
  );
}

/** Reports currently occupying a (siteKey, date, shift) slot. */
export async function reportsForSlot(
  siteKey: string,
  date: string,
  shift: Shift
): Promise<Report[]> {
  return db.reports
    .where("[siteKey+date+shift]")
    .equals([siteKey, date, normaliseShift(shift)])
    .toArray();
}

/** Most recent report for the same site before (date, shift), day → night. */
export async function lastReportForSiteBefore(
  siteKey: string,
  date: string,
  shift: Shift
): Promise<Report | undefined> {
  const all = await db.reports.where("siteKey").equals(siteKey).toArray();
  const rank = shiftRank(shift);
  const earlier = all.filter(
    (r) => r.date < date || (r.date === date && shiftRank(r.shift) < rank)
  );
  earlier.sort(
    (a, b) => a.date.localeCompare(b.date) || shiftRank(a.shift) - shiftRank(b.shift)
  );
  return earlier.at(-1);
}

/** Blank report with a fresh id; slot fields are set from the inputs. */
export function blankReport(input: {
  project?: string;
  site?: string;
  date: string;
  shift?: Shift;
}): Report {
  const project = (input.project ?? "").trim();
  const site = (input.site ?? "").trim();
  return {
    id: crypto.randomUUID(),
    date: input.date,
    shift: normaliseShift(input.shift),
    project,
    site,
    siteKey: normalizeSiteKey(project, site),
    siteKeyVersion: SITE_KEY_VERSION,
    weather: { am: null, pm: null },
    timeLost: { reason: null, hours: 0 },
    equipment: [],
    materials: [],
    workforce: { groups: ["Own crew", "Subcontractors"], a: [], b: [] },
    wip: "",
    visitors: "",
    instructions: "",
    toolbox: null,
    recordedBy: "",
    recordedAt: null,
    isSample: false,
    syncState: "draft",
    updatedAt: Date.now(),
  };
}

export interface NewReportInput {
  project: string;
  site: string;
  date: string;
  shift?: Shift;
  template?: "blank" | "copy";
  copyWip?: boolean;
}

export type CreateReportResult =
  | { ok: true; report: Report }
  | { ok: false; reason: "site_required" }
  | { ok: false; reason: "slot_taken"; existingId: string };

/* Slot uniqueness lives inside this read-write transaction: Dexie cannot
   enforce a compound unique index. The siteKey is computed before the
   transaction opens. */
export async function createReport(input: NewReportInput): Promise<CreateReportResult> {
  const project = input.project.trim();
  const site = input.site.trim();
  if (!site) return { ok: false, reason: "site_required" };
  const date = input.date;
  const shift = normaliseShift(input.shift);
  const siteKey = normalizeSiteKey(project, site);

  return db.transaction("rw", db.reports, async () => {
    const clash = await db.reports
      .where("[siteKey+date+shift]")
      .equals([siteKey, date, shift])
      .first();
    if (clash) {
      return { ok: false as const, reason: "slot_taken" as const, existingId: clash.id };
    }

    let source: Report | undefined;
    if (input.template === "copy") {
      const all = await db.reports.where("siteKey").equals(siteKey).toArray();
      const rank = shiftRank(shift);
      const earlier = all.filter(
        (r) => r.date < date || (r.date === date && shiftRank(r.shift) < rank)
      );
      earlier.sort(
        (a, b) => a.date.localeCompare(b.date) || shiftRank(a.shift) - shiftRank(b.shift)
      );
      source = earlier.at(-1);
    }

    const report = blankReport({ project, site, date, shift });
    if (source) {
      report.equipment = source.equipment.map((e) => ({ ...e, id: crypto.randomUUID() }));
      report.workforce = {
        groups: [source.workforce.groups[0], source.workforce.groups[1]],
        a: source.workforce.a.map((p) => ({ ...p, id: crypto.randomUUID() })),
        b: source.workforce.b.map((p) => ({ ...p, id: crypto.randomUUID() })),
      };
      report.wip = input.copyWip ? source.wip : "";
    }
    await db.reports.put(report);
    return { ok: true as const, report };
  });
}

export interface SlotInput {
  project: string;
  site: string;
  date: string;
  shift: Shift;
}

export type SlotResult =
  | { ok: true; report: Report }
  | { ok: false; reason: "site_required" }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "slot_taken"; existingId: string };

/* The only writer of project, site, siteKey, siteKeyVersion, date and shift.
   The key is computed before the transaction; the clash check and the write
   share one read-write transaction, excluding the row's own id. */
export async function updateReportSlot(id: string, input: SlotInput): Promise<SlotResult> {
  const project = input.project.trim();
  const site = input.site.trim();
  if (!site) return { ok: false, reason: "site_required" };
  const date = input.date;
  const shift = normaliseShift(input.shift);
  const siteKey = normalizeSiteKey(project, site);

  return db.transaction("rw", db.reports, async () => {
    const current = await db.reports.get(id);
    if (!current) return { ok: false as const, reason: "not_found" as const };
    const clash = await db.reports
      .where("[siteKey+date+shift]")
      .equals([siteKey, date, shift])
      .first();
    if (clash && clash.id !== id) {
      return { ok: false as const, reason: "slot_taken" as const, existingId: clash.id };
    }
    const next: Report = {
      ...current,
      project,
      site,
      date,
      shift,
      siteKey,
      siteKeyVersion: SITE_KEY_VERSION,
      updatedAt: Date.now(),
    };
    await db.reports.put(next);
    return { ok: true as const, report: next };
  });
}

const CONTENT_FIELDS = [
  "weather",
  "timeLost",
  "equipment",
  "materials",
  "workforce",
  "wip",
  "visitors",
  "instructions",
  "toolbox",
  "recordedBy",
  "recordedAt",
  "isSample",
] as const;

/* Ordinary autosave: content fields only. Slot fields are never written
   here, so a stale tab cannot undo a rename or move a report. */
export async function saveReportContent(
  r: Report,
  opts?: { syncState?: SyncState }
): Promise<void> {
  const patch: Record<string, unknown> = { updatedAt: Date.now() };
  for (const key of CONTENT_FIELDS) patch[key] = r[key];
  if (opts?.syncState) patch.syncState = opts.syncState;
  await db.reports.update(r.id, patch as Partial<Report>);
}

export function todayISO(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function shiftDate(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return todayISO(dt);
}

/* ---- boot maintenance -------------------------------------------------
   Any report stuck in "uploading" (app closed mid-upload) goes back to
   "saved" so flush() can pick it up again. */
export async function bootRecovery() {
  const stuck = await db.reports.where("syncState").equals("uploading").toArray();
  if (stuck.length)
    await Promise.all(
      stuck.map((r) => db.reports.update(r.id, { syncState: "saved" }))
    );
}
