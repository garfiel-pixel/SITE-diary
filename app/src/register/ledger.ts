/* Register ledger — the single home of stock arithmetic and every
   transactional write.

   Balance identity:
     On hand = Opening + Deliveries + Returns + Transfers in
               − Issues − Transfers out + Adjustments

   Pure functions are exported for tests, selectors and the dashboard.
   Every write runs in one Dexie transaction over the tables it touches:
   the movement row, the incremental stockBalances update and the duplicate
   clientId check commit together or not at all. */

import { db, todayISO } from "../db.ts";
import { UNITS, type Unit } from "../config.ts";
import { normalizeSiteKey } from "../lib/siteKey.ts";
import type {
  AdjustmentDirection,
  CountVarianceReason,
  LocationKind,
  MovementType,
  StockBalance,
  StockCount,
  StockCountLine,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "./types.ts";

const EPS = 1e-9;

export function roundQty(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

export function isValidQty(qty: number): boolean {
  return Number.isFinite(qty) && qty > 0;
}

/* ---- pure arithmetic -------------------------------------------------- */

/** The sign a movement type contributes. Reversals derive theirs from the
 *  original row; adjustments carry an explicit in/out direction. */
export function baseSign(
  type: MovementType,
  direction?: AdjustmentDirection
): -1 | 0 | 1 {
  switch (type) {
    case "opening":
    case "receipt":
    case "return":
    case "transfer_in":
      return 1;
    case "issue":
    case "transfer_out":
      return -1;
    case "adjustment":
      return direction === "out" ? -1 : 1;
    case "reversal":
      return 0;
  }
}

/** Signed quantity for one movement. A reversal is the opposite of the row
 *  it reverses, so `byId` must contain the original. */
export function signedDelta(
  m: StockMovement,
  byId?: ReadonlyMap<string, StockMovement>
): number {
  if (m.type === "reversal") {
    const original = m.reversesId ? byId?.get(m.reversesId) : undefined;
    if (!original) {
      throw new Error(`reversal ${m.id} has no original movement`);
    }
    return -signedDelta(original, byId);
  }
  return baseSign(m.type, m.direction) * m.qty;
}

export function indexMovements(
  movements: readonly StockMovement[]
): Map<string, StockMovement> {
  return new Map(movements.map((m) => [m.id, m]));
}

/** Ledger balance from rows alone — the independent check for the cache. */
export function computeOnHand(movements: readonly StockMovement[]): number {
  const byId = indexMovements(movements);
  let sum = 0;
  for (const m of movements) sum += signedDelta(m, byId);
  return roundQty(sum);
}

export function sortMovements(
  movements: readonly StockMovement[]
): StockMovement[] {
  return movements
    .slice()
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    );
}

/** Running balance after each movement, in chronological order. */
export function runningBalances(
  movements: readonly StockMovement[]
): { movement: StockMovement; delta: number; balance: number }[] {
  const sorted = sortMovements(movements);
  const byId = indexMovements(sorted);
  let balance = 0;
  return sorted.map((movement) => {
    const delta = signedDelta(movement, byId);
    balance = roundQty(balance + delta);
    return { movement, delta, balance };
  });
}

export type StockStatus = "out" | "low" | "ok";

export const STATUS_LABEL: Record<StockStatus, string> = {
  out: "Out",
  low: "Low",
  ok: "OK",
};

/** reorderLevel = 0 means "no alert yet", so it never reads as Low. */
export function stockStatus(onHand: number, reorderLevel: number): StockStatus {
  if (onHand <= 0) return "out";
  if (reorderLevel > 0 && onHand <= reorderLevel) return "low";
  return "ok";
}

/** Suggested order quantity, or null when no suggestion should be shown. */
export function orderSuggestion(
  onHand: number,
  reorderLevel: number,
  targetQty: number
): number | null {
  if (stockStatus(onHand, reorderLevel) === "ok") return null;
  if (!(targetQty > onHand)) return null;
  return roundQty(targetQty - onHand);
}

export function varianceOf(counted: number, expected: number): number {
  return roundQty(counted - expected);
}

/** Count-base cursor for a location: the sum of its balance row sequences.
 *  Any movement at the location changes it. */
export function locationMovementSeq(
  balances: readonly StockBalance[],
  locationId: string
): number {
  let seq = 0;
  for (const b of balances) {
    if (b.locationId === locationId) seq += b.movementSeq;
  }
  return seq;
}

export function isSampleStock(
  item: Pick<StockItem, "isSample"> | undefined,
  location: Pick<StockLocation, "isSample"> | undefined
): boolean {
  return !!item?.isSample || !!location?.isSample;
}

/** Real (non-sample) totals only. Sample stock never reaches an order list. */
export function realStockTotals(
  items: readonly StockItem[],
  locations: readonly StockLocation[],
  balances: readonly StockBalance[]
): { totalOnHand: number; pairs: number } {
  const itemsById = new Map(items.map((i) => [i.id, i]));
  const locationsById = new Map(locations.map((l) => [l.id, l]));
  let total = 0;
  let pairs = 0;
  for (const b of balances) {
    if (isSampleStock(itemsById.get(b.itemId), locationsById.get(b.locationId))) {
      continue;
    }
    total += b.onHand;
    pairs += 1;
  }
  return { totalOnHand: roundQty(total), pairs };
}

export type ReverseReason =
  | "not_found"
  | "reason_required"
  | "cannot_reverse_reversal"
  | "cannot_reverse_count_adjustment"
  | "already_reversed"
  | "opening_not_only_movement";

export function checkReversible(
  original: StockMovement | undefined,
  pairMovements: readonly StockMovement[],
  reason: string
): { ok: true } | { ok: false; reason: ReverseReason } {
  if (!original) return { ok: false, reason: "not_found" };
  if (!reason.trim()) return { ok: false, reason: "reason_required" };
  if (original.type === "reversal") {
    return { ok: false, reason: "cannot_reverse_reversal" };
  }
  if (original.type === "adjustment" && original.countId) {
    return { ok: false, reason: "cannot_reverse_count_adjustment" };
  }
  if (pairMovements.some((m) => m.reversesId === original.id)) {
    return { ok: false, reason: "already_reversed" };
  }
  if (original.type === "opening" && pairMovements.length !== 1) {
    return { ok: false, reason: "opening_not_only_movement" };
  }
  return { ok: true };
}

/* ---- result types ----------------------------------------------------- */

export type LedgerFailReason =
  | "invalid_name"
  | "invalid_unit"
  | "invalid_level"
  | "invalid_qty"
  | "invalid_type"
  | "item_not_found"
  | "location_not_found"
  | "level_not_found"
  | "invalid_kind"
  | "duplicate_client_id"
  | "duplicate_location"
  | "duplicate_item"
  | "unit_mismatch"
  | "unit_locked"
  | "level_exists"
  | "opening_exists"
  | "negative_stock"
  | "reason_required"
  | "note_required"
  | "same_location"
  | "transfer_type_direct"
  | "not_found"
  | "has_movements"
  | "cannot_reverse_reversal"
  | "cannot_reverse_count_adjustment"
  | "already_reversed"
  | "opening_not_only_movement"
  | "count_stale"
  | "already_posted"
  | "already_synced"
  | "invalid_counted"
  | "invalid_reason";

export type LedgerResult<T> =
  | ({ ok: true } & T)
  | { ok: false; reason: LedgerFailReason; onHand?: number; existingId?: string };

const TABLES = [
  "stockItems",
  "stockLocations",
  "stockLevels",
  "stockMovements",
  "stockBalances",
  "stockCounts",
] as const;

function regTables() {
  return [
    db.stockItems,
    db.stockLocations,
    db.stockLevels,
    db.stockMovements,
    db.stockBalances,
    db.stockCounts,
  ];
}

/* ---- movements -------------------------------------------------------- */

export interface MovementInput {
  itemId: string;
  locationId: string;
  type: MovementType;
  qty: number;
  date?: string;
  direction?: AdjustmentDirection;
  reference?: string;
  party?: string;
  note?: string;
  reason?: string;
  reportId?: string;
  clientId?: string;
  recordedBy?: string;
  createdAt?: number;
}

function nextBalance(
  current: StockBalance | undefined,
  itemId: string,
  locationId: string,
  delta: number,
  createdAt: number
): StockBalance {
  return {
    itemId,
    locationId,
    onHand: roundQty((current?.onHand ?? 0) + delta),
    movementSeq: (current?.movementSeq ?? 0) + 1,
    lastMovementAt: Math.max(current?.lastMovementAt ?? 0, createdAt),
  };
}

export async function recordMovement(
  input: MovementInput
): Promise<LedgerResult<{ movement: StockMovement; balance: StockBalance }>> {
  if (input.type === "transfer_out" || input.type === "transfer_in") {
    return { ok: false, reason: "transfer_type_direct" };
  }
  if (input.type === "reversal") return { ok: false, reason: "invalid_type" };
  const qty = roundQty(Number(input.qty));
  if (!isValidQty(qty)) return { ok: false, reason: "invalid_qty" };
  if (input.type === "adjustment" && !(input.reason ?? "").trim()) {
    return { ok: false, reason: "reason_required" };
  }
  if (input.type === "return" && !(input.note ?? "").trim()) {
    return { ok: false, reason: "note_required" };
  }
  const clientId = input.clientId ?? crypto.randomUUID();
  const date = input.date ?? todayISO();
  const createdAt = input.createdAt ?? Date.now();

  return db.transaction("rw", regTables(), async () => {
    const item = await db.stockItems.get(input.itemId);
    if (!item) return { ok: false as const, reason: "item_not_found" as const };
    const location = await db.stockLocations.get(input.locationId);
    if (!location) {
      return { ok: false as const, reason: "location_not_found" as const };
    }

    const dup = await db.stockMovements.where("clientId").equals(clientId).first();
    if (dup) {
      return {
        ok: false as const,
        reason: "duplicate_client_id" as const,
        existingId: dup.id,
      };
    }

    const pair = await db.stockMovements
      .where("[itemId+locationId]")
      .equals([input.itemId, input.locationId])
      .toArray();
    if (input.type === "opening" && pair.length > 0) {
      return { ok: false as const, reason: "opening_exists" as const };
    }

    const current = await db.stockBalances.get([input.itemId, input.locationId]);
    const movement: StockMovement = {
      id: crypto.randomUUID(),
      clientId,
      itemId: input.itemId,
      locationId: input.locationId,
      date,
      type: input.type,
      qty,
      unit: item.unit,
      ...(input.type === "adjustment"
        ? { direction: input.direction === "out" ? ("out" as const) : ("in" as const) }
        : {}),
      reference: (input.reference ?? "").trim(),
      party: (input.party ?? "").trim(),
      note: (input.note ?? "").trim(),
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      ...(input.reportId ? { reportId: input.reportId } : {}),
      createdAt,
      recordedBy: (input.recordedBy ?? "").trim(),
      syncState: "pending",
    };
    const delta = signedDelta(movement);
    if (roundQty((current?.onHand ?? 0) + delta) < -EPS) {
      return {
        ok: false as const,
        reason: "negative_stock" as const,
        onHand: current?.onHand ?? 0,
      };
    }
    const balance = nextBalance(
      current,
      input.itemId,
      input.locationId,
      delta,
      createdAt
    );
    await db.stockMovements.put(movement);
    await db.stockBalances.put(balance);
    return { ok: true as const, movement, balance };
  });
}

export interface TransferInput {
  itemId: string;
  fromLocationId: string;
  toLocationId: string;
  qty: number;
  date?: string;
  reference?: string;
  party?: string;
  note?: string;
  clientId?: string;
  clientIdIn?: string;
  recordedBy?: string;
  createdAt?: number;
}

/** A transfer is two linked rows written in one transaction: both or neither.
 *  There is no in-transit bucket in v1. */
export async function recordTransfer(
  input: TransferInput
): Promise<
  LedgerResult<{
    transferId: string;
    out: StockMovement;
    into: StockMovement;
    outBalance: StockBalance;
    inBalance: StockBalance;
  }>
> {
  const qty = roundQty(Number(input.qty));
  if (!isValidQty(qty)) return { ok: false, reason: "invalid_qty" };
  if (input.fromLocationId === input.toLocationId) {
    return { ok: false, reason: "same_location" };
  }
  const clientOut = input.clientId ?? crypto.randomUUID();
  const clientIn = input.clientIdIn ?? crypto.randomUUID();
  if (clientOut === clientIn) return { ok: false, reason: "duplicate_client_id" };
  const date = input.date ?? todayISO();
  const createdAt = input.createdAt ?? Date.now();

  return db.transaction("rw", regTables(), async () => {
    const item = await db.stockItems.get(input.itemId);
    if (!item) return { ok: false as const, reason: "item_not_found" as const };
    const from = await db.stockLocations.get(input.fromLocationId);
    if (!from) {
      return { ok: false as const, reason: "location_not_found" as const };
    }
    const to = await db.stockLocations.get(input.toLocationId);
    if (!to) return { ok: false as const, reason: "location_not_found" as const };

    for (const cid of [clientOut, clientIn]) {
      const dup = await db.stockMovements.where("clientId").equals(cid).first();
      if (dup) {
        return {
          ok: false as const,
          reason: "duplicate_client_id" as const,
          existingId: dup.id,
        };
      }
    }

    const source = await db.stockBalances.get([
      input.itemId,
      input.fromLocationId,
    ]);
    const sourceOnHand = source?.onHand ?? 0;
    if (roundQty(sourceOnHand - qty) < -EPS) {
      return { ok: false as const, reason: "negative_stock" as const, onHand: sourceOnHand };
    }
    const dest = await db.stockBalances.get([input.itemId, input.toLocationId]);

    const transferId = crypto.randomUUID();
    const common = {
      itemId: input.itemId,
      date,
      qty,
      unit: item.unit,
      reference: (input.reference ?? "").trim(),
      party: (input.party ?? "").trim(),
      note: (input.note ?? "").trim(),
      transferId,
      createdAt,
      recordedBy: (input.recordedBy ?? "").trim(),
      syncState: "pending" as const,
    };
    const out: StockMovement = {
      ...common,
      id: crypto.randomUUID(),
      clientId: clientOut,
      locationId: input.fromLocationId,
      type: "transfer_out",
    };
    const into: StockMovement = {
      ...common,
      id: crypto.randomUUID(),
      clientId: clientIn,
      locationId: input.toLocationId,
      type: "transfer_in",
    };
    const outBalance = nextBalance(
      source,
      input.itemId,
      input.fromLocationId,
      -qty,
      createdAt
    );
    const inBalance = nextBalance(
      dest,
      input.itemId,
      input.toLocationId,
      qty,
      createdAt
    );
    await db.stockMovements.bulkPut([out, into]);
    await db.stockBalances.bulkPut([outBalance, inBalance]);
    return { ok: true as const, transferId, out, into, outBalance, inBalance };
  });
}

export interface ReverseInput {
  movementId: string;
  reason: string;
  date?: string;
  clientId?: string;
  recordedBy?: string;
  createdAt?: number;
}

export async function reverseMovement(
  input: ReverseInput
): Promise<LedgerResult<{ reversal: StockMovement; balance: StockBalance }>> {
  if (!input.reason.trim()) return { ok: false, reason: "reason_required" };
  const clientId = input.clientId ?? crypto.randomUUID();
  const date = input.date ?? todayISO();
  const createdAt = input.createdAt ?? Date.now();

  return db.transaction("rw", regTables(), async () => {
    const original = await db.stockMovements.get(input.movementId);
    if (!original) return { ok: false as const, reason: "not_found" as const };
    const pair = await db.stockMovements
      .where("[itemId+locationId]")
      .equals([original.itemId, original.locationId])
      .toArray();
    const check = checkReversible(original, pair, input.reason);
    if (!check.ok) {
      return { ok: false as const, reason: check.reason as LedgerFailReason };
    }
    const dup = await db.stockMovements.where("clientId").equals(clientId).first();
    if (dup) {
      return {
        ok: false as const,
        reason: "duplicate_client_id" as const,
        existingId: dup.id,
      };
    }
    const current = await db.stockBalances.get([
      original.itemId,
      original.locationId,
    ]);
    const delta = -signedDelta(original);
    if (roundQty((current?.onHand ?? 0) + delta) < -EPS) {
      return {
        ok: false as const,
        reason: "negative_stock" as const,
        onHand: current?.onHand ?? 0,
      };
    }
    const reversal: StockMovement = {
      id: crypto.randomUUID(),
      clientId,
      itemId: original.itemId,
      locationId: original.locationId,
      date,
      type: "reversal",
      qty: original.qty,
      unit: original.unit,
      reference: original.reference,
      party: original.party,
      note: original.note,
      reason: input.reason.trim(),
      reversesId: original.id,
      createdAt,
      recordedBy: (input.recordedBy ?? original.recordedBy ?? "").trim(),
      syncState: "pending",
    };
    const balance = nextBalance(
      current,
      original.itemId,
      original.locationId,
      delta,
      createdAt
    );
    await db.stockMovements.put(reversal);
    await db.stockBalances.put(balance);
    return { ok: true as const, reversal, balance };
  });
}

/** Recompute every stockBalances row from stockMovements alone. */
export async function rebuildBalances(): Promise<StockBalance[]> {
  return db.transaction("rw", [db.stockMovements, db.stockBalances], async () => {
    const all = await db.stockMovements.toArray();
    const byId = indexMovements(all);
    const rows = new Map<string, StockBalance>();
    const sorted = all
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const m of sorted) {
      const key = `${m.itemId}\u0000${m.locationId}`;
      const cur: StockBalance = rows.get(key) ?? {
        itemId: m.itemId,
        locationId: m.locationId,
        onHand: 0,
        movementSeq: 0,
        lastMovementAt: 0,
      };
      cur.onHand = roundQty(cur.onHand + signedDelta(m, byId));
      cur.movementSeq += 1;
      cur.lastMovementAt = Math.max(cur.lastMovementAt, m.createdAt);
      rows.set(key, cur);
    }
    const list = [...rows.values()];
    await db.stockBalances.clear();
    await db.stockBalances.bulkPut(list);
    return list;
  });
}

