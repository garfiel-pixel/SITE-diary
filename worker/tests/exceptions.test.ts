import test from "node:test";
import assert from "node:assert/strict";
import { buildExceptions, type ExceptionInput } from "../src/exceptions.ts";

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function base(overrides: Partial<ExceptionInput> = {}): ExceptionInput {
  return {
    items: [
      { id: "cement", name: "Cement", unit: "bags", active: true },
      { id: "blocks", name: "Blocks", unit: "pcs", active: true },
      { id: "old", name: "Old item", unit: "pcs", active: false },
    ],
    locations: [
      { id: "sitex", name: "Site X", active: true },
      { id: "sitey", name: "Site Y", active: true },
      { id: "closed", name: "Closed", active: false },
    ],
    levels: [
      { id: "l1", itemId: "cement", locationId: "sitex", reorderLevel: 20, targetQty: 100, active: true },
      { id: "l2", itemId: "blocks", locationId: "sitex", reorderLevel: 10, targetQty: 60, active: true },
    ],
    balances: [
      { itemId: "cement", locationId: "sitex", onHand: 0, movementSeq: 3, lastMovementAt: NOW - DAY },
      { itemId: "blocks", locationId: "sitex", onHand: 10, movementSeq: 1, lastMovementAt: NOW - DAY },
    ],
    counts: [],
    movements: [],
    // Both sites filed a diary today, so the diary rules stay quiet unless a
    // test overrides `reports`.
    reports: [
      { id: "rep-x", siteId: "sitex", date: "2026-12-23", status: "submitted", updatedAt: NOW - HOUR },
      { id: "rep-y", siteId: "sitey", date: "2026-12-23", status: "submitted", updatedAt: NOW - HOUR },
    ],
    now: NOW,
    ...overrides,
  };
}

test("GR4 exceptions — out and low come only from active levels", () => {
  const rows = buildExceptions(base());
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: "out:cement:sitex",
    rule: "out",
    siteId: "sitex",
    entityType: "balance",
    entityId: "cement:sitex",
    message: "Cement · Site X — out of stock. Order about 100 bags.",
    href: "#/register/item/cement/sitex",
  });
  assert.equal(rows[1]!.rule, "low");
  assert.equal(rows[1]!.id, "low:blocks:sitex");
  assert.match(rows[1]!.message, /Blocks · Site X — 10 pcs left, below reorder level 10\./);
  // Rules are ordered out → low.
  assert.deepEqual(rows.map((r) => r.rule), ["out", "low"]);
});

test("GR4 exceptions — no level, no exception; zero reorder level never flags low", () => {
  // No levels at all.
  assert.deepEqual(buildExceptions(base({ levels: [] })), []);
  // Reorder level 0 and stock left → not low, not out.
  assert.deepEqual(
    buildExceptions(base({ levels: [{ id: "l1", itemId: "cement", locationId: "sitex", reorderLevel: 0, targetQty: 50, active: true }], balances: [{ itemId: "cement", locationId: "sitex", onHand: 5, movementSeq: 1, lastMovementAt: NOW }] })),
    []
  );
  // Above reorder level → healthy.
  assert.deepEqual(
    buildExceptions(base({ balances: [{ itemId: "cement", locationId: "sitex", onHand: 500, movementSeq: 1, lastMovementAt: NOW }, { itemId: "blocks", locationId: "sitex", onHand: 500, movementSeq: 1, lastMovementAt: NOW }] })),
    []
  );
  // Inactive level is ignored.
  assert.deepEqual(
    buildExceptions(base({ levels: [{ id: "l1", itemId: "cement", locationId: "sitex", reorderLevel: 20, targetQty: 100, active: false }] })),
    []
  );
  // Inactive item or inactive location is ignored.
  assert.deepEqual(
    buildExceptions(base({ levels: [{ id: "l9", itemId: "old", locationId: "sitex", reorderLevel: 20, targetQty: 100, active: true }, { id: "l8", itemId: "cement", locationId: "closed", reorderLevel: 20, targetQty: 100, active: true }] })),
    []
  );
  // Missing balance row counts as zero on hand → out, order full target.
  const missing = buildExceptions(base({ levels: [{ id: "l1", itemId: "cement", locationId: "sitey", reorderLevel: 5, targetQty: 40, active: true }], balances: [] }));
  assert.equal(missing.length, 1);
  assert.equal(missing[0]!.rule, "out");
  assert.match(missing[0]!.message, /Order about 40 bags\./);
  // Out with negative on hand orders the target plus the deficit.
  const negative = buildExceptions(
    base({
      balances: [
        { itemId: "cement", locationId: "sitex", onHand: -3, movementSeq: 1, lastMovementAt: NOW },
        { itemId: "blocks", locationId: "sitex", onHand: 500, movementSeq: 1, lastMovementAt: NOW },
      ],
    })
  );
  assert.equal(negative.length, 1);
  assert.equal(negative[0]!.rule, "out");
  assert.equal(negative[0]!.message, "Cement · Site X — out of stock. Order about 103 bags.");
});

