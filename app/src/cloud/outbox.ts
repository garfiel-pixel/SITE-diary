/* Register outbox → Worker sync (C1, gates GR1–GR3).
   Pushes pending local ledger rows (and the catalogue, which is last-write-wins)
   with their clientId, then marks each row uploaded / failed from the server's
   per-row results. A 409 count_stale keeps the count local as failed and
   surfaces a conflict for the review card; a 401 pauses the outbox. The server
   never trusts a client balance: balances come back from the Worker. */

import { db } from "../db.ts";
import type { StockCount, StockItem, StockLevel, StockLocation, StockMovement } from "../register/types.ts";
import {
  cloudPull,
  cloudPush,
  isPaused,
  saveSession,
  type CloudConflict,
  type CloudSession,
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

export interface SyncOutcome {
  push: PushSummary;
  pulled: { balances: number; movements: number; counts: number } | null;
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
  const next: CloudSession = {
    ...session,
    since: Math.max(session.since, Number(pull.data.serverTime) || 0),
    lastSyncAt: Date.now(),
  };
  saveSession(next);
  return {
    push,
    pulled: {
      balances: pull.data.balances?.length ?? 0,
      movements: pull.data.movements?.length ?? 0,
      counts: pull.data.counts?.length ?? 0,
    },
    session: next,
  };
}