/* ---- catalogue: locations, items, levels ------------------------------ */

const LOCATION_KINDS: readonly LocationKind[] = ["site", "yard", "store"];

export interface LocationInput {
  name: string;
  kind?: LocationKind;
  project?: string;
  isSample?: boolean;
}

export async function createLocation(
  input: LocationInput
): Promise<LedgerResult<{ location: StockLocation }>> {
  const name = input.name.trim();
  if (!name) return { ok: false, reason: "invalid_name" };
  const kind = input.kind ?? "site";
  if (!LOCATION_KINDS.includes(kind)) {
    return { ok: false, reason: "invalid_kind" };
  }
  return db.transaction("rw", [db.stockLocations], async () => {
    const all = await db.stockLocations.toArray();
    const clash = all.find(
      (l) => l.name.trim().toLowerCase() === name.toLowerCase()
    );
    if (clash) {
      return {
        ok: false as const,
        reason: "duplicate_location" as const,
        existingId: clash.id,
      };
    }
    const location: StockLocation = {
      id: crypto.randomUUID(),
      name,
      kind,
      ...(kind === "site"
        ? { siteKey: normalizeSiteKey(input.project ?? "", name) }
        : {}),
      active: true,
      isSample: !!input.isSample,
      createdAt: Date.now(),
    };
    await db.stockLocations.put(location);
    return { ok: true as const, location };
  });
}

