/* Handover pack tests (gate G25). Pure functions, no browser. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HANDOVER_FORMAT,
  HANDOVER_SCHEMA_VERSION,
  buildHandoverPack,
  handoverCsv,
  handoverJson,
} from "../src/register/handover.ts";
import { buildVarianceReport } from "../src/register/ledger.ts";
import type {
  StockCount,
  StockItem,
  StockLocation,
  StockMovement,
} from "../src/register/types.ts";

const site: StockLocation = {
  id: "loc-site",
  name: "Site X",
  kind: "site",
  siteKey: "site-x",
  active: true,
  isSample: false,
  createdAt: 1,
};
const yard: StockLocation = {
  id: "loc-yard",
  name: "Yard",
  kind: "yard",
  active: true,
  isSample: false,
  createdAt: 1,
};
const cement: StockItem = {
  id: "i-cement",
  name: "Cement",
  unit: "bags",
  category: "Material",
  active: true,
  isSample: false,
  createdAt: 1,
};
const sand: StockItem = {
  id: "i-sand",
  name: "Sand",
  unit: "tonnes",
  category: "Material",
  active: true,
  isSample: false,
  createdAt: 1,
};

let seq = 0;
function mv(p: Partial<StockMovement> & Pick<StockMovement, "id" | "type" | "qty" | "date">): StockMovement {
  seq += 1;
  return {
    clientId: `c-${p.id}`,
    itemId: cement.id,
    locationId: site.id,
    unit: "bags",
    reference: "",
    party: "",
    note: "",
    createdAt: 1000 + seq,
    recordedBy: "Tester",
    syncState: "pending",
    ...p,
  };
}

const movements: StockMovement[] = [
  mv({ id: "m-open", type: "opening", qty: 20, date: "2026-12-01" }),
  mv({ id: "m-before", type: "issue", qty: 2, date: "2026-12-05" }),
  mv({
    id: "m-receipt",
    type: "receipt",
    qty: 10,
    date: "2026-12-10",
    reference: "D-1",
    note: 'Drop, "urgent"',
  }),
  mv({ id: "m-issue1", type: "issue", qty: 5, date: "2026-12-13" }),
  mv({ id: "m-issue2", type: "issue", qty: 4, date: "2026-12-14" }),
  mv({ id: "m-rev", type: "reversal", qty: 4, date: "2026-12-15", reversesId: "m-issue2" }),
  mv({
    id: "m-adj",
    type: "adjustment",
    qty: 2,
    direction: "out",
    date: "2026-12-16",
    countId: "count-1",
    reason: "wastage",
  }),
  mv({ id: "m-sand", type: "transfer_in", itemId: sand.id, unit: "tonnes", qty: 3, date: "2026-12-17" }),
  // Other location: never in this pack.
  mv({ id: "m-yard", type: "issue", qty: 9, date: "2026-12-12", locationId: yard.id }),
  // After the range: never in this pack.
  mv({ id: "m-after", type: "receipt", qty: 7, date: "2026-12-21" }),
];

const counts: StockCount[] = [
  {
    id: "count-1",
    clientId: "cc-1",
    locationId: site.id,
    date: "2026-12-16",
    countedBy: "Tester",
    baseMovementSeq: 5,
    lines: [{ itemId: cement.id, expected: 23, counted: 21, variance: -2, reason: "wastage" }],
    status: "posted",
    postedAt: 5000,
    createdAt: 4000,
    syncState: "pending",
  },
  {
    id: "count-draft",
    clientId: "cc-2",
    locationId: site.id,
    date: "2026-12-18",
    countedBy: "Tester",
    baseMovementSeq: 5,
    lines: [{ itemId: cement.id, expected: 21, counted: 20, variance: -1, reason: null }],
    status: "draft",
    postedAt: null,
    createdAt: 4500,
    syncState: "pending",
  },
  {
    id: "count-yard",
    clientId: "cc-3",
    locationId: yard.id,
    date: "2026-12-18",
    countedBy: "Tester",
    baseMovementSeq: 1,
    lines: [{ itemId: cement.id, expected: 9, counted: 8, variance: -1, reason: "other" }],
    status: "posted",
    postedAt: 6000,
    createdAt: 5000,
    syncState: "pending",
  },
];

function build(overrides: Partial<Parameters<typeof buildHandoverPack>[0]> = {}) {
  return buildHandoverPack({
    location: site,
    from: "2026-12-10",
    to: "2026-12-20",
    items: [cement, sand],
    movements,
    counts,
    generatedAt: Date.UTC(2026, 11, 23, 12, 0, 0),
    ...overrides,
  });
}

test("G25 handover pack — rows filtered by location and range, reversals kept, totals reconcile", () => {
  const pack = build();
  assert.equal(pack.format, HANDOVER_FORMAT);
  assert.equal(pack.schemaVersion, HANDOVER_SCHEMA_VERSION);
  assert.equal(pack.generatedAt, "2026-12-23T12:00:00.000Z");
  assert.equal(pack.location.name, "Site X");

  // Inclusive range, other location and after-range rows excluded.
  assert.deepEqual(
    pack.movements.map((m) => m.id),
    ["m-receipt", "m-issue1", "m-issue2", "m-rev", "m-adj", "m-sand"]
  );
  const rev = pack.movements.find((m) => m.id === "m-rev")!;
  assert.equal(rev.type, "reversal");
  assert.equal(rev.signedQty, 4);
  assert.equal(rev.reversesId, "m-issue2");
  const adj = pack.movements.find((m) => m.id === "m-adj")!;
  assert.equal(adj.signedQty, -2);
  assert.equal(adj.countId, "count-1");
  assert.equal(adj.reason, "wastage");

  // Variance section equals the variance report for the same range.
  assert.deepEqual(
    pack.variance,
    buildVarianceReport({
      locationId: site.id,
      from: "2026-12-10",
      to: "2026-12-20",
      counts,
      movements,
      items: [cement, sand],
    })
  );
  assert.equal(pack.variance.rows.length, 1);
  assert.equal(pack.variance.totals.variance, -2);

  // Per-item totals: before-range rows sit in opening, in-range in the movement sum.
  assert.deepEqual(pack.items, [
    {
      itemId: "i-cement",
      itemName: "Cement",
      unit: "bags",
      opening: 18,
      inRange: 3,
      closing: 21,
      countVariance: -2,
      ledgerAdjustments: -2,
      reconciled: true,
    },
    {
      itemId: "i-sand",
      itemName: "Sand",
      unit: "tonnes",
      opening: 0,
      inRange: 3,
      closing: 3,
      countVariance: 0,
      ledgerAdjustments: 0,
      reconciled: true,
    },
  ]);
  assert.deepEqual(pack.totals, {
    movements: 6,
    reversals: 1,
    countVariance: -2,
    ledgerAdjustments: -2,
    reconciled: true,
  });
});

test("G25 handover pack — missing count adjustment is reported as not reconciled", () => {
  const pack = build({ movements: movements.filter((m) => m.id !== "m-adj") });
  assert.equal(pack.totals.countVariance, -2);
  assert.equal(pack.totals.ledgerAdjustments, 0);
  assert.equal(pack.totals.reconciled, false);
  const cementTotal = pack.items.find((i) => i.itemId === "i-cement")!;
  assert.equal(cementTotal.closing, 23);
  assert.equal(cementTotal.reconciled, false);
  const sandTotal = pack.items.find((i) => i.itemId === "i-sand")!;
  assert.equal(sandTotal.reconciled, true);
});

test("G25 handover pack — empty range has no rows, opening equals closing, zero totals", () => {
  const pack = build({ from: "2027-01-01", to: "2027-01-31" });
  assert.deepEqual(pack.movements, []);
  assert.deepEqual(pack.variance.rows, []);
  assert.deepEqual(pack.totals, {
    movements: 0,
    reversals: 0,
    countVariance: 0,
    ledgerAdjustments: 0,
    reconciled: true,
  });
  // Opening at 2027-01-01 is every movement at the site before that date,
  // including the 2026-12-21 receipt that fell outside the December range.
  assert.equal(pack.items.find((i) => i.itemId === "i-cement")!.opening, 28);
  assert.equal(pack.items.find((i) => i.itemId === "i-cement")!.closing, 28);
  assert.equal(pack.items.find((i) => i.itemId === "i-sand")!.closing, 3);
});

test("G25 handover pack — JSON round-trips and CSV carries movements, variance and totals", () => {
  const pack = build();
  assert.deepEqual(JSON.parse(handoverJson(pack)), pack);

  const csv = handoverCsv(pack);
  assert.match(csv, /^PAVECON HANDOVER PACK\nLocation,Site X\nFrom,2026-12-10\nTo,2026-12-20\n/);
  assert.match(csv, /\nMOVEMENTS\nDate,Item,Unit,Type,Qty,Signed qty,Reference,Party,Note,Reason,Reverses,Count,Report\n/);
  assert.ok(csv.includes('2026-12-10,Cement,bags,receipt,10,10,D-1,,"Drop, ""urgent""",,,,'));
  assert.ok(csv.includes("2026-12-15,Cement,bags,reversal,4,4,,,,"));
  assert.ok(csv.includes(",m-issue2,,"));
  assert.ok(csv.includes(",count-1,"));
  assert.ok(csv.includes("\nVARIANCE\nDate,Item,Unit,Opening,Received,Issued,Expected,Counted,Variance,Variance %,Reason,Counted by\n"));
  assert.ok(csv.includes("TOTAL,,,,,,23,21,-2,,,"));
  assert.ok(csv.includes("\nTOTALS\nItem,Unit,Opening,In range,Closing,Count variance,Ledger adjustments,Reconciled\n"));
  assert.ok(csv.includes("Cement,bags,18,3,21,-2,-2,yes"));
  assert.ok(csv.includes("Sand,tonnes,0,3,3,0,0,yes"));
  assert.ok(csv.includes("ALL,,,,,-2,-2,yes"));
  // Draft and other-location counts never leak into the pack.
  assert.ok(!csv.includes("count-draft"));
  assert.ok(!csv.includes("count-yard"));
});