test("GR4 exceptions — variance over threshold on posted counts only", () => {
  const counts = [
    {
      id: "c1",
      locationId: "sitex",
      date: "2026-12-22",
      postedAt: NOW - HOUR,
      lines: [
        { itemId: "cement", expected: 20, counted: 14, variance: -6, reason: "wastage" },
        { itemId: "blocks", expected: 50, counted: 52, variance: 2, reason: "counting_error" },
        { itemId: "old", expected: 1, counted: 5, variance: 4, reason: "other" },
      ],
    },
    {
      id: "c2",
      locationId: "sitex",
      date: "2026-12-22",
      postedAt: null,
      lines: [{ itemId: "cement", expected: 20, counted: 0, variance: -20, reason: "other" }],
    },
  ];
  const all = buildExceptions(base({ counts, varianceThreshold: 0, levels: [] }));
  // Same rule, same count: ordered by id (blocks before cement).
  assert.deepEqual(all.map((r) => r.id), ["variance:c1:blocks", "variance:c1:cement"]);
  assert.equal(all[0]!.message, "Count on 2026-12-22 at Site X: Blocks found 2 pcs over (counting error).");
  assert.equal(all[1]!.message, "Count on 2026-12-22 at Site X: Cement found 6 bags short (wastage).");
  assert.equal(all[1]!.entityType, "count");
  assert.equal(all[1]!.entityId, "c1");
  assert.equal(all[1]!.href, "#/register/variance");

  // Threshold is strict: |variance| > threshold.
  const t5 = buildExceptions(base({ counts, varianceThreshold: 5, levels: [] }));
  assert.deepEqual(t5.map((r) => r.id), ["variance:c1:cement"]);
  const t6 = buildExceptions(base({ counts, varianceThreshold: 6, levels: [] }));
  assert.deepEqual(t6, []);
});

test("GR4 exceptions — backdated counts beyond the allowed days", () => {
  const count = (id: string, date: string, postedAt: number) => ({
    id,
    locationId: "sitex",
    date,
    postedAt,
    lines: [{ itemId: "cement", expected: 10, counted: 10, variance: 0, reason: null }],
  });
  const rows = buildExceptions(
    base({
      levels: [],
      counts: [
        count("ok", "2026-12-16", Date.UTC(2026, 11, 23, 1, 0, 0)), // 7 days → allowed (default 7)
        count("late", "2026-12-15", Date.UTC(2026, 11, 23, 1, 0, 0)), // 8 days → flagged
        { ...count("draft", "2026-12-01", Date.UTC(2026, 11, 23, 1, 0, 0)), postedAt: null }, // draft never flagged
        count("same", "2026-12-23", Date.UTC(2026, 11, 23, 1, 0, 0)),
      ],
    })
  );
  assert.deepEqual(rows.map((r) => r.id), ["backdated_count:late"]);
  assert.equal(rows[0]!.rule, "backdated_count");
  assert.equal(rows[0]!.entityId, "late");
  assert.equal(rows[0]!.message, "Count for 2026-12-15 at Site X was posted on 2026-12-23 — backdated by 8 days.");
  // Custom threshold.
  const strict = buildExceptions(
    base({ levels: [], backdateDays: 0, counts: [count("yday", "2026-12-22", Date.UTC(2026, 11, 23, 1, 0, 0))] })
  );
  assert.deepEqual(strict.map((r) => r.rule), ["backdated_count"]);
});