export interface CreateItemInput {
  name: string;
  unit: Unit;
  category?: string;
  locationId: string;
  reorderLevel?: number;
  targetQty?: number;
  supplier?: string;
  openingQty?: number;
  openingDate?: string;
  isSample?: boolean;
}

export async function createItem(
  input: CreateItemInput
): Promise<
  LedgerResult<{
    item: StockItem;
    level: StockLevel;
    movement?: StockMovement;
    balance?: StockBalance;
  }>
> {
  const name = input.name.trim();
  if (!name) return { ok: false, reason: "invalid_name" };
  if (!UNITS.includes(input.unit)) return { ok: false, reason: "invalid_unit" };
  const reorderLevel = roundQty(Number(input.reorderLevel ?? 0));
  const targetQty = roundQty(Number(input.targetQty ?? 0));
  const openingQty = roundQty(Number(input.openingQty ?? 0));
  if (
    !Number.isFinite(reorderLevel) ||
    !Number.isFinite(targetQty) ||
    reorderLevel < 0 ||
    targetQty < 0
  ) {
    return { ok: false, reason: "invalid_level" };
  }
  if (!Number.isFinite(openingQty) || openingQty < 0) {
    return { ok: false, reason: "invalid_qty" };
  }

  return db.transaction("rw", regTables(), async () => {
    const location = await db.stockLocations.get(input.locationId);
    if (!location) {
      return { ok: false as const, reason: "location_not_found" as const };
    }
    const now = Date.now();
    const isSample = !!input.isSample;
    const existing = (await db.stockItems.toArray()).find(
      (i) => i.name.trim().toLowerCase() === name.toLowerCase()
    );
    if (existing) {
      if (existing.isSample !== isSample) {
        return {
          ok: false as const,
          reason: "duplicate_item" as const,
          existingId: existing.id,
        };
      }
      if (existing.unit !== input.unit) {
        return {
          ok: false as const,
          reason: "unit_mismatch" as const,
          existingId: existing.id,
        };
      }
      const existingLevel = await db.stockLevels
        .where("[itemId+locationId]")
        .equals([existing.id, input.locationId])
        .first();
      if (existingLevel) {
        return { ok: false as const, reason: "level_exists" as const };
      }
    }

    const item: StockItem = existing
      ? { ...existing, active: true }
      : {
          id: crypto.randomUUID(),
          name,
          unit: input.unit,
          category: (input.category ?? "").trim(),
          active: true,
          isSample,
          createdAt: now,
        };
    const level: StockLevel = {
      id: crypto.randomUUID(),
      itemId: item.id,
      locationId: input.locationId,
      reorderLevel,
      targetQty,
      supplier: (input.supplier ?? "").trim(),
      active: true,
      updatedAt: now,
    };
    await db.stockItems.put(item);
    await db.stockLevels.put(level);

    let movement: StockMovement | undefined;
    let balance: StockBalance | undefined;
    if (openingQty > 0) {
      const createdAt = now;
      movement = {
        id: crypto.randomUUID(),
        clientId: crypto.randomUUID(),
        itemId: item.id,
        locationId: input.locationId,
        date: input.openingDate ?? todayISO(),
        type: "opening",
        qty: openingQty,
        unit: item.unit,
        reference: "",
        party: "",
        note: "",
        createdAt,
        recordedBy: "",
        syncState: "pending",
      };
      balance = nextBalance(undefined, item.id, input.locationId, openingQty, createdAt);
      await db.stockMovements.put(movement);
      await db.stockBalances.put(balance);
    }
    return { ok: true as const, item, level, movement, balance };
  });
}

