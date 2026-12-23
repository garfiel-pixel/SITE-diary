/* Selector / dashboard snapshot tests (gate G21).
   Pure functions: fixed data, fixed `now`, exact strings. */
import "fake-indexeddb/auto";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  buildDashboard,
  buildOrderList,
  describeStock,
  summarizeDiaries,
} from "../src/register/selectors.ts";
import type {
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "../src/register/types.ts";

after(() => {
  /* nothing to close: no database is opened by these tests */
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0); // 23 Dec 2026, 12:00 UTC
const TODAY = "2026-12-23";

const items: StockItem[] = [
  { id: "cement", name: "Cement", unit: "bags", category: "Material", active: true, isSample: false, createdAt: 1 },
  { id: "gravel", name: "Gravel", unit: "tonnes", category: "Material", active: true, isSample: false, createdAt: 1 },
  { id: "sand", name: "Sand", unit: "tonnes", category: "Material", active: true, isSample: false, createdAt: 1 },
  { id: "sample", name: "Sample cement", unit: "bags", category: "Material", active: true, isSample: true, createdAt: 1 },
];

const locations: StockLocation[] = [
  { id: "sitex", name: "Site X", kind: "site", active: true, isSample: false, createdAt: 1 },
  { id: "yard", name: "Yard", kind: "yard", active: true, isSample: false, createdAt: 1 },
  { id: "store", name: "Store", kind: "store", active: true, isSample: false, createdAt: 1 },
  { id: "sampleloc", name: "Sample Site", kind: "site", active: true, isSample: true, createdAt: 1 },
];

const levels: StockLevel[] = [
  { id: "l1", itemId: "cement", locationId: "sitex", reorderLevel: 15, targetQty: 40, supplier: "", active: true, updatedAt: 1 },
  { id: "l2", itemId: "gravel", locationId: "sitex", reorderLevel: 10, targetQty: 20, supplier: "", active: true, updatedAt: 1 },
  { id: "l3", itemId: "cement", locationId: "yard", reorderLevel: 10, targetQty: 40, supplier: "", active: true, updatedAt: 1 },
  { id: "l4", itemId: "sand", locationId: "store", reorderLevel: 5, targetQty: 10, supplier: "", active: true, updatedAt: 1 },
  { id: "l5", itemId: "sample", locationId: "sampleloc", reorderLevel: 20, targetQty: 50, supplier: "", active: true, updatedAt: 1 },
];

const balances: StockBalance[] = [
  { itemId: "cement", locationId: "sitex", onHand: 10, movementSeq: 3, lastMovementAt: NOW - 3 * DAY },
  { itemId: "gravel", locationId: "sitex", onHand: 30, movementSeq: 1, lastMovementAt: NOW - 20 * DAY },
  { itemId: "cement", locationId: "yard", onHand: 0, movementSeq: 0, lastMovementAt: 0 },
  { itemId: "sand", locationId: "store", onHand: 12, movementSeq: 1, lastMovementAt: NOW - 10 * DAY },
  { itemId: "sample", locationId: "sampleloc", onHand: 0, movementSeq: 0, lastMovementAt: 0 },
];

const movements: StockMovement[] = [
  {
    id: "m1",
    clientId: "c1",
    itemId: "cement",
    locationId: "sitex",
    date: "2026-12-20",
    type: "issue",
    qty: 10,
    unit: "bags",
    reference: "",
    party: "",
    note: "",
    createdAt: NOW - 3 * DAY,
    recordedBy: "",
    syncState: "uploaded",
  },
];

function postedCount(
  id: string,
  locationId: string,
  date: string,
  postedAt: number,
  lines: { itemId: string; expected: number; counted: number; variance: number; reason: StockCount["lines"][number]["reason"] }[]
): StockCount {
  return {
    id,
    clientId: `cc-${id}`,
    locationId,
    date,
    countedBy: "",
    baseMovementSeq: 0,
    lines,
    status: "posted",
    postedAt,
    createdAt: postedAt,
    syncState: "uploaded",
  };
}

const counts: StockCount[] = [
  postedCount("c-cement", "sitex", "2026-12-21", NOW - 1 * DAY, [
    { itemId: "cement", expected: 12, counted: 10, variance: -2, reason: "wastage" },
  ]),
  postedCount("c-gravel", "sitex", "2026-12-21", NOW - 2 * DAY, [
    { itemId: "gravel", expected: 32, counted: 30, variance: -2, reason: "wastage" },
  ]),
];

const reports = [
  { id: "r1", date: TODAY, site: "Site X", shift: "day", syncState: "draft" },
  { id: "r2", date: TODAY, site: "Site Y", shift: "night", syncState: "uploaded" },
];

function snapshot(overrides: Partial<Parameters<typeof buildDashboard>[0]> = {}) {
  return buildDashboard({
    items,
    locations,
    levels,
    balances,
    movements,
    counts,
    reports,
    today: TODAY,
    now: NOW,
    ...overrides,
  });
}

test("G21 snippets — exact out / low / variance / ok strings and order quantities", () => {
  const snap = snapshot();
  assert.equal(snap.cards.length, 4);

  // Ranked: out, then low, then variance; real stock ahead of sample at the
  // same tone.
  const out = snap.cards[0]!;
  assert.equal(out.tone, "out");
  assert.equal(out.status, "out");
  assert.equal(out.sample, false);
  assert.equal(out.sentence, "Cement · Yard — out of stock. Order about 40 bags now.");
  assert.equal(out.orderQty, 40);
  assert.equal(out.meta, "No movements yet");

  // Sample stock is shown on the dashboard, badged, with the same sentence.
  const sampleCard = snap.cards[1]!;
  assert.equal(sampleCard.tone, "out");
  assert.equal(sampleCard.sample, true);
  assert.equal(
    sampleCard.sentence,
    "Sample cement · Sample Site — out of stock. Order about 50 bags now."
  );

  const low = snap.cards[2]!;
  assert.equal(low.tone, "low");
  assert.equal(low.status, "low");
  assert.equal(low.sample, false);
  assert.equal(
    low.sentence,
    "Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags."
  );
  assert.equal(low.orderQty, 30);
  assert.equal(low.meta, "Last movement: issued 10 bags · 20 Dec");
  assert.equal(low.variance?.variance, -2);

  const variance = snap.cards[3]!;
  assert.equal(variance.tone, "variance");
  assert.equal(variance.status, "ok");
  assert.equal(
    variance.sentence,
    "Gravel · Site X — count on 21 Dec found 2 tonnes short (wastage)."
  );
  assert.equal(variance.orderQty, null);
  assert.equal(variance.meta, "Count posted 21 Dec");

  // A stocked location with no variance gets the OK sentence.
  assert.deepEqual(snap.okLocations, [
    {
      locationId: "store",
      locationName: "Store",
      sentence: "All stocked at Store. No count variance posted in the last 14 days.",
    },
  ]);

  // Sample stock is badged on the dashboard but never in the order list;
  // real totals ignore it.
  assert.equal(snap.cards.filter((c) => c.sample).length, 1);
  assert.equal(snap.orderList.sampleExcluded, 1);
  assert.equal(snap.orderList.text.includes("Sample cement"), false);
  assert.equal(
    snap.okLocations.some((o) => o.locationId === "sampleloc"),
    false
  );
  assert.deepEqual(snap.totals, { lowOrOut: 2, attention: 4, locations: 3, items: 3 });

  // Variance KPI (30 days by postedAt) and last count.
  assert.equal(snap.variance30.total, -4);
  assert.equal(snap.variance30.rows, 2);
  assert.equal(snap.variance30.counts, 2);
  assert.equal(snap.variance30.unit, "bags");
  assert.deepEqual(snap.variance30.reasons, ["Wastage"]);
  assert.deepEqual(snap.lastCount, {
    locationName: "Site X",
    date: "2026-12-21",
    varianceLines: 1,
  });

  // Briefing is the same sentences, never rewritten.
  assert.ok(snap.briefing.startsWith(out.sentence));
  assert.ok(snap.briefing.includes(low.sentence));
  assert.ok(snap.briefing.includes("1 diary is still a draft on this phone."));
});

test("G21 order list — matches levels, grouped by location, sample excluded, no invented quantity", () => {
  const snap = snapshot();
  const list = snap.orderList;
  assert.equal(list.count, 2);
  assert.deepEqual(
    list.groups.map((g) => g.locationName),
    ["Site X", "Yard"]
  );
  assert.equal(
    list.text,
    [
      "ORDER LIST — 23 Dec",
      "Site X",
      "• Cement × 30 bags (10 on hand, reorder at 15)",
      "",
      "Yard",
      "• Cement × 40 bags (out of stock)",
    ].join("\n")
  );

  // Out of stock with no order-up-to quantity: no number is invented.
  const noTarget = buildOrderList({
    items,
    locations,
    levels: [
      ...levels,
      { id: "l6", itemId: "gravel", locationId: "yard", reorderLevel: 5, targetQty: 0, supplier: "", active: true, updatedAt: 1 },
      { id: "l7", itemId: "sand", locationId: "yard", reorderLevel: 15, targetQty: 0, supplier: "", active: true, updatedAt: 1 },
    ],
    balances: [
      ...balances,
      { itemId: "gravel", locationId: "yard", onHand: 0, movementSeq: 0, lastMovementAt: 0 },
      { itemId: "sand", locationId: "yard", onHand: 4, movementSeq: 1, lastMovementAt: 0 },
    ],
    today: TODAY,
  });
  const yard = noTarget.groups.find((g) => g.locationName === "Yard")!;
  assert.deepEqual(
    yard.lines.map((l) => l.text),
    [
      "• Cement × 40 bags (out of stock)",
      "• Gravel (out of stock — set an order-up-to quantity)",
      "• Sand (4 on hand, reorder at 15 — set an order-up-to quantity)",
    ]
  );
  assert.equal(
    yard.lines.find((l) => l.itemName === "Gravel")!.orderQty,
    null
  );
  assert.equal(yard.lines.find((l) => l.itemName === "Sand")!.orderQty, null);

  // Nothing low: an explicit empty sentence, no header.
  const empty = buildOrderList({
    items: [items[2]!],
    locations: [locations[2]!],
    levels: [levels[3]!],
    balances: [balances[3]!],
    today: TODAY,
  });
  assert.equal(empty.count, 0);
  assert.equal(empty.groups.length, 0);
  assert.equal(
    empty.text,
    "Nothing to order — all items are above their reorder level."
  );

  // Only sample stock is low: the list stays empty and says why.
  const sampleOnly = buildOrderList({
    items: [items[3]!],
    locations: [locations[3]!],
    levels: [levels[4]!],
    balances: [balances[4]!],
    today: TODAY,
  });
  assert.equal(sampleOnly.count, 0);
  assert.equal(sampleOnly.sampleExcluded, 1);
  assert.equal(
    sampleOnly.text,
    "Nothing to order — sample stock is left out of the order list."
  );
});

test("G21 variance window — 14 days by postedAt, sentence prints the physical date", () => {
  const okSentence =
    "Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags.";

  // Posted an hour ago with an old physical date: surfaces immediately and
  // the sentence prints the physical count date.
  const oldPhysical = postedCount("c-old", "sitex", "2026-11-20", NOW - 60 * 60 * 1000, [
    { itemId: "cement", expected: 12, counted: 10, variance: -2, reason: "wastage" },
  ]);
  const fresh = describeStock({
    itemName: "Cement",
    locationName: "Site X",
    unit: "bags",
    onHand: 20,
    reorderLevel: 15,
    targetQty: 40,
    variance: { countId: "c-old", date: "2026-11-20", postedAt: NOW - 60 * 60 * 1000, variance: -2, reason: "wastage" },
  });
  assert.equal(fresh.tone, "variance");
  assert.equal(
    fresh.sentence,
    "Cement · Site X — count on 20 Nov found 2 bags short (wastage)."
  );

  // A posted count 15 days ago is outside the 14-day window.
  const expired = postedCount("c-exp", "sitex", "2026-12-08", NOW - 15 * DAY, [
    { itemId: "cement", expected: 12, counted: 10, variance: -2, reason: "wastage" },
  ]);
  const snapExpired = snapshot({ counts: [expired] });
  const cardExpired = snapExpired.cards.find(
    (c) => c.itemId === "cement" && c.locationId === "sitex"
  )!;
  assert.equal(cardExpired.tone, "low");
  assert.equal(cardExpired.variance, null);
  assert.equal(cardExpired.sentence, okSentence);
  // 15 days is outside the 14-day card window but still inside the 30-day KPI.
  assert.equal(snapExpired.variance30.rows, 1);
  assert.equal(snapExpired.variance30.total, -2);

  // 13 days ago is still inside the window, and an over-count reads "over".
  const inside = postedCount("c-in", "sitex", "2026-12-10", NOW - 13 * DAY, [
    { itemId: "cement", expected: 12, counted: 15, variance: 3, reason: "counting_error" },
  ]);
  const snapInside = snapshot({ counts: [inside] });
  const cardInside = snapInside.cards.find(
    (c) => c.itemId === "cement" && c.locationId === "sitex"
  )!;
  assert.equal(cardInside.tone, "low");
  assert.equal(cardInside.variance?.variance, 3);
  assert.equal(cardInside.meta, "Last movement: issued 10 bags · 20 Dec");
  assert.equal(snapInside.variance30.total, 3);
  assert.deepEqual(snapInside.variance30.reasons, ["Counting error"]);

  // A stocked item (above reorder) with a fresh variance becomes a Variance card.
  const snapStocked = snapshot({
    counts: [oldPhysical],
    balances: balances.map((b) =>
      b.itemId === "cement" && b.locationId === "sitex" ? { ...b, onHand: 50 } : b
    ),
  });
  const card = snapStocked.cards.find(
    (c) => c.itemId === "cement" && c.locationId === "sitex"
  )!;
  assert.equal(card.tone, "variance");
  assert.equal(
    card.sentence,
    "Cement · Site X — count on 20 Nov found 2 bags short (wastage)."
  );
  assert.equal(
    snapStocked.okLocations.some((o) => o.locationId === "sitex"),
    false
  );
});

test("G21 empty states and diary summary", () => {
  const empty = snapshot({
    items: [],
    locations: [],
    levels: [],
    balances: [],
    movements: [],
    counts: [],
    reports: [],
  });
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.okLocations.length, 0);
  assert.equal(empty.orderList.count, 0);
  assert.equal(empty.briefing, "No stock tracked yet — add cement at Site X.");
  assert.equal(empty.diaries.sentence, "No diaries today");
  assert.equal(empty.diaries.count, 0);

  assert.equal(summarizeDiaries([], TODAY).sentence, "No diaries today");
  assert.equal(
    summarizeDiaries(
      [{ id: "a", date: TODAY, site: "Site X", shift: "day", syncState: "draft" }],
      TODAY
    ).sentence,
    "1 diary today · 1 draft still on this phone"
  );
  assert.equal(
    summarizeDiaries(
      [{ id: "a", date: TODAY, site: "Site X", shift: "day", syncState: "saved" }],
      TODAY
    ).sentence,
    "1 diary today · saved on this phone"
  );
  assert.equal(
    summarizeDiaries(
      [
        { id: "a", date: TODAY, site: "Site X", shift: "day", syncState: "uploaded" },
        { id: "b", date: TODAY, site: "Site Y", shift: "night", syncState: "uploaded" },
      ],
      TODAY
    ).sentence,
    "2 diaries today · saved on this phone"
  );
  // Yesterday's reports are not today's.
  assert.equal(
    summarizeDiaries(
      [{ id: "a", date: "2026-12-22", site: "Site X", shift: "day", syncState: "draft" }],
      TODAY
    ).count,
    0
  );

  // describeStock with no target quantity never invents a number.
  assert.deepEqual(
    describeStock({
      itemName: "Lime",
      locationName: "Yard",
      unit: "bags",
      onHand: 4,
      reorderLevel: 5,
      targetQty: 0,
    }),
    {
      tone: "low",
      status: "low",
      orderQty: null,
      sentence:
        "Lime · Yard — 4 bags left, below reorder level 5. Set an order-up-to quantity.",
    }
  );
  assert.deepEqual(
    describeStock({
      itemName: "Lime",
      locationName: "Yard",
      unit: "bags",
      onHand: 0,
      reorderLevel: 5,
      targetQty: 0,
    }),
    {
      tone: "out",
      status: "out",
      orderQty: null,
      sentence: "Lime · Yard — out of stock. Set an order-up-to quantity.",
    }
  );
});
