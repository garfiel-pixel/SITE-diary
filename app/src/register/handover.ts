/* Handover pack (R5, G25) — a portable, offline record of one location for a
   date range: the movement ledger (including reversals and count-generated
   adjustments), the variance report rows, and per-item totals that reconcile
   to the ledger. Pure functions so node --test can load them directly.

   Everything here is derived from stockMovements and posted stockCounts;
   nothing is edited or re-derived from a cached balance. */

import {
  buildVarianceReport,
  indexMovements,
  roundQty,
  signedDelta,
  varianceReportCsv,
  type VarianceReport,
} from "./ledger.ts";
import type {
  MovementType,
  StockCount,
  StockItem,
  StockLocation,
  StockMovement,
} from "./types.ts";

export const HANDOVER_FORMAT = "pavecon-handover";
export const HANDOVER_SCHEMA_VERSION = 1;

export interface HandoverInput {
  location: StockLocation;
  from: string;
  to: string;
  items: readonly StockItem[];
  movements: readonly StockMovement[];
  counts: readonly StockCount[];
  generatedAt: number;
}

export interface HandoverMovementRow {
  id: string;
  date: string;
  type: MovementType;
  itemId: string;
  itemName: string;
  unit: string;
  qty: number;
  signedQty: number;
  reference: string;
  party: string;
  note: string;
  reason: string;
  reversesId: string | null;
  countId: string | null;
  reportId: string | null;
  clientId: string;
  syncState: string;
  createdAt: number;
}

export interface HandoverItemTotal {
  itemId: string;
  itemName: string;
  unit: string;
  opening: number;
  inRange: number;
  closing: number;
  countVariance: number;
  ledgerAdjustments: number;
  reconciled: boolean;
}

export interface HandoverPack {
  format: typeof HANDOVER_FORMAT;
  schemaVersion: number;
  generatedAt: string;
  location: {
    id: string;
    name: string;
    kind: string;
    siteKey: string | null;
  };
  from: string;
  to: string;
  movements: HandoverMovementRow[];
  variance: VarianceReport;
  items: HandoverItemTotal[];
  totals: {
    movements: number;
    reversals: number;
    countVariance: number;
    ledgerAdjustments: number;
    reconciled: boolean;
  };
}

/** Build the handover pack for one location and inclusive date range. */
export function buildHandoverPack(input: HandoverInput): HandoverPack {
  const itemsById = new Map(input.items.map((i) => [i.id, i]));
  const byId = indexMovements(input.movements);

  const atLocation = input.movements.filter(
    (m) => m.locationId === input.location.id
  );
  const inRange = atLocation
    .filter((m) => m.date >= input.from && m.date <= input.to)
    .slice()
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    );

  const rows: HandoverMovementRow[] = inRange.map((m) => {
    const item = itemsById.get(m.itemId);
    return {
      id: m.id,
      date: m.date,
      type: m.type,
      itemId: m.itemId,
      itemName: item?.name ?? m.itemId,
      unit: m.unit,
      qty: m.qty,
      signedQty: roundQty(signedDelta(m, byId)),
      reference: m.reference,
      party: m.party,
      note: m.note,
      reason: m.reason ?? "",
      reversesId: m.reversesId ?? null,
      countId: m.countId ?? null,
      reportId: m.reportId ?? null,
      clientId: m.clientId,
      syncState: m.syncState,
      createdAt: m.createdAt,
    };
  });

  const variance = buildVarianceReport({
    locationId: input.location.id,
    from: input.from,
    to: input.to,
    counts: input.counts,
    movements: input.movements,
    items: input.items,
  });

  const postedCounts = input.counts.filter(
    (c) =>
      c.status === "posted" &&
      c.locationId === input.location.id &&
      c.date >= input.from &&
      c.date <= input.to
  );
  const countIds = new Set(postedCounts.map((c) => c.id));

  // Every item that moved at this location at any time, plus any item that
  // appears in the variance rows for this range.
  const itemIds = new Set<string>();
  for (const m of atLocation) itemIds.add(m.itemId);
  for (const r of variance.rows) itemIds.add(r.itemId);

  const items: HandoverItemTotal[] = Array.from(itemIds)
    .map((itemId) => {
      const item = itemsById.get(itemId);
      let opening = 0;
      let inRangeSum = 0;
      let countVariance = 0;
      let ledgerAdjustments = 0;
      for (const m of atLocation) {
        if (m.itemId !== itemId) continue;
        const delta = signedDelta(m, byId);
        if (m.date < input.from) opening += delta;
        else if (m.date <= input.to) {
          inRangeSum += delta;
          if (m.type === "adjustment" && m.countId && countIds.has(m.countId)) {
            ledgerAdjustments += delta;
          }
        }
      }
      for (const r of variance.rows) {
        if (r.itemId === itemId) countVariance += r.variance;
      }
      opening = roundQty(opening);
      inRangeSum = roundQty(inRangeSum);
      countVariance = roundQty(countVariance);
      ledgerAdjustments = roundQty(ledgerAdjustments);
      return {
        itemId,
        itemName: item?.name ?? itemId,
        unit: item?.unit ?? "pcs",
        opening,
        inRange: inRangeSum,
        closing: roundQty(opening + inRangeSum),
        countVariance,
        ledgerAdjustments,
        reconciled: countVariance === ledgerAdjustments,
      };
    })
    .sort((a, b) => a.itemName.localeCompare(b.itemName));

  return {
    format: HANDOVER_FORMAT,
    schemaVersion: HANDOVER_SCHEMA_VERSION,
    generatedAt: new Date(input.generatedAt).toISOString(),
    location: {
      id: input.location.id,
      name: input.location.name,
      kind: input.location.kind,
      siteKey: input.location.siteKey ?? null,
    },
    from: input.from,
    to: input.to,
    movements: rows,
    variance,
    items,
    totals: {
      movements: rows.length,
      reversals: rows.filter((r) => r.type === "reversal").length,
      countVariance: variance.totals.variance,
      ledgerAdjustments: variance.totals.ledgerAdjustments,
      reconciled: variance.totals.reconciled,
    },
  };
}