export interface UpdateItemInput {
  itemId: string;
  locationId: string;
  name: string;
  category: string;
  unit: Unit;
  reorderLevel: number;
  targetQty: number;
  supplier: string;
}

export async function updateItemAndLevel(
  input: UpdateItemInput
): Promise<LedgerResult<{ item: StockItem; level: StockLevel }>> {
  const name = input.name.trim();
  if (!name) return { ok: false, reason: "invalid_name" };
  if (!UNITS.includes(input.unit)) return { ok: false, reason: "invalid_unit" };
  const reorderLevel = roundQty(Number(input.reorderLevel));
  const targetQty = roundQty(Number(input.targetQty));
  if (
    !Number.isFinite(reorderLevel) ||
    !Number.isFinite(targetQty) ||
    reorderLevel < 0 ||
    targetQty < 0
  ) {
    return { ok: false, reason: "invalid_level" };
  }
  return db.transaction("rw", regTables(), async () => {
    const item = await db.stockItems.get(input.itemId);
    if (!item) return { ok: false as const, reason: "item_not_found" as const };
    const location = await db.stockLocations.get(input.locationId);
    if (!location) {
      return { ok: false as const, reason: "location_not_found" as const };
    }
    if (input.unit !== item.unit) {
      const used = await db.stockMovements
        .where("itemId")
        .equals(item.id)
        .count();
      if (used > 0) return { ok: false as const, reason: "unit_locked" as const };
    }
    const now = Date.now();
    const nextItem: StockItem = {
      ...item,
      name,
      category: input.category.trim(),
      unit: input.unit,
    };
    const existingLevel = await db.stockLevels
      .where("[itemId+locationId]")
      .equals([item.id, input.locationId])
      .first();
    const level: StockLevel = existingLevel
      ? {
          ...existingLevel,
          reorderLevel,
          targetQty,
          supplier: input.supplier.trim(),
          active: true,
          updatedAt: now,
        }
      : {
          id: crypto.randomUUID(),
          itemId: item.id,
          locationId: input.locationId,
          reorderLevel,
          targetQty,
          supplier: input.supplier.trim(),
          active: true,
          updatedAt: now,
        };
    await db.stockItems.put(nextItem);
    await db.stockLevels.put(level);
    return { ok: true as const, item: nextItem, level };
  });
}