test("GR4 exceptions — unreceived transfers after the grace window", () => {
  const out = (id: string, transferId: string, createdAt: number, locationId = "sitex") => ({
    id,
    itemId: "cement",
    locationId,
    date: "2026-12-21",
    type: "transfer_out",
    qty: 12,
    createdAt,
    transferId,
  });
  const inn = (id: string, transferId: string, createdAt: number) => ({
    id,
    itemId: "cement",
    locationId: "sitey",
    date: "2026-12-21",
    type: "transfer_in",
    qty: 12,
    createdAt,
    transferId,
  });
  const rows = buildExceptions(
    base({
      levels: [],
      movements: [
        out("m-lost", "t1", NOW - 30 * HOUR), // no transfer_in → flagged
        out("m-recent", "t2", NOW - 2 * HOUR), // inside 24 h grace → not yet
        out("m-ok", "t3", NOW - 30 * HOUR), // paired
        inn("m-ok-in", "t3", NOW - 29 * HOUR),
        out("m-other", "t4", NOW - 30 * HOUR), // only an unrelated transfer_in exists
        inn("m-other-in", "t5", NOW - 29 * HOUR),
        out("m-noid", "", NOW - 30 * HOUR), // no transferId → not a transfer pair
        { ...out("m-in", "t6", NOW - 30 * HOUR), type: "transfer_in" },
      ],
    })
  );
  assert.deepEqual(rows.map((r) => r.id), ["unreceived_transfer:m-lost", "unreceived_transfer:m-other"]);
  assert.equal(rows[0]!.message, "Transfer of 12 bags Cement from Site X on 2026-12-21 has not been received.");
  assert.equal(rows[0]!.entityType, "movement");
  assert.equal(rows[0]!.entityId, "m-lost");
  assert.equal(rows[0]!.href, "#/register/item/cement/sitex");
  // Custom grace window.
  const quick = buildExceptions(base({ levels: [], unreceivedHours: 1, movements: [out("m-recent", "t2", NOW - 2 * HOUR)] }));
  assert.deepEqual(quick.map((r) => r.rule), ["unreceived_transfer"]);
});

test("GR4 exceptions — one scope filter applies to every rule, and order is fixed", () => {
  const input = base({
    counts: [
      {
        id: "c1",
        locationId: "sitex",
        date: "2026-12-23",
        postedAt: NOW - HOUR,
        lines: [{ itemId: "cement", expected: 10, counted: 5, variance: -5, reason: "wastage" }],
      },
      {
        id: "c2",
        locationId: "sitey",
        date: "2026-12-23",
        postedAt: NOW - HOUR,
        lines: [{ itemId: "cement", expected: 10, counted: 5, variance: -5, reason: "wastage" }],
      },
    ],
    levels: [
      { id: "l1", itemId: "cement", locationId: "sitex", reorderLevel: 20, targetQty: 100, active: true },
      { id: "l2", itemId: "blocks", locationId: "sitey", reorderLevel: 10, targetQty: 60, active: true },
    ],
    balances: [
      { itemId: "cement", locationId: "sitex", onHand: 0, movementSeq: 3, lastMovementAt: NOW - DAY },
      { itemId: "blocks", locationId: "sitey", onHand: 5, movementSeq: 1, lastMovementAt: NOW - DAY },
    ],
    movements: [
      { id: "m1", itemId: "cement", locationId: "sitex", date: "2026-12-20", type: "transfer_out", qty: 1, createdAt: NOW - 40 * HOUR, transferId: "t1" },
      { id: "m2", itemId: "cement", locationId: "sitey", date: "2026-12-20", type: "transfer_out", qty: 1, createdAt: NOW - 40 * HOUR, transferId: "t2" },
    ],
  });
  // Owner view (all sites): out + low + variance x2 + unreceived x2, in rule order.
  const all = buildExceptions(input);
  assert.deepEqual(all.map((r) => r.rule), ["out", "low", "variance", "variance", "unreceived_transfer", "unreceived_transfer"]);
  assert.deepEqual(all.map((r) => r.siteId), ["sitex", "sitey", "sitex", "sitey", "sitex", "sitey"]);

  // Scoped to sitex only.
  const onlyX = buildExceptions({ ...input, allowedSites: ["sitex"] });
  assert.deepEqual(onlyX.map((r) => r.id), ["out:cement:sitex", "variance:c1:cement", "unreceived_transfer:m1"]);
  // Empty scope → nothing.
  assert.deepEqual(buildExceptions({ ...input, allowedSites: [] }), []);
  // null scope = all sites (same as owner).
  assert.equal(buildExceptions({ ...input, allowedSites: null }).length, 6);
});

