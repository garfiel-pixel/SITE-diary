/* Rules assistant tests (gate G23).
   Pure functions: fixed data, fixed `now`, exact strings from the selectors. */
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG, assistantEnabled } from "../src/config.ts";
import { buildDashboard, describeVariance } from "../src/register/selectors.ts";
import {
  ASSISTANT_NOTE,
  L0_ACTIONS,
  runAssistantAction,
  type AssistantActionId,
} from "../src/assistant/router.ts";
import type {
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "../src/register/types.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0); // 23 Dec 2026, 12:00 UTC
const TODAY = "2026-12-23";

const items: StockItem[] = [
  { id: "cement", name: "Cement", unit: "bags", category: "Material", active: true, isSample: false, createdAt: 1 },
  { id: "gravel", name: "Gravel", unit: "tonnes", category: "Material", active: true, isSample: false, createdAt: 1 },
  { id: "sample", name: "Sample cement", unit: "bags", category: "Material", active: true, isSample: true, createdAt: 1 },
];

const locations: StockLocation[] = [
  { id: "sitex", name: "Site X", kind: "site", active: true, isSample: false, createdAt: 1 },
  { id: "store", name: "Store", kind: "store", active: true, isSample: false, createdAt: 1 },
  { id: "sampleloc", name: "Sample Site", kind: "site", active: true, isSample: true, createdAt: 1 },
];

const levels: StockLevel[] = [
  { id: "l1", itemId: "cement", locationId: "sitex", reorderLevel: 15, targetQty: 40, supplier: "", active: true, updatedAt: 1 },
  { id: "l2", itemId: "gravel", locationId: "sitex", reorderLevel: 10, targetQty: 20, supplier: "", active: true, updatedAt: 1 },
  { id: "l3", itemId: "cement", locationId: "store", reorderLevel: 10, targetQty: 40, supplier: "", active: true, updatedAt: 1 },
  { id: "l4", itemId: "sample", locationId: "sampleloc", reorderLevel: 20, targetQty: 50, supplier: "", active: true, updatedAt: 1 },
];

const balances: StockBalance[] = [
  { itemId: "cement", locationId: "sitex", onHand: 10, movementSeq: 3, lastMovementAt: NOW - 3 * DAY },
  { itemId: "gravel", locationId: "sitex", onHand: 30, movementSeq: 1, lastMovementAt: NOW - 20 * DAY },
  { itemId: "cement", locationId: "store", onHand: 0, movementSeq: 0, lastMovementAt: 0 },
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
  date: string,
  postedAt: number,
  itemId: string,
  expected: number,
  counted: number
): StockCount {
  return {
    id,
    clientId: `cc-${id}`,
    locationId: "sitex",
    date,
    countedBy: "",
    baseMovementSeq: 0,
    lines: [
      { itemId, expected, counted, variance: counted - expected, reason: "wastage" },
    ],
    status: "posted",
    postedAt,
    createdAt: postedAt,
    syncState: "uploaded",
  };
}

const counts: StockCount[] = [
  postedCount("c-cement", "2026-12-21", NOW - 1 * DAY, "cement", 12, 10),
  postedCount("c-gravel", "2026-12-21", NOW - 2 * DAY, "gravel", 32, 30),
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

test("G23 rules assistant — each action returns the exact selector snapshot", () => {
  const snap = snapshot();

  // The sheet offers exactly the three L0 actions, in order.
  assert.deepEqual(
    L0_ACTIONS.map((a) => [a.id, a.label]),
    [
      ["briefing", "Today’s briefing"],
      ["order", "What to order?"],
      ["variance", "Explain variance"],
    ]
  );
  assert.equal(ASSISTANT_NOTE, "Built from live numbers, not generated guesses.");

  // Briefing is the dashboard briefing, character for character.
  const briefing = runAssistantAction("briefing", snap);
  assert.equal(briefing.text, snap.briefing);
  assert.equal(
    briefing.text,
    [
      "Cement · Store — out of stock. Order about 40 bags now.",
      "Sample cement · Sample Site — out of stock. Order about 50 bags now.",
      "Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags.",
      "Gravel · Site X — count on 21 Dec found 2 tonnes short (wastage).",
      "1 diary is still a draft on this phone.",
    ].join(" ")
  );

  // What to order is the order list text, sample excluded.
  const order = runAssistantAction("order", snap);
  assert.equal(order.text, snap.orderList.text);
  assert.equal(
    order.text,
    [
      "ORDER LIST — 23 Dec",
      "Site X",
      "• Cement × 30 bags (10 on hand, reorder at 15)",
      "",
      "Store",
      "• Cement × 40 bags (out of stock)",
    ].join("\n")
  );

  // Explain variance is the shared describeVariance sentence.
  const variance = runAssistantAction("variance", snap);
  assert.equal(variance.text, describeVariance(snap.variance30, snap.lastCount).sentence);
  assert.equal(
    variance.text,
    "Count variance over the last 30 days: −4 bags — 2 posted counts · wastage. Last count: Site X · 21 Dec · 1 variance."
  );

  // Every answer carries the same snapshot object it was read from.
  for (const id of ["briefing", "order", "variance"] as AssistantActionId[]) {
    const answer = runAssistantAction(id, snap);
    assert.equal(answer.snapshot, snap);
    assert.equal(answer.id, id);
    assert.equal(answer.title, L0_ACTIONS.find((a) => a.id === id)!.label);
  }

  // The answer follows the live snapshot: nothing is cached or rewritten.
  const quiet = snapshot({ counts: [], reports: [] });
  assert.equal(runAssistantAction("variance", quiet).text, "No count variance posted in the last 30 days.");
  assert.equal(
    runAssistantAction("briefing", quiet).text,
    "Cement · Store — out of stock. Order about 40 bags now. Sample cement · Sample Site — out of stock. Order about 50 bags now. Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags."
  );
  assert.equal(
    runAssistantAction("order", quiet).text,
    [
      "ORDER LIST — 23 Dec",
      "Site X",
      "• Cement × 30 bags (10 on hand, reorder at 15)",
      "",
      "Store",
      "• Cement × 40 bags (out of stock)",
    ].join("\n")
  );
});

test("G23 variance explanation — exact wording with and without posted counts", () => {
  const snap = snapshot();
  assert.deepEqual(describeVariance(snap.variance30, snap.lastCount), {
    headline: "−4 bags",
    detail: "2 posted counts · wastage",
    lastCountLine: "Last count: Site X · 21 Dec · 1 variance",
    sentence:
      "Count variance over the last 30 days: −4 bags — 2 posted counts · wastage. Last count: Site X · 21 Dec · 1 variance.",
  });

  const empty = describeVariance(
    { total: 0, rows: 0, counts: 0, unit: null, reasons: [] },
    null
  );
  assert.deepEqual(empty, {
    headline: "No count variance posted.",
    detail: "Posted counts from the last 30 days.",
    lastCountLine: null,
    sentence: "No count variance posted in the last 30 days.",
  });

  const oldCount = describeVariance(
    { total: 0, rows: 0, counts: 0, unit: null, reasons: [] },
    { locationName: "Yard", date: "2026-12-23", varianceLines: 0 }
  );
  assert.equal(
    oldCount.sentence,
    "No count variance posted in the last 30 days. Last count: Yard · 23 Dec · 0 variances."
  );
  assert.equal(oldCount.lastCountLine, "Last count: Yard · 23 Dec · 0 variances");
});

test("G23 flag — assistant is on as rules and off hides the entry points", () => {
  assert.equal(CONFIG.features.assistant, "rules");
  assert.equal(assistantEnabled("off"), false);
  assert.equal(assistantEnabled("rules"), true);
  assert.equal(assistantEnabled("on-device"), true);
  assert.equal(assistantEnabled(), true);

  // Every entry point is gated by assistantEnabled() (runtime flag, default
  // "rules" from CONFIG).
  const srcDir = path.resolve(process.cwd(), "src");
  for (const rel of [
    "register/RegisterHome.tsx",
    "dashboard/Overview.tsx",
    "diary/DiaryScreen.tsx",
  ]) {
    const src = fs.readFileSync(path.join(srcDir, rel), "utf8");
    assert.match(src, /assistantEnabled\(\)/, rel);
    assert.doesNotMatch(src, /assistantEnabled\(CONFIG\.features\.assistant\)/, rel);
    assert.match(src, /<AssistantSheet\b/, rel);
  }
  const cfg = fs.readFileSync(path.join(srcDir, "config.ts"), "utf8");
  assert.match(cfg, /export function assistantMode\(\): AssistantMode/);
  assert.match(cfg, /assistantEnabled\(mode: AssistantMode = assistantMode\(\)\)/);
});

test("G23 rules build — the model API lives only in the lazy adapter (A2)", () => {
  const srcDir = path.resolve(process.cwd(), "src");
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : [full];
    });
  const modelApi = /LanguageModel|languageModel|ai\.languageModel|responseConstraint/;
  const offenders = walk(srcDir)
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .filter((f) => modelApi.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(srcDir, f).replace(/\\/g, "/"));
  // A2: the adapter is the single, lazily imported owner of the Prompt API.
  assert.deepEqual(offenders, ["assistant/model.ts"]);

  // No file statically imports the adapter; the sheet loads it with import().
  const staticImporters = walk(srcDir)
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .filter((f) =>
      /from\s+["'][^"']*\/model(?:\.ts)?["']/.test(fs.readFileSync(f, "utf8"))
    )
    .map((f) => path.relative(srcDir, f));
  assert.deepEqual(staticImporters, []);
  const sheet = fs.readFileSync(path.join(srcDir, "assistant", "AssistantSheet.tsx"), "utf8");
  assert.equal((sheet.match(/void import\("\.\/model"\)/g) ?? []).length, 1);

  // The sheet and router never touch the network; the sheet writes only
  // through recordMovement on Confirm (see scripts/assistant-model.test.ts).
  const router = fs.readFileSync(path.join(srcDir, "assistant", "router.ts"), "utf8");
  assert.doesNotMatch(sheet, /fetch\(|XMLHttpRequest|WebSocket|\.put\(|\.add\(|\.delete\(|\.update\(/);
  assert.doesNotMatch(router, /fetch\(|XMLHttpRequest|WebSocket|Date\.now|Math\.random/);
});