export async function setItemActive(
  itemId: string,
  active: boolean
): Promise<LedgerResult<{ item: StockItem }>> {
  return db.transaction("rw", [db.stockItems], async () => {
    const item = await db.stockItems.get(itemId);
    if (!item) return { ok: false as const, reason: "item_not_found" as const };
    const next = { ...item, active };
    await db.stockItems.put(next);
    return { ok: true as const, item: next };
  });
}

/** Delete only an item with no movements; otherwise deactivate it instead. */
export async function deleteItem(
  itemId: string
): Promise<LedgerResult<{ deleted: true }>> {
  return db.transaction(
    "rw",
    [db.stockItems, db.stockLevels, db.stockMovements, db.stockBalances],
    async () => {
      const item = await db.stockItems.get(itemId);
      if (!item) return { ok: false as const, reason: "item_not_found" as const };
      const used = await db.stockMovements
        .where("itemId")
        .equals(itemId)
        .count();
      if (used > 0) return { ok: false as const, reason: "has_movements" as const };
      const levels = await db.stockLevels.where("itemId").equals(itemId).toArray();
      const balances = await db.stockBalances
        .where("itemId")
        .equals(itemId)
        .toArray();
      await db.stockLevels.bulkDelete(levels.map((l) => l.id));
      await db.stockBalances.bulkDelete(
        balances.map((b) => [b.itemId, b.locationId])
      );
      await db.stockItems.delete(itemId);
      return { ok: true as const, deleted: true as const };
    }
  );
}