function csvEsc(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvLine(values: (string | number | null)[]): string {
  return values.map(csvEsc).join(",");
}

/** Plain-text pack: header, MOVEMENTS, VARIANCE (same rows/totals as the
 *  variance report) and TOTALS per item. */
export function handoverCsv(pack: HandoverPack): string {
  const lines: string[] = [];
  lines.push("PAVECON HANDOVER PACK");
  lines.push(csvLine(["Location", pack.location.name]));
  lines.push(csvLine(["From", pack.from]));
  lines.push(csvLine(["To", pack.to]));
  lines.push(csvLine(["Generated", pack.generatedAt]));
  lines.push(csvLine(["Schema", pack.schemaVersion]));
  lines.push("");
  lines.push("MOVEMENTS");
  lines.push(
    csvLine([
      "Date",
      "Item",
      "Unit",
      "Type",
      "Qty",
      "Signed qty",
      "Reference",
      "Party",
      "Note",
      "Reason",
      "Reverses",
      "Count",
      "Report",
    ])
  );
  for (const m of pack.movements) {
    lines.push(
      csvLine([
        m.date,
        m.itemName,
        m.unit,
        m.type,
        m.qty,
        m.signedQty,
        m.reference,
        m.party,
        m.note,
        m.reason,
        m.reversesId ?? "",
        m.countId ?? "",
        m.reportId ?? "",
      ])
    );
  }
  lines.push("");
  lines.push("VARIANCE");
  lines.push(varianceReportCsv(pack.variance));
  lines.push("");
  lines.push("TOTALS");
  lines.push(
    csvLine([
      "Item",
      "Unit",
      "Opening",
      "In range",
      "Closing",
      "Count variance",
      "Ledger adjustments",
      "Reconciled",
    ])
  );
  for (const item of pack.items) {
    lines.push(
      csvLine([
        item.itemName,
        item.unit,
        item.opening,
        item.inRange,
        item.closing,
        item.countVariance,
        item.ledgerAdjustments,
        item.reconciled ? "yes" : "no",
      ])
    );
  }
  lines.push(
    csvLine([
      "ALL",
      "",
      "",
      "",
      "",
      pack.totals.countVariance,
      pack.totals.ledgerAdjustments,
      pack.totals.reconciled ? "yes" : "no",
    ])
  );
  return lines.join("\n");
}

/** JSON text for the pack (stable field order, pretty printed). */
export function handoverJson(pack: HandoverPack): string {
  return JSON.stringify(pack, null, 2);
}
