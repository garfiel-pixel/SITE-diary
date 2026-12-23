/* Diary ↔ register link tests (gate G22). Pure functions, no browser. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  matchStockItem,
  pickLocation,
  issueStatusText,
  type LinkItem,
  type LinkLocation,
  type LinkMovement,
} from "../src/diary/stockLink.ts";

const items: LinkItem[] = [
  { id: "i-cement", name: "Cement", unit: "bags", active: true },
  { id: "i-sand", name: "Sand", unit: "loads", active: true },
  { id: "i-old", name: "Blocks", unit: "pcs", active: false },
];

const locations: LinkLocation[] = [
  { id: "l-site-sample", name: "Site X", active: true, isSample: true, siteKey: "site-x" },
  { id: "l-site-real", name: "Site X real", active: true, isSample: false, siteKey: "site-x" },
  { id: "l-yard", name: "Yard", active: true, isSample: false },
  { id: "l-off", name: "Closed", active: false, isSample: false },
];

test("G22 matching — stockItemId first, name + unit fallback, unmatched rows stay notes", () => {
  // Linked row matches by id, even when the name was edited afterwards.
  assert.equal(
    matchStockItem({ name: "Portland cement", unit: "bags", stockItemId: "i-cement" }, items)?.id,
    "i-cement"
  );
  // A row written before the link existed matches by name + unit (case/space-insensitive).
  assert.equal(matchStockItem({ name: "  cement ", unit: "bags" }, items)?.id, "i-cement");
  // Different unit, unknown name, or deactivated item: plain diary note, no chip.
  assert.equal(matchStockItem({ name: "Cement", unit: "tonnes" }, items), undefined);
  assert.equal(matchStockItem({ name: "Tack coat", unit: "gal" }, items), undefined);
  assert.equal(matchStockItem({ name: "Blocks", unit: "pcs" }, items), undefined);
  assert.equal(
    matchStockItem({ name: "Blocks", unit: "pcs", stockItemId: "i-old" }, items),
    undefined
  );
  // A linked row whose unit no longer matches the stock item is not offered.
  assert.equal(
    matchStockItem({ name: "Cement", unit: "tonnes", stockItemId: "i-cement" }, items),
    undefined
  );
});

test("G22 location — same-site real location first, then sample, then first real", () => {
  assert.equal(pickLocation(locations, "site-x")?.id, "l-site-real");
  assert.equal(pickLocation([locations[0]!], "site-x")?.id, "l-site-sample");
  assert.equal(pickLocation(locations, "other-site")?.id, "l-site-real");
  assert.equal(
    pickLocation([locations[0]!, locations[2]!, locations[3]!], "other-site")?.id,
    "l-yard"
  );
  assert.equal(pickLocation([locations[0]!, locations[3]!], "other-site")?.id, "l-site-sample");
  assert.equal(pickLocation([locations[3]!], "site-x"), undefined);
});

test("G22 status — issued line, reversed line, unrelated movements ignored", () => {
  const base: LinkMovement = {
    id: "m1",
    type: "issue",
    itemId: "i-cement",
    reportId: "r1",
    qty: 10,
    unit: "bags",
    createdAt: 100,
  };
  assert.equal(issueStatusText([], "i-cement", "r1"), null);
  // An issue with no reportId (not linked from the diary) is not shown on the row.
  assert.equal(
    issueStatusText([{ ...base, reportId: undefined }], "i-cement", "r1"),
    null
  );
  assert.equal(issueStatusText([base], "i-cement", "r1"), "Issued 10 bags from stock");
  assert.equal(issueStatusText([base], "i-sand", "r1"), null);
  assert.equal(issueStatusText([base], "i-cement", "r2"), null);

  const reversal: LinkMovement = {
    id: "m2",
    type: "reversal",
    itemId: "i-cement",
    qty: 10,
    unit: "bags",
    createdAt: 200,
    reversesId: "m1",
  };
  assert.equal(
    issueStatusText([base, reversal], "i-cement", "r1"),
    "Issue reversed — stock restored"
  );

  // A newer issue after a reversal is shown as issued again.
  const again: LinkMovement = { ...base, id: "m3", qty: 5, createdAt: 300 };
  assert.equal(
    issueStatusText([base, reversal, again], "i-cement", "r1"),
    "Issued 5 bags from stock"
  );
});