test("G29 exceptions — missing diary only for active sites without a recent submitted diary", () => {
  const reports = [
    { id: "r-old", siteId: "sitex", date: "2026-12-15", status: "submitted" as const, updatedAt: NOW - 8 * DAY },
    // A draft never counts as a submitted diary.
    { id: "r-draft", siteId: "sitey", date: "2026-12-22", status: "draft" as const, updatedAt: NOW - 2 * HOUR },
  ];
  // Default window 7 days: 2026-12-15 is 8 days ago → sitex flagged; sitey never submitted → flagged.
  const rows = buildExceptions(base({ levels: [], reports }));
  assert.deepEqual(rows.map((r) => r.id), ["missing_diary:sitex", "missing_diary:sitey"]);
  assert.equal(rows[0]!.entityType, "site");
  assert.equal(rows[0]!.entityId, "sitex");
  assert.equal(rows[0]!.href, "#/report");
  assert.equal(rows[0]!.message, "Site X — no diary submitted in the last 7 days (last: 2026-12-15).");
  assert.equal(rows[1]!.message, "Site Y — no diary submitted in the last 7 days.");

  // Exactly 7 days ago is already outside the window; 6 days ago is inside.
  const edge = buildExceptions(
    base({
      levels: [],
      reports: [
        { id: "a", siteId: "sitex", date: "2026-12-17", status: "submitted", updatedAt: NOW - 6 * DAY },
        { id: "b", siteId: "sitey", date: "2026-12-16", status: "submitted", updatedAt: NOW - 7 * DAY },
      ],
    })
  );
  assert.deepEqual(edge.map((r) => r.id), ["missing_diary:sitey"]);

  // Non-site locations (store, yard) never need a diary; inactive sites are ignored.
  const kinds = buildExceptions(
    base({
      levels: [],
      reports: [],
      locations: [
        { id: "sitex", name: "Site X", active: true, kind: "site" },
        { id: "depot", name: "Depot", active: true, kind: "store" },
        { id: "closed", name: "Closed", active: false, kind: "site" },
      ],
    })
  );
  assert.deepEqual(kinds.map((r) => r.id), ["missing_diary:sitex"]);

  // Custom window: 1 day flags a site whose last diary was yesterday.
  const strict = buildExceptions(
    base({
      levels: [],
      reports: [{ id: "y", siteId: "sitex", date: "2026-12-22", status: "submitted", updatedAt: NOW - DAY }],
      missingDiaryDays: 1,
    })
  );
  assert.deepEqual(strict.map((r) => r.id), ["missing_diary:sitex", "missing_diary:sitey"]);

  // Scope filter applies: only sitex in scope.
  const scoped = buildExceptions(base({ levels: [], reports: [], allowedSites: ["sitex"] }));
  assert.deepEqual(scoped.map((r) => r.id), ["missing_diary:sitex"]);
});

test("G29 exceptions — stuck draft after the draft window, in fixed rule order", () => {
  const reports = [
    { id: "d-old", siteId: "sitex", date: "2026-12-20", status: "draft" as const, updatedAt: NOW - 50 * HOUR },
    { id: "d-fresh", siteId: "sitex", date: "2026-12-23", status: "draft" as const, updatedAt: NOW - 2 * HOUR },
    { id: "d-other", siteId: "sitey", date: "2026-12-21", status: "draft" as const, updatedAt: NOW - 72 * HOUR },
    { id: "s-old", siteId: "sitex", date: "2026-12-01", status: "submitted" as const, updatedAt: NOW - 100 * HOUR },
  ];
  const rows = buildExceptions(base({ levels: [], reports }));
  assert.deepEqual(rows.map((r) => r.id), ["missing_diary:sitex", "missing_diary:sitey", "stuck_draft:d-old", "stuck_draft:d-other"]);
  const stuck = rows[2]!;
  assert.equal(stuck.rule, "stuck_draft");
  assert.equal(stuck.entityType, "report");
  assert.equal(stuck.entityId, "d-old");
  assert.equal(stuck.siteId, "sitex");
  assert.equal(stuck.href, "#/date/2026-12-20");
  assert.equal(stuck.message, "Draft diary for Site X on 2026-12-20 has not been submitted for 50 h.");

  // Custom window: 1 hour flags the fresh draft too.
  const quick = buildExceptions(base({ levels: [], reports, draftHours: 1 }));
  assert.deepEqual(quick.map((r) => r.rule), ["missing_diary", "missing_diary", "stuck_draft", "stuck_draft", "stuck_draft"]);

  // A draft for a site outside scope is never shown.
  const scoped = buildExceptions(base({ levels: [], reports, allowedSites: ["sitey"] }));
  assert.deepEqual(scoped.map((r) => r.id), ["missing_diary:sitey", "stuck_draft:d-other"]);
});