/** Remove the badged sample register only. Real rows are never touched. */
export async function deleteSampleRegister(): Promise<{
  ok: true;
  items: number;
  locations: number;
  movements: number;
}> {
  return db.transaction("rw", regTables(), async () => {
    const items = await db.stockItems.toArray();
    const locations = await db.stockLocations.toArray();
    const itemIds = new Set(items.filter((i) => i.isSample).map((i) => i.id));
    const locationIds = new Set(
      locations.filter((l) => l.isSample).map((l) => l.id)
    );
    const movements = (await db.stockMovements.toArray()).filter(
      (m) => itemIds.has(m.itemId) || locationIds.has(m.locationId)
    );
    const levels = (await db.stockLevels.toArray()).filter(
      (l) => itemIds.has(l.itemId) || locationIds.has(l.locationId)
    );
    const balances = (await db.stockBalances.toArray()).filter(
      (b) => itemIds.has(b.itemId) || locationIds.has(b.locationId)
    );
    const counts = (await db.stockCounts.toArray()).filter((c) =>
      locationIds.has(c.locationId)
    );
    await db.stockCounts.bulkDelete(counts.map((c) => c.id));
    await db.stockMovements.bulkDelete(movements.map((m) => m.id));
    await db.stockLevels.bulkDelete(levels.map((l) => l.id));
    await db.stockBalances.bulkDelete(
      balances.map((b) => [b.itemId, b.locationId])
    );
    await db.stockItems.bulkDelete([...itemIds]);
    await db.stockLocations.bulkDelete([...locationIds]);
    return {
      ok: true as const,
      items: itemIds.size,
      locations: locationIds.size,
      movements: movements.length,
    };
  });
}

/* ---- stock counts ----------------------------------------------------- */

export const COUNT_REASONS: readonly CountVarianceReason[] = [
  "wastage",
  "unrecorded_use",
  "counting_error",
  "other",
  "correcting_prior_count",
];

export const REASON_LABEL: Record<CountVarianceReason, string> = {
  wastage: "Wastage",
  unrecorded_use: "Unrecorded use",
  counting_error: "Counting error",
  other: "Other",
  correcting_prior_count: "Correcting prior count",
};

export const COUNT_STALE_MESSAGE =
  "Stock moved since this count started — recount or review.";

export interface StartCountInput {
  locationId: string;
  date?: string;
  countedBy?: string;
  clientId?: string;
}

/** Open a count: snapshot expected quantities and the location movement
 *  cursor in one draft stockCounts row. Nothing is posted yet. */
export async function startCount(
  input: StartCountInput
): Promise<LedgerResult<{ count: StockCount }>> {
  const clientId = input.clientId ?? crypto.randomUUID();
  const date = input.date ?? todayISO();
  return db.transaction(
    "rw",
    [
      db.stockLocations,
      db.stockItems,
      db.stockLevels,
      db.stockBalances,
      db.stockCounts,
    ],
    async () => {
      const location = await db.stockLocations.get(input.locationId);
      if (!location) {
        return { ok: false as const, reason: "location_not_found" as const };
      }
      const dup = await db.stockCounts.where("clientId").equals(clientId).first();
      if (dup) {
        return {
          ok: false as const,
          reason: "duplicate_client_id" as const,
          existingId: dup.id,
        };
      }
      const [balances, levels, items] = await Promise.all([
        db.stockBalances.where("locationId").equals(input.locationId).toArray(),
        db.stockLevels.where("locationId").equals(input.locationId).toArray(),
        db.stockItems.toArray(),
      ]);
      const itemsById = new Map(items.map((i) => [i.id, i]));
      const ids = new Set<string>();
      for (const level of levels) {
        const item = itemsById.get(level.itemId);
        if (level.active && item?.active) ids.add(level.itemId);
      }
      for (const b of balances) {
        const item = itemsById.get(b.itemId);
        if (item?.active) ids.add(b.itemId);
      }
      const onHandByItem = new Map(balances.map((b) => [b.itemId, b.onHand]));
      const lines: StockCountLine[] = [...ids]
        .sort((a, b) =>
          (itemsById.get(a)?.name ?? "").localeCompare(itemsById.get(b)?.name ?? "")
        )
        .map((itemId) => {
          const expected = onHandByItem.get(itemId) ?? 0;
          return { itemId, expected, counted: expected, variance: 0, reason: null };
        });
      const count: StockCount = {
        id: crypto.randomUUID(),
        clientId,
        locationId: input.locationId,
        date,
        countedBy: (input.countedBy ?? "").trim(),
        baseMovementSeq: locationMovementSeq(balances, input.locationId),
        lines,
        status: "draft",
        postedAt: null,
        createdAt: Date.now(),
        syncState: "pending",
      };
      await db.stockCounts.put(count);
      return { ok: true as const, count };
    }
  );
}

export interface PostCountInput {
  countId: string;
  lines: { itemId: string; counted: number; reason?: CountVarianceReason | null }[];
  countedBy?: string;
}

/** Post a draft count: one transaction writes the posted count row plus one
 *  count-generated adjustment per non-zero line, and updates balances. The
 *  expected snapshot is never recomputed; a movement since the count started
 *  changes the location cursor and blocks the post. */
