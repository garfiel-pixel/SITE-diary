/* Register outbox → Worker sync (C1, gates GR1–GR3).
   Pushes pending local ledger rows (and the catalogue, which is last-write-wins)
   with their clientId, then marks each row uploaded / failed from the server's
   per-row results. A 409 count_stale keeps the count local as failed and
   surfaces a conflict for the review card; a 401 pauses the outbox. The server
   never trusts a client balance: balances come back from the Worker. */

import { blankReport, db, type Report } from "../db.ts";
import type {
  AdjustmentDirection,
  CountStatus,
  CountVarianceReason,
  LocationKind,
  MovementType,
  StockCount,
  StockCountLine,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "../register/types.ts";
import type { Unit } from "../config.ts";
import { rebuildBalances } from "../register/ledger.ts";
import {
  cloudCreateReceipt,
  cloudPull,
  cloudPush,
  cloudSubmitReport,
  isPaused,
  saveSession,
  type CloudConflict,
  type CloudReportPhotoInput,
  type CloudSession,
  type PullData,
  type PushResultRow,
} from "./api.ts";

export interface OutboxRows {
  items: StockItem[];
  locations: StockLocation[];
  levels: StockLevel[];
  movements: StockMovement[];
  counts: StockCount[];
}

/** Map local rows to the API shape (drops local-only fields like syncState/isSample). */
export function toPushBody(rows: OutboxRows): {
  items: Record<string, unknown>[];
  locations: Record<string, unknown>[];
  levels: Record<string, unknown>[];
  movements: Record<string, unknown>[];
  counts: Record<string, unknown>[];
} {
  return {
    items: rows.items.map((i) => ({
      id: i.id,
      name: i.name,
      unit: i.unit,
      category: i.category,
      active: i.active,
      createdAt: i.createdAt,
    })),
    locations: rows.locations.map((l) => ({
      id: l.id,
      name: l.name,
      kind: l.kind,
      active: l.active,
      createdAt: l.createdAt,
    })),
    levels: rows.levels.map((l) => ({
      id: l.id,
      itemId: l.itemId,
      locationId: l.locationId,
      reorderLevel: l.reorderLevel,
      targetQty: l.targetQty,
      supplier: l.supplier,
      active: l.active,
      updatedAt: l.updatedAt,
    })),
    movements: rows.movements.map((m) => ({
      id: m.id,
      clientId: m.clientId,
      itemId: m.itemId,
      locationId: m.locationId,
      date: m.date,
      type: m.type,
      qty: m.qty,
      unit: m.unit,
      ...(m.direction ? { direction: m.direction } : {}),
      reference: m.reference,
      party: m.party,
      note: m.note,
      ...(m.reason ? { reason: m.reason } : {}),
      ...(m.reportId ? { reportId: m.reportId } : {}),
      ...(m.transferId ? { transferId: m.transferId } : {}),
      ...(m.countId ? { countId: m.countId } : {}),
      createdAt: m.createdAt,
      recordedBy: m.recordedBy,
      ...(m.reversesId ? { reversesId: m.reversesId } : {}),
    })),
    counts: rows.counts.map((c) => ({
      id: c.id,
      clientId: c.clientId,
      locationId: c.locationId,
      date: c.date,
      countedBy: c.countedBy,
      baseMovementSeq: c.baseMovementSeq,
      status: c.status,
      postedAt: c.postedAt,
      createdAt: c.createdAt,
      lines: c.lines.map((l) => ({
        itemId: l.itemId,
        expected: l.expected,
        counted: l.counted,
        variance: l.variance,
        reason: l.reason,
      })),
    })),
  };
}

export interface PushSummary {
  pushed: number;
  duplicates: number;
  rejected: number;
  conflicts: CloudConflict[];
  paused: boolean;
  offline: boolean;
  error?: string;
  rejectedRows: { kind: string; clientId: string; reason: string }[];
}

export const EMPTY_SUMMARY: PushSummary = {
  pushed: 0,
  duplicates: 0,
  rejected: 0,
  conflicts: [],
  paused: false,
  offline: false,
  rejectedRows: [],
};

export function summariseResults(results: PushResultRow[]): Pick<PushSummary, "pushed" | "duplicates" | "rejected" | "rejectedRows"> {
  let pushed = 0;
  let duplicates = 0;
  let rejected = 0;
  const rejectedRows: PushSummary["rejectedRows"] = [];
  for (const r of results) {
    if (r.status === "stored") pushed += 1;
    else if (r.status === "duplicate") duplicates += 1;
    else {
      rejected += 1;
      rejectedRows.push({ kind: r.kind, clientId: r.clientId, reason: r.reason ?? "rejected" });
    }
  }
  return { pushed, duplicates, rejected, rejectedRows };
}

/** Push catalogue + pending movements/counts and apply the per-row results. */
export async function pushOutbox(session: CloudSession, fetchImpl?: typeof fetch): Promise<PushSummary> {
  if (isPaused()) return { ...EMPTY_SUMMARY, paused: true };
  const [itemsAll, locationsAll, levelsAll, movementsAll, countsAll] = await Promise.all([
    db.stockItems.toArray(),
    db.stockLocations.toArray(),
    db.stockLevels.toArray(),
    db.stockMovements.toArray(),
    db.stockCounts.toArray(),
  ]);
  /* Sample rows are badged demo data and never leave the device. */
  const items = itemsAll.filter((i) => !i.isSample);
  const locations = locationsAll.filter((l) => !l.isSample);
  const itemIds = new Set(items.map((i) => i.id));
  const locationIds = new Set(locations.map((l) => l.id));
  const levels = levelsAll.filter((l) => itemIds.has(l.itemId) && locationIds.has(l.locationId));
  const movements = movementsAll.filter(
    (m) => m.syncState === "pending" && itemIds.has(m.itemId) && locationIds.has(m.locationId)
  );
  const counts = countsAll.filter((c) => c.syncState === "pending" && locationIds.has(c.locationId));
  /* The catalogue is sent with every push (last-write-wins on the server), so a
     new site or item reaches the team even when the ledger has nothing new. */
  const body = toPushBody({ items, locations, levels, movements, counts });
  const res = await cloudPush(session, body, fetchImpl);

  if (!res.ok && res.status === 0) return { ...EMPTY_SUMMARY, offline: true, error: res.message };
  if (!res.ok && res.status === 401) return { ...EMPTY_SUMMARY, paused: true, error: res.message };
  if (!res.ok && !(res.status === 409 && res.code === "count_stale")) {
    return { ...EMPTY_SUMMARY, error: `${res.code}: ${res.message}` };
  }

  const results = res.ok ? res.data.results : res.results ?? [];
  const stored = new Set<string>();
  const duplicate = new Set<string>();
  const rejected = new Map<string, string>();
  for (const r of results) {
    if (r.status === "stored") stored.add(r.clientId);
    else if (r.status === "duplicate") duplicate.add(r.clientId);
    else rejected.set(r.clientId, r.reason ?? "rejected");
  }
  const conflicts = !res.ok && res.status === 409 ? res.conflicts ?? [] : [];
  const conflictIds = new Set(conflicts.map((c) => c.clientId));

  if (movements.length || counts.length) {
    await db.transaction("rw", [db.stockMovements, db.stockCounts], async () => {
      for (const m of movements) {
        if (stored.has(m.clientId) || duplicate.has(m.clientId)) {
          await db.stockMovements.update(m.id, { syncState: "uploaded" });
        } else if (rejected.has(m.clientId)) {
          await db.stockMovements.update(m.id, { syncState: "failed" });
        }
      }
      for (const c of counts) {
        if (stored.has(c.clientId) || duplicate.has(c.clientId)) {
          await db.stockCounts.update(c.id, { syncState: "uploaded" });
        } else if (rejected.has(c.clientId) || conflictIds.has(c.clientId)) {
          await db.stockCounts.update(c.id, { syncState: "failed" });
        }
      }
    });
  }

  const sum = summariseResults(results);
  /* A stale count is already explained by the conflict card; do not list it
     again as a refused row. */
  const visibleRejected = sum.rejectedRows.filter((r) => !conflictIds.has(r.clientId));
  const hidden = sum.rejectedRows.length - visibleRejected.length;
  return {
    ...sum,
    rejected: sum.rejected - hidden,
    rejectedRows: visibleRejected,
    conflicts,
    paused: false,
    offline: false,
  };
}

/* ---- pull -> local tables (two-way merge) ------------------------------- */

export interface PullSummary {
  /** Rows the server returned (before any merge). */
  balances: number;
  movements: number;
  counts: number;
  items: number;
  locations: number;
  levels: number;
  /** Ledger rows newly added locally from the server. */
  added: number;
  /** Already-uploaded local rows refreshed from the server. */
  updated: number;
  /** Server diaries newly added or refreshed locally (local drafts untouched). */
  reports: number;
}

function asRecord(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
}

const MOVEMENT_TYPES: readonly MovementType[] = [
  "opening",
  "receipt",
  "issue",
  "return",
  "transfer_out",
  "transfer_in",
  "adjustment",
  "reversal",
];
const LOCATION_KINDS: readonly LocationKind[] = ["site", "yard", "store"];

function localMovement(raw: unknown): StockMovement | null {
  const r = asRecord(raw);
  if (!r) return null;
  if (typeof r.id !== "string" || typeof r.clientId !== "string") return null;
  if (typeof r.itemId !== "string" || typeof r.locationId !== "string") return null;
  if (typeof r.type !== "string" || !MOVEMENT_TYPES.includes(r.type as MovementType)) return null;
  const qty = Number(r.qty);
  if (!Number.isFinite(qty)) return null;
  const m: StockMovement = {
    id: r.id,
    clientId: r.clientId,
    itemId: r.itemId,
    locationId: r.locationId,
    date: String(r.date ?? ""),
    type: r.type as MovementType,
    qty,
    unit: String(r.unit ?? "pcs") as Unit,
    reference: String(r.reference ?? ""),
    party: String(r.party ?? ""),
    note: String(r.note ?? ""),
    createdAt: Number(r.createdAt) || 0,
    recordedBy: String(r.recordedBy ?? ""),
    syncState: "uploaded",
  };
  if (r.direction === "in" || r.direction === "out") m.direction = r.direction as AdjustmentDirection;
  if (typeof r.reason === "string" && r.reason) m.reason = r.reason;
  if (typeof r.reportId === "string" && r.reportId) m.reportId = r.reportId;
  if (typeof r.transferId === "string" && r.transferId) m.transferId = r.transferId;
  if (typeof r.countId === "string" && r.countId) m.countId = r.countId;
  if (typeof r.reversesId === "string" && r.reversesId) m.reversesId = r.reversesId;
  return m;
}

function localCount(raw: unknown): StockCount | null {
  const r = asRecord(raw);
  if (!r) return null;
  if (typeof r.id !== "string" || typeof r.clientId !== "string" || typeof r.locationId !== "string") {
    return null;
  }
  const lines: StockCountLine[] = [];
  for (const l of Array.isArray(r.lines) ? r.lines : []) {
    const line = asRecord(l);
    if (!line || typeof line.itemId !== "string") continue;
    lines.push({
      itemId: line.itemId,
      expected: Number(line.expected) || 0,
      counted: Number(line.counted) || 0,
      variance: Number(line.variance) || 0,
      reason: (typeof line.reason === "string" && line.reason ? line.reason : null) as
        | CountVarianceReason
        | null,
    });
  }
  return {
    id: r.id,
    clientId: r.clientId,
    locationId: r.locationId,
    date: String(r.date ?? ""),
    countedBy: String(r.countedBy ?? ""),
    baseMovementSeq: Number(r.baseMovementSeq) || 0,
    lines,
    status: (r.status === "posted" ? "posted" : "draft") as CountStatus,
    postedAt: typeof r.postedAt === "number" ? r.postedAt : null,
    createdAt: Number(r.createdAt) || 0,
    syncState: "uploaded",
  };
}

/** A diary row pulled from the server, rebuilt from known fields only. */
function localReport(raw: unknown): Report | null {
  const r = asRecord(raw);
  if (!r || typeof r.id !== "string" || typeof r.date !== "string") return null;
  const payload = asRecord(r.payload);
  if (!payload) return null;
  const project = typeof payload.project === "string" ? payload.project : String(r.project ?? "");
  const site = typeof payload.site === "string" ? payload.site : String(r.site ?? "");
  const base = blankReport({
    project,
    site,
    date: r.date,
    shift: payload.shift === "night" || r.shift === "night" ? "night" : "day",
  });
  const wf = asRecord(payload.workforce);
  const weather = asRecord(payload.weather);
  const timeLost = asRecord(payload.timeLost);
  const toolbox = asRecord(payload.toolbox);
  const equipment = (Array.isArray(payload.equipment) ? payload.equipment : [])
    .map(asRecord)
    .filter((e): e is Record<string, any> => !!e && typeof e.name === "string")
    .map((e) => ({ id: String(e.id ?? ""), name: String(e.name), hours: Number(e.hours) || 0 }));
  const materials = (Array.isArray(payload.materials) ? payload.materials : [])
    .map(asRecord)
    .filter((m): m is Record<string, any> => !!m && typeof m.name === "string")
    .map((m) => {
      const row: Report["materials"][number] = {
        id: String(m.id ?? ""),
        name: String(m.name),
        qty: Number(m.qty) || 0,
        unit: String(m.unit ?? "pcs") as Unit,
      };
      if (typeof m.stockItemId === "string" && m.stockItemId) row.stockItemId = m.stockItemId;
      return row;
    });
  const people = (list: unknown) =>
    (Array.isArray(list) ? list : [])
      .map(asRecord)
      .filter((p): p is Record<string, any> => !!p && typeof p.name === "string")
      .map((p) => ({ id: String(p.id ?? ""), name: String(p.name), role: String(p.role ?? "") }));
  const recordedAtRaw = Number(payload.recordedAt);
  return {
    ...base,
    id: r.id,
    recordedBy: typeof payload.recordedBy === "string" ? payload.recordedBy : String(r.recordedBy ?? ""),
    recordedAt: Number.isFinite(recordedAtRaw) && recordedAtRaw > 0 ? recordedAtRaw : null,
    wip: typeof payload.wip === "string" ? payload.wip : "",
    visitors: typeof payload.visitors === "string" ? payload.visitors : "",
    instructions: typeof payload.instructions === "string" ? payload.instructions : "",
    equipment,
    materials,
    workforce: wf
      ? {
          groups: Array.isArray(wf.groups)
            ? ([String(wf.groups[0] ?? base.workforce.groups[0]), String(wf.groups[1] ?? base.workforce.groups[1])] as [
                string,
                string,
              ])
            : base.workforce.groups,
          a: people(wf.a),
          b: people(wf.b),
        }
      : base.workforce,
    weather: weather
      ? {
          am: (typeof weather.am === "string" ? weather.am : null) as Report["weather"]["am"],
          pm: (typeof weather.pm === "string" ? weather.pm : null) as Report["weather"]["pm"],
        }
      : base.weather,
    timeLost: timeLost
      ? {
          reason: (typeof timeLost.reason === "string" ? timeLost.reason : null) as Report["timeLost"]["reason"],
          hours: Number(timeLost.hours) || 0,
        }
      : base.timeLost,
    toolbox: toolbox
      ? {
          topic: String(toolbox.topic ?? ""),
          presenter: String(toolbox.presenter ?? ""),
          time: String(toolbox.time ?? ""),
          presentIds: Array.isArray(toolbox.presentIds) ? toolbox.presentIds.map(String) : [],
          notes: String(toolbox.notes ?? ""),
        }
      : null,
    isSample: false,
    syncState: "uploaded",
    updatedAt: Number(r.updatedAt) || base.updatedAt,
  };
}

/** Merge a pull response into this phone's Dexie tables.
 *  Catalogue rows are last-write-wins (never touching local sample flags).
 *  Ledger rows from other devices are added as "uploaded"; a local row that
 *  is still pending/uploading/failed is never overwritten — the outbox owns
 *  it until the server accepts it. Balances are then rebuilt from the local
 *  movement ledger so pending rows stay visible. Diaries from the server are
 *  added as "uploaded" too; a local diary that is not "uploaded" (a draft or
 *  saved report) is never overwritten. */
export async function applyPull(data: PullData): Promise<PullSummary> {
  const serverItems = Array.isArray(data.items) ? data.items : [];
  const serverLocations = Array.isArray(data.locations) ? data.locations : [];
  const serverLevels = Array.isArray(data.levels) ? data.levels : [];
  const serverMovements = Array.isArray(data.movements) ? data.movements : [];
  const serverCounts = Array.isArray(data.counts) ? data.counts : [];
  const serverReports = Array.isArray(data.reports) ? data.reports : [];

  let added = 0;
  let updated = 0;
  let reports = 0;
  let ledgerChanged = false;

  await db.transaction(
    "rw",
    [db.stockItems, db.stockLocations, db.stockLevels, db.stockMovements, db.stockCounts, db.reports],
    async () => {
      for (const raw of serverItems) {
        const r = asRecord(raw);
        if (!r || typeof r.id !== "string" || typeof r.name !== "string") continue;
        const existing = await db.stockItems.get(r.id);
        const row: StockItem = {
          id: r.id,
          name: r.name,
          unit: String(r.unit ?? "pcs") as Unit,
          category: String(r.category ?? ""),
          active: r.active !== false,
          isSample: existing?.isSample ?? false,
          createdAt: Number(r.createdAt) || existing?.createdAt || 0,
        };
        await db.stockItems.put(row);
      }
      for (const raw of serverLocations) {
        const r = asRecord(raw);
        if (!r || typeof r.id !== "string" || typeof r.name !== "string") continue;
        const existing = await db.stockLocations.get(r.id);
        const kind = LOCATION_KINDS.includes(r.kind as LocationKind)
          ? (r.kind as LocationKind)
          : (existing?.kind ?? "site");
        const row: StockLocation = {
          id: r.id,
          name: r.name,
          kind,
          active: r.active !== false,
          isSample: existing?.isSample ?? false,
          createdAt: Number(r.createdAt) || existing?.createdAt || 0,
        };
        if (existing?.siteKey) row.siteKey = existing.siteKey;
        await db.stockLocations.put(row);
      }
      for (const raw of serverLevels) {
        const r = asRecord(raw);
        if (!r || typeof r.id !== "string") continue;
        if (typeof r.itemId !== "string" || typeof r.locationId !== "string") continue;
        const row: StockLevel = {
          id: r.id,
          itemId: r.itemId,
          locationId: r.locationId,
          reorderLevel: Number(r.reorderLevel) || 0,
          targetQty: Number(r.targetQty) || 0,
          supplier: String(r.supplier ?? ""),
          active: r.active !== false,
          updatedAt: Number(r.updatedAt) || 0,
        };
        await db.stockLevels.put(row);
      }

      const itemIds = new Set((await db.stockItems.toArray()).map((i) => i.id));
      const locationIds = new Set((await db.stockLocations.toArray()).map((l) => l.id));

      for (const raw of serverMovements) {
        const row = localMovement(raw);
        if (!row) continue;
        if (!itemIds.has(row.itemId) || !locationIds.has(row.locationId)) continue;
        const existing = await db.stockMovements.get(row.id);
        if (!existing) {
          await db.stockMovements.put(row);
          added += 1;
          ledgerChanged = true;
        } else if (existing.syncState === "uploaded") {
          await db.stockMovements.put(row);
          updated += 1;
          ledgerChanged = true;
        }
      }
      for (const raw of serverCounts) {
        const row = localCount(raw);
        if (!row) continue;
        if (!locationIds.has(row.locationId)) continue;
        const existing = await db.stockCounts.get(row.id);
        if (!existing) {
          await db.stockCounts.put(row);
          added += 1;
        } else if (existing.syncState === "uploaded") {
          await db.stockCounts.put(row);
          updated += 1;
        }
      }
      for (const raw of serverReports) {
        const row = localReport(raw);
        if (!row) continue;
        const existing = await db.reports.get(row.id);
        if (!existing) {
          await db.reports.put(row);
          reports += 1;
        } else if (existing.syncState === "uploaded" && row.updatedAt > existing.updatedAt) {
          await db.reports.put(row);
          reports += 1;
        }
      }
    }
  );
  /* Rebuilt after the merge transaction so the balance cache sees every
     merged movement plus any local rows still waiting in the outbox. */
  if (ledgerChanged) await rebuildBalances();

  return {
    balances: Array.isArray(data.balances) ? data.balances.length : 0,
    movements: serverMovements.length,
    counts: serverCounts.length,
    items: serverItems.length,
    locations: serverLocations.length,
    levels: serverLevels.length,
    added,
    updated,
    reports,
  };
}

/* ---- report submit (G29) ------------------------------------------------- */

/** The diary content sent to the office (no local-only flags). */
export function reportPayload(r: Report): Record<string, unknown> {
  return {
    id: r.id,
    date: r.date,
    shift: r.shift,
    project: r.project,
    site: r.site,
    siteKey: r.siteKey,
    siteKeyVersion: r.siteKeyVersion,
    weather: r.weather,
    timeLost: r.timeLost,
    equipment: r.equipment,
    materials: r.materials,
    workforce: r.workforce,
    wip: r.wip,
    visitors: r.visitors,
    instructions: r.instructions,
    toolbox: r.toolbox,
    recordedBy: r.recordedBy,
    recordedAt: r.recordedAt,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface SubmitSummary {
  ok: boolean;
  reportId: string;
  revision?: number;
  duplicate?: boolean;
  photos: number;
  receiptId?: string;
  /** Set when the report was stored but the signed receipt was not. */
  receiptError?: string;
  error?: string;
  paused?: boolean;
  offline?: boolean;
}

/** Submit one diary (payload + photos) to the office, then sign a report
    receipt. Sample reports never leave the device. On success the local
    report is marked "uploaded". */
export async function submitReportToCloud(
  session: CloudSession,
  report: Report,
  siteId: string,
  opts: { status?: "draft" | "submitted"; fetchImpl?: typeof fetch } = {}
): Promise<SubmitSummary> {
  if (report.isSample) {
    return { ok: false, reportId: report.id, photos: 0, error: "Sample reports stay on this device." };
  }
  if (isPaused()) {
    return {
      ok: false,
      reportId: report.id,
      photos: 0,
      paused: true,
      error: "Sync is paused — sign in again on Sync & team.",
    };
  }
  const photos = await db.photos.where("reportId").equals(report.id).toArray();
  const photoInputs: CloudReportPhotoInput[] = [];
  const attachmentHashes: string[] = [];
  for (const p of photos) {
    const bytes = new Uint8Array(await p.blob.arrayBuffer());
    attachmentHashes.push(await sha256Hex(bytes));
    photoInputs.push({
      id: p.id,
      mime: p.blob.type || "image/jpeg",
      dataBase64: bytesToBase64(bytes),
      description: p.description,
      takenAt: p.takenAt,
      width: p.w,
      height: p.h,
    });
  }
  const payload = reportPayload(report);
  const status = opts.status ?? "submitted";
  const res = await cloudSubmitReport(
    session,
    {
      id: report.id,
      siteId,
      date: report.date,
      shift: report.shift,
      project: report.project,
      site: report.site,
      status,
      recordedBy: report.recordedBy,
      recordedAt: report.recordedAt,
      updatedAt: report.updatedAt,
      payload,
      photos: photoInputs,
    },
    opts.fetchImpl
  );
  if (!res.ok) {
    return {
      ok: false,
      reportId: report.id,
      photos: photos.length,
      error: `${res.code}: ${res.message}`,
      paused: res.status === 401,
      offline: res.status === 0,
    };
  }
  const stored = res.data.report;
  await db.reports.update(report.id, { syncState: "uploaded" });

  let receiptId: string | undefined;
  let receiptError: string | undefined;
  const receiptRes = await cloudCreateReceipt(
    session,
    {
      kind: "report",
      sourceId: report.id,
      revision: stored.revision,
      siteId,
      payload: {
        ...payload,
        siteId,
        photos: photos.map((p) => ({
          id: p.id,
          description: p.description,
          takenAt: p.takenAt,
          w: p.w,
          h: p.h,
        })),
      },
      attachmentHashes,
    },
    opts.fetchImpl
  );
  if (receiptRes.ok) receiptId = receiptRes.data.receipt.id;
  else receiptError = `${receiptRes.code}: ${receiptRes.message}`;

  return {
    ok: true,
    reportId: report.id,
    revision: stored.revision,
    duplicate: !!res.data.duplicate,
    photos: photos.length,
    receiptId,
    ...(receiptError ? { receiptError } : {}),
  };
}

export interface SyncOutcome {
  push: PushSummary;
  pulled: PullSummary | null;
  session: CloudSession;
}

/** Push the outbox, then advance the pull cursor and remember the last sync time. */
export async function syncNow(session: CloudSession, fetchImpl?: typeof fetch): Promise<SyncOutcome> {
  const push = await pushOutbox(session, fetchImpl);
  if (push.paused || push.offline) return { push, pulled: null, session };
  const pull = await cloudPull(session, session.since, undefined, fetchImpl);
  if (!pull.ok) {
    if (pull.status === 401) return { push: { ...push, paused: true, error: pull.message }, pulled: null, session };
    return { push: { ...push, error: push.error ?? `${pull.code}: ${pull.message}` }, pulled: null, session };
  }
  const merged = await applyPull(pull.data);
  const next: CloudSession = {
    ...session,
    since: Math.max(session.since, Number(pull.data.serverTime) || 0),
    lastSyncAt: Date.now(),
  };
  saveSession(next);
  return {
    push,
    pulled: merged,
    session: next,
  };
}