export async function postCount(
  input: PostCountInput
): Promise<LedgerResult<{ count: StockCount; movements: StockMovement[] }>> {
  return db.transaction("rw", regTables(), async () => {
    const count = await db.stockCounts.get(input.countId);
    if (!count) return { ok: false as const, reason: "not_found" as const };
    if (count.status !== "draft") {
      return { ok: false as const, reason: "already_posted" as const };
    }
    const balances = await db.stockBalances
      .where("locationId")
      .equals(count.locationId)
      .toArray();
    if (locationMovementSeq(balances, count.locationId) !== count.baseMovementSeq) {
      return { ok: false as const, reason: "count_stale" as const };
    }
    const givenByItem = new Map(input.lines.map((l) => [l.itemId, l]));
    const items = await db.stockItems.toArray();
    const itemsById = new Map(items.map((i) => [i.id, i]));
    const balByItem = new Map(balances.map((b) => [b.itemId, b]));
    const now = Date.now();
    const countedBy = (input.countedBy ?? count.countedBy ?? "").trim();
    const nextLines: StockCountLine[] = [];
    const movements: StockMovement[] = [];
    const nextBalances: StockBalance[] = [];

    for (const line of count.lines) {
      const item = itemsById.get(line.itemId);
      if (!item) {
        return { ok: false as const, reason: "item_not_found" as const };
      }
      const given = givenByItem.get(line.itemId);
      const counted = given ? roundQty(Number(given.counted)) : line.counted;
      if (!Number.isFinite(counted) || counted < 0) {
        return { ok: false as const, reason: "invalid_counted" as const };
      }
      const variance = varianceOf(counted, line.expected);
      const reason = given?.reason ?? line.reason ?? null;
      if (variance !== 0) {
        if (!reason || !COUNT_REASONS.includes(reason)) {
          return { ok: false as const, reason: "reason_required" as const };
        }
      }
      nextLines.push({
        itemId: line.itemId,
        expected: line.expected,
        counted,
        variance,
        reason: variance === 0 ? null : reason,
      });
      if (variance !== 0) {
        const clientId = `${count.clientId}:${line.itemId}`;
        const dup = await db.stockMovements.where("clientId").equals(clientId).first();
        if (dup) {
          return {
            ok: false as const,
            reason: "duplicate_client_id" as const,
            existingId: dup.id,
          };
        }
        const current = balByItem.get(line.itemId);
        const nextOnHand = roundQty((current?.onHand ?? 0) + variance);
        if (nextOnHand < -EPS) {
          return {
            ok: false as const,
            reason: "negative_stock" as const,
            onHand: current?.onHand ?? 0,
          };
        }
        movements.push({
          id: crypto.randomUUID(),
          clientId,
          itemId: line.itemId,
          locationId: count.locationId,
          date: count.date,
          type: "adjustment",
          direction: variance > 0 ? "in" : "out",
          qty: Math.abs(variance),
          unit: item.unit,
          reason: reason ?? undefined,
          countId: count.id,
          reference: "",
          party: "",
          note: `Stock count ${count.date}`,
          createdAt: now,
          recordedBy: countedBy,
          syncState: "pending",
        });
        nextBalances.push({
          itemId: line.itemId,
          locationId: count.locationId,
          onHand: nextOnHand,
          movementSeq: (current?.movementSeq ?? 0) + 1,
          lastMovementAt: Math.max(current?.lastMovementAt ?? 0, now),
        });
      }
    }

    const posted: StockCount = {
      ...count,
      lines: nextLines,
      status: "posted",
      postedAt: now,
      countedBy,
      syncState: "pending",
    };
    if (movements.length) await db.stockMovements.bulkPut(movements);
    if (nextBalances.length) await db.stockBalances.bulkPut(nextBalances);
    await db.stockCounts.put(posted);
    return { ok: true as const, count: posted, movements };
  });
}

/** Drop an unposted draft count (cancelled count sheet). */
export async function cancelCount(
  countId: string
): Promise<LedgerResult<{ cancelled: true }>> {
  return db.transaction("rw", [db.stockCounts], async () => {
    const count = await db.stockCounts.get(countId);
    if (!count) return { ok: false as const, reason: "not_found" as const };
    if (count.status === "posted") {
      return { ok: false as const, reason: "already_posted" as const };
    }
    await db.stockCounts.delete(countId);
    return { ok: true as const, cancelled: true as const };
  });
}

/* ---- undo before sync -------------------------------------------------- */

/** Undo a fresh unsynced movement (and its transfer partner) within the
 *  snackbar window. Rows are removed and the affected balances rebuilt from
 *  the remaining movements inside one transaction. Anything already synced
 *  must be reversed instead. */
export async function undoUnsyncedMovement(
  movementId: string
): Promise<LedgerResult<{ undone: number }>> {
  return db.transaction("rw", [db.stockMovements, db.stockBalances], async () => {
    const movement = await db.stockMovements.get(movementId);
    if (!movement) return { ok: false as const, reason: "not_found" as const };
    const rows = movement.transferId
      ? await db.stockMovements
          .where("transferId")
          .equals(movement.transferId)
          .toArray()
      : [movement];
    if (rows.some((r) => r.syncState !== "pending")) {
      return { ok: false as const, reason: "already_synced" as const };
    }
    const pairs = new Map<string, { itemId: string; locationId: string }>();
    for (const r of rows) {
      pairs.set(`${r.itemId}\u0000${r.locationId}`, {
        itemId: r.itemId,
        locationId: r.locationId,
      });
    }
    await db.stockMovements.bulkDelete(rows.map((r) => r.id));
    for (const { itemId, locationId } of pairs.values()) {
      const remaining = await db.stockMovements
        .where("[itemId+locationId]")
        .equals([itemId, locationId])
        .toArray();
      if (remaining.length === 0) {
        await db.stockBalances.delete([itemId, locationId]);
      } else {
        await db.stockBalances.put({
          itemId,
          locationId,
          onHand: computeOnHand(remaining),
          movementSeq: remaining.length,
          lastMovementAt: remaining.reduce(
            (max, r) => Math.max(max, r.createdAt),
            0
          ),
        });
      }
    }
    return { ok: true as const, undone: rows.length };
  });
}

/* ---- variance report --------------------------------------------------- */

export interface VarianceReportRow {
  countId: string;
  date: string;
  postedAt: number;
  itemId: string;
  itemName: string;
  unit: string;
  opening: number;
  received: number;
  issued: number;
  expected: number;
  counted: number;
  variance: number;
  variancePct: number | null;
  reason: string;
  countedBy: string;
}

export interface VarianceReportInput {
  locationId: string;
  from: string;
  to: string;
  counts: readonly StockCount[];
  movements: readonly StockMovement[];
  items: readonly StockItem[];
}

export interface VarianceReport {
  rows: VarianceReportRow[];
  totals: {
    expected: number;
    counted: number;
    variance: number;
    ledgerAdjustments: number;
    reconciled: boolean;
  };
}

/** Variance report for one location and date range, generated from posted
 *  counts and the ledger rows. It never edits or re-derives the snapshot. */
export function buildVarianceReport(input: VarianceReportInput): VarianceReport {
  const itemsById = new Map(input.items.map((i) => [i.id, i]));
  const byId = indexMovements(input.movements);
  const postedCounts = input.counts.filter(
    (c) =>
      c.status === "posted" &&
      c.locationId === input.locationId &&
      c.date >= input.from &&
      c.date <= input.to
  );
  const countIds = new Set(postedCounts.map((c) => c.id));
  const rows: VarianceReportRow[] = [];

  for (const count of postedCounts) {
    for (const line of count.lines) {
      const item = itemsById.get(line.itemId);
      let opening = 0;
      let received = 0;
      let issued = 0;
      for (const m of input.movements) {
        if (m.itemId !== line.itemId || m.locationId !== input.locationId) continue;
        if (m.date < input.from || m.date > input.to || m.date > count.date) continue;
        if (m.countId && countIds.has(m.countId)) continue;
        let cat: string = m.type;
        if (m.type === "reversal") {
          const original = m.reversesId ? byId.get(m.reversesId) : undefined;
          if (original) cat = original.type;
        }
        const delta = signedDelta(m, byId);
        if (cat === "opening") opening += delta;
        else if (cat === "receipt" || cat === "transfer_in" || cat === "return") {
          received += delta;
        } else if (cat === "issue" || cat === "transfer_out") issued += -delta;
      }
      const throughput = received + issued;
      const variancePct =
        throughput > 0
          ? Math.round((line.variance / throughput) * 1000) / 10
          : null;
      rows.push({
        countId: count.id,
        date: count.date,
        postedAt: count.postedAt ?? 0,
        itemId: line.itemId,
        itemName: item?.name ?? line.itemId,
        unit: item?.unit ?? "pcs",
        opening: roundQty(opening),
        received: roundQty(received),
        issued: roundQty(issued),
        expected: line.expected,
        counted: line.counted,
        variance: line.variance,
        variancePct,
        reason: line.reason ?? "",
        countedBy: count.countedBy,
      });
    }
  }
  rows.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.postedAt - b.postedAt ||
      a.itemName.localeCompare(b.itemName)
  );

  let expected = 0;
  let counted = 0;
  let variance = 0;
  for (const row of rows) {
    expected += row.expected;
    counted += row.counted;
    variance += row.variance;
  }
  let ledgerAdjustments = 0;
  for (const m of input.movements) {
    if (m.type !== "adjustment" || !m.countId || !countIds.has(m.countId)) continue;
    ledgerAdjustments += signedDelta(m, byId);
  }
  expected = roundQty(expected);
  counted = roundQty(counted);
  variance = roundQty(variance);
  ledgerAdjustments = roundQty(ledgerAdjustments);
  return {
    rows,
    totals: {
      expected,
      counted,
      variance,
      ledgerAdjustments,
      reconciled: variance === ledgerAdjustments,
    },
  };
}

export function varianceReportCsv(report: VarianceReport): string {
  const header = [
    "Date",
    "Item",
    "Unit",
    "Opening",
    "Received",
    "Issued",
    "Expected",
    "Counted",
    "Variance",
    "Variance %",
    "Reason",
    "Counted by",
  ];
  const esc = (v: string | number | null) => {
    const s = v === null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = report.rows.map((r) =>
    [
      r.date,
      r.itemName,
      r.unit,
      r.opening,
      r.received,
      r.issued,
      r.expected,
      r.counted,
      r.variance,
      r.variancePct === null ? "" : r.variancePct,
      r.reason ? (REASON_LABEL[r.reason as CountVarianceReason] ?? r.reason) : "",
      r.countedBy,
    ]
      .map(esc)
      .join(",")
  );
  lines.push(
    [
      "TOTAL",
      "",
      "",
      "",
      "",
      "",
      report.totals.expected,
      report.totals.counted,
      report.totals.variance,
      "",
      "",
      "",
    ]
      .map(esc)
      .join(",")
  );
  return [header.join(","), ...lines].join("\n");
}

/* Keep the table-name tuple referenced so a schema rename fails type-check. */
export type RegisterTableName = (typeof TABLES)[number];
