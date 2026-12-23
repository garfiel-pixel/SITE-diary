/* Cloud register ledger tests (C1, gates GR1–GR3).
   Pure rules + projection; no D1, no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCount,
  applyMovement,
  applyTransferPair,
  baseEffect,
  cloneLedger,
  emptyLedger,
  pairKey,
  projectBalances,
  type MovementInput,
  type MovementRow,
} from "../src/ledger.ts";

const UNITS: Record<string, string> = { cement: "bags", blocks: "pcs", gravel: "tonnes" };
const unitOf = (id: string) => UNITS[id];
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);

function mv(partial: Partial<MovementInput> & Pick<MovementInput, "clientId" | "type" | "qty">): MovementInput {
  return {
    itemId: "cement",
    locationId: "sitex",
    date: "2026-12-23",
    unit: UNITS[partial.itemId ?? "cement"]!,
    ...partial,
  } as MovementInput;
}

test("GR1 ledger — incremental balances equal an independent projection after every step", () => {
  let state = emptyLedger();
  const inputs: MovementInput[] = [
    mv({ clientId: "c1", type: "opening", qty: 100, createdAt: NOW }),
    mv({ clientId: "c2", type: "receipt", qty: 40, createdAt: NOW + 1 }),
    mv({ clientId: "c3", type: "issue", qty: 35, createdAt: NOW + 2 }),
    mv({ clientId: "c4", type: "return", qty: 5, note: "wrong bags", createdAt: NOW + 3 }),
    mv({ clientId: "c5", type: "adjustment", qty: 2, direction: "out", reason: "damaged", createdAt: NOW + 4 }),
    mv({ clientId: "c6", type: "adjustment", qty: 3, direction: "in", reason: "found", createdAt: NOW + 5 }),
    mv({ clientId: "b1", itemId: "blocks", locationId: "yard", type: "opening", qty: 50, createdAt: NOW + 6 }),
    mv({ clientId: "b2", itemId: "blocks", locationId: "yard", type: "issue", qty: 20, createdAt: NOW + 7 }),
    mv({ clientId: "g1", itemId: "gravel", locationId: "yard", type: "opening", qty: 10, createdAt: NOW + 8 }),
  ];
  let reversalTarget: string | undefined;
  for (const input of inputs) {
    const res = applyMovement(state, input, unitOf(input.itemId), NOW + 100);
    assert.equal(res.ok, true, `${input.clientId}: ${res.ok ? "" : res.reason}`);
    if (!res.ok) return;
    assert.equal(res.duplicate, false);
    state = res.state;
    if (input.clientId === "c3") reversalTarget = res.row.id;
    // Projection of every stored row must match the incremental balances.
    const projected = projectBalances(Array.from(state.movements.values()));
    for (const [key, bal] of state.balances) {
      const p = projected.get(key)!;
      assert.equal(p.onHand, bal.onHand, `onHand ${key} after ${input.clientId}`);
      assert.equal(p.movementSeq, bal.movementSeq, `seq ${key} after ${input.clientId}`);
      assert.equal(p.lastMovementAt, bal.lastMovementAt, `lastAt ${key} after ${input.clientId}`);
    }
    assert.equal(projected.size, state.balances.size);
  }

  // Independent formula for the cement/sitex pair.
  const expected = 100 + 40 - 35 + 5 - 2 + 3;
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.onHand, expected);
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.movementSeq, 6);
  assert.equal(state.balances.get(pairKey("blocks", "yard"))!.onHand, 30);
  assert.equal(state.balances.get(pairKey("gravel", "yard"))!.onHand, 10);

  // Reversal of the issue restores stock and is itself part of the projection.
  const rev = applyMovement(
    state,
    mv({ clientId: "c7", type: "reversal", qty: 35, reversesId: reversalTarget, reason: "posted twice", createdAt: NOW + 20 }),
    unitOf("cement"),
    NOW + 100
  );
  assert.equal(rev.ok, true);
  if (rev.ok) {
    state = rev.state;
    assert.equal(state.balances.get(pairKey("cement", "sitex"))!.onHand, expected + 35);
    assert.equal(state.balances.get(pairKey("cement", "sitex"))!.movementSeq, 7);
    const projected = projectBalances(Array.from(state.movements.values()));
    assert.equal(projected.get(pairKey("cement", "sitex"))!.onHand, expected + 35);
    assert.equal(projected.get(pairKey("cement", "sitex"))!.movementSeq, 7);
  }
});

test("GR1 ledger — rules: negative stock, unit lock, opening, reasons, reversal limits", () => {
  let state = emptyLedger();
  const apply = (input: MovementInput, st = state) => applyMovement(st, input, unitOf(input.itemId), NOW);

  // Opening first, then opening again is refused.
  const o = apply(mv({ clientId: "o1", type: "opening", qty: 20 }));
  assert.equal(o.ok, true);
  if (!o.ok) return;
  state = o.state;
  assert.deepEqual(apply(mv({ clientId: "o2", type: "opening", qty: 5 })), { ok: false, reason: "opening_exists" });

  // Negative issue blocked; over-issue on another pair is blocked too.
  assert.deepEqual(apply(mv({ clientId: "i1", type: "issue", qty: 21 })), { ok: false, reason: "negative_stock" });
  assert.deepEqual(apply(mv({ clientId: "i2", itemId: "blocks", locationId: "yard", type: "issue", qty: 1 })), {
    ok: false,
    reason: "negative_stock",
  });

  // Unit lock and quantity checks.
  assert.deepEqual(apply(mv({ clientId: "u1", type: "receipt", qty: 1, unit: "tonnes" })), {
    ok: false,
    reason: "unit_mismatch",
  });
  assert.deepEqual(apply(mv({ clientId: "u2", type: "receipt", qty: 0 })), { ok: false, reason: "invalid_qty" });
  assert.deepEqual(apply(mv({ clientId: "u3", type: "receipt", qty: -5 })), { ok: false, reason: "invalid_qty" });
  assert.deepEqual(apply(mv({ clientId: "u4", type: "receipt", qty: 1, date: "23-12-2026" })), {
    ok: false,
    reason: "invalid_shape",
  });
  assert.deepEqual(apply(mv({ clientId: "u5", type: "receipt", qty: 1, itemId: "unknown" })), {
    ok: false,
    reason: "unknown_item",
  });
  assert.deepEqual(apply(mv({ clientId: "", type: "receipt", qty: 1 })), { ok: false, reason: "missing_client_id" });
  assert.deepEqual(apply(mv({ clientId: "t1", type: "transfer_out", qty: 1 })), {
    ok: false,
    reason: "transfer_pair_required",
  });

  // Reasons and notes.
  assert.deepEqual(apply(mv({ clientId: "a1", type: "adjustment", qty: 1 })), { ok: false, reason: "reason_required" });
  assert.deepEqual(apply(mv({ clientId: "r1", type: "return", qty: 1 })), { ok: false, reason: "note_required" });

  // A real issue, then reversal rules.
  const issue = apply(mv({ clientId: "i3", type: "issue", qty: 8 }));
  assert.equal(issue.ok, true);
  if (!issue.ok) return;
  state = issue.state;
  const issueId = issue.row.id;
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.onHand, 12);

  // A reversal without a reason is refused before anything else is checked.
  assert.deepEqual(apply(mv({ clientId: "rv-nr", type: "reversal", qty: 8, reversesId: issueId })), {
    ok: false,
    reason: "reason_required",
  });
  assert.deepEqual(apply(mv({ clientId: "rv0", type: "reversal", qty: 8, reason: "wrong entry" })), {
    ok: false,
    reason: "reversal_target_required",
  });
  assert.deepEqual(apply(mv({ clientId: "rv1", type: "reversal", qty: 8, reversesId: "nope", reason: "wrong entry" })), {
    ok: false,
    reason: "reversal_target_missing",
  });
  assert.deepEqual(apply(mv({ clientId: "rv2", type: "reversal", qty: 9, reversesId: issueId, reason: "wrong entry" })), {
    ok: false,
    reason: "reversal_qty_mismatch",
  });
  assert.deepEqual(apply(mv({ clientId: "rv3", type: "reversal", qty: 8, reversesId: issueId, locationId: "store", reason: "wrong entry" })), {
    ok: false,
    reason: "reversal_pair_mismatch",
  });
  const rev = apply(mv({ clientId: "rv4", type: "reversal", qty: 8, reversesId: issueId, reason: "posted twice" }));
  assert.equal(rev.ok, true);
  if (!rev.ok) return;
  state = rev.state;
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.onHand, 20);
  const revId = rev.row.id;
  assert.deepEqual(apply(mv({ clientId: "rv5", type: "reversal", qty: 8, reversesId: issueId, reason: "again" }), state), {
    ok: false,
    reason: "already_reversed",
  });
  assert.deepEqual(apply(mv({ clientId: "rv6", type: "reversal", qty: 8, reversesId: revId, reason: "undo the undo" }), state), {
    ok: false,
    reason: "reversal_of_reversal",
  });

  // Replay by clientId: duplicate, no second row, no second balance move.
  const before = cloneLedger(state);
  const dup = apply(mv({ clientId: "i3", type: "issue", qty: 8 }), state);
  assert.equal(dup.ok, true);
  if (dup.ok) {
    assert.equal(dup.duplicate, true);
    assert.equal(dup.row.id, issueId);
    assert.equal(dup.state, state);
    assert.equal(dup.state.movements.size, before.movements.size);
    assert.equal(dup.state.balances.get(pairKey("cement", "sitex"))!.onHand, 20);
  }
});

test("GR1 ledger — transfer pairs are atomic (both legs or neither)", () => {
  let state = emptyLedger();
  const o = applyMovement(state, mv({ clientId: "o", type: "opening", qty: 30 }), unitOf("cement"), NOW);
  assert.equal(o.ok, true);
  if (!o.ok) return;
  state = o.state;

  const out = mv({ clientId: "t-out", type: "transfer_out", qty: 10, locationId: "sitex", transferId: "tr-1" });
  const inn = mv({ clientId: "t-in", type: "transfer_in", qty: 10, locationId: "store", transferId: "tr-1" });
  const res = applyTransferPair(state, out, inn, unitOf, NOW);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  state = res.state;
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.onHand, 20);
  assert.equal(state.balances.get(pairKey("cement", "store"))!.onHand, 10);
  assert.equal(state.movements.size, 3);

  // Replaying the pair is a duplicate, not a second transfer.
  const dup = applyTransferPair(state, out, inn, unitOf, NOW);
  assert.equal(dup.ok, true);
  if (dup.ok) {
    assert.equal(dup.duplicate, true);
    assert.equal(dup.state.movements.size, 3);
    assert.equal(dup.state.balances.get(pairKey("cement", "sitex"))!.onHand, 20);
  }

  // Insufficient stock: the out leg fails, the in leg is never applied.
  const badOut = mv({ clientId: "t2-out", type: "transfer_out", qty: 999, locationId: "sitex", transferId: "tr-2" });
  const badIn = mv({ clientId: "t2-in", type: "transfer_in", qty: 999, locationId: "store", transferId: "tr-2" });
  const failed = applyTransferPair(state, badOut, badIn, unitOf, NOW);
  assert.deepEqual(failed, { ok: false, reason: "negative_stock" });

  // Mismatched legs are refused as a pair.
  const mismatched = applyTransferPair(
    state,
    out,
    mv({ clientId: "x-in", type: "transfer_in", qty: 11, locationId: "store", transferId: "tr-1" }),
    unitOf,
    NOW
  );
  assert.deepEqual(mismatched, { ok: false, reason: "transfer_pair_invalid" });
  const samePlace = applyTransferPair(
    state,
    mv({ clientId: "y-out", type: "transfer_out", qty: 5, locationId: "sitex", transferId: "tr-3" }),
    mv({ clientId: "y-in", type: "transfer_in", qty: 5, locationId: "sitex", transferId: "tr-3" }),
    unitOf,
    NOW
  );
  assert.deepEqual(samePlace, { ok: false, reason: "transfer_pair_invalid" });
});

test("GR1 ledger — counts: stale cursor returns count_stale; posting writes one adjustment per variance line", () => {
  let state = emptyLedger();
  for (const input of [
    mv({ clientId: "o1", type: "opening", qty: 20, createdAt: NOW }),
    mv({ clientId: "o2", itemId: "blocks", locationId: "sitex", type: "opening", qty: 50, createdAt: NOW }),
  ]) {
    const res = applyMovement(state, input, unitOf(input.itemId), NOW);
    assert.equal(res.ok, true);
    if (res.ok) state = res.state;
  }
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.movementSeq, 1);

  // Location cursor is the sum of the location's balance row sequences (1 + 1).
  // Stale base sequence (the client saw seq 0): refused with the current cursor.
  const stale = applyCount(
    state,
    {
      clientId: "count-1",
      locationId: "sitex",
      date: "2026-12-23",
      baseMovementSeq: 0,
      status: "posted",
      postedAt: NOW,
      lines: [
        { itemId: "cement", expected: 20, counted: 18, reason: "wastage" },
        { itemId: "blocks", expected: 50, counted: 50, reason: null },
      ],
    },
    unitOf,
    NOW
  );
  assert.deepEqual(stale, { ok: false, reason: "count_stale", currentSeq: 2 });

  // A draft count is not posted.
  const draft = applyCount(
    state,
    { clientId: "count-d", locationId: "sitex", date: "2026-12-23", baseMovementSeq: 2, status: "draft", lines: [{ itemId: "cement", expected: 20, counted: 18 }] },
    unitOf,
    NOW
  );
  assert.deepEqual(draft, { ok: false, reason: "count_not_posted" });

  // Variance without a reason is refused; a bad line refuses the whole count.
  const noReason = applyCount(
    state,
    {
      clientId: "count-n",
      locationId: "sitex",
      date: "2026-12-23",
      baseMovementSeq: 2,
      status: "posted",
      lines: [{ itemId: "cement", expected: 20, counted: 18 }],
    },
    unitOf,
    NOW
  );
  assert.deepEqual(noReason, { ok: false, reason: "reason_required" });

  const posted = applyCount(
    state,
    {
      clientId: "count-1",
      locationId: "sitex",
      date: "2026-12-23",
      baseMovementSeq: 2,
      status: "posted",
      postedAt: NOW + 10,
      lines: [
        { itemId: "cement", expected: 20, counted: 18, reason: "wastage" },
        { itemId: "blocks", expected: 50, counted: 50, reason: null },
      ],
    },
    unitOf,
    NOW + 10
  );
  assert.equal(posted.ok, true);
  if (!posted.ok) return;
  state = posted.state;
  assert.equal(posted.adjustments.length, 1);
  assert.equal(posted.adjustments[0]!.type, "adjustment");
  assert.equal(posted.adjustments[0]!.direction, "out");
  assert.equal(posted.adjustments[0]!.qty, 2);
  assert.equal(posted.adjustments[0]!.countId, posted.count.id);
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.onHand, 18);
  assert.equal(state.balances.get(pairKey("cement", "sitex"))!.movementSeq, 2);
  // The zero-variance line did not move its balance.
  assert.equal(state.balances.get(pairKey("blocks", "sitex"))!.movementSeq, 1);
  // Projection of the stored rows equals the incremental state.
  const projected = projectBalances(Array.from(state.movements.values()));
  assert.equal(projected.get(pairKey("cement", "sitex"))!.onHand, 18);

  // Replaying the same count by clientId is a duplicate with no new adjustment.
  const again = applyCount(
    state,
    {
      clientId: "count-1",
      locationId: "sitex",
      date: "2026-12-23",
      baseMovementSeq: 1,
      status: "posted",
      lines: [{ itemId: "cement", expected: 20, counted: 18, reason: "wastage" }],
    },
    unitOf,
    NOW + 20
  );
  assert.equal(again.ok, true);
  if (again.ok) {
    assert.equal(again.duplicate, true);
    assert.equal(again.adjustments.length, 0);
    assert.equal(again.state.balances.get(pairKey("cement", "sitex"))!.onHand, 18);
  }

  // Posting the cement adjustment moved the location cursor to 3 (2 + 1);
  // a second count still using the old cursor is stale now.
  const staleAgain = applyCount(
    state,
    {
      clientId: "count-2",
      locationId: "sitex",
      date: "2026-12-24",
      baseMovementSeq: 2,
      status: "posted",
      lines: [{ itemId: "cement", expected: 20, counted: 18, reason: "wastage" }],
    },
    unitOf,
    NOW + 30
  );
  assert.deepEqual(staleAgain, { ok: false, reason: "count_stale", currentSeq: 3 });

  // A positive variance posts an "in" adjustment.
  const over = applyCount(
    state,
    {
      clientId: "count-3",
      locationId: "sitex",
      date: "2026-12-24",
      // Current location cursor is 3 (cement 2 + blocks 1).
      baseMovementSeq: 3,
      status: "posted",
      lines: [{ itemId: "blocks", expected: 50, counted: 55, reason: "counting_error" }],
    },
    unitOf,
    NOW + 40
  );
  assert.equal(over.ok, true);
  if (over.ok) {
    assert.equal(over.adjustments[0]!.direction, "in");
    assert.equal(over.state.balances.get(pairKey("blocks", "sitex"))!.onHand, 55);
  }
});

test("GR1 ledger — baseEffect covers every movement type", () => {
  assert.equal(baseEffect("opening", 5), 5);
  assert.equal(baseEffect("receipt", 5), 5);
  assert.equal(baseEffect("transfer_in", 5), 5);
  assert.equal(baseEffect("return", 5), 5);
  assert.equal(baseEffect("issue", 5), -5);
  assert.equal(baseEffect("transfer_out", 5), -5);
  assert.equal(baseEffect("adjustment", 5, "in"), 5);
  assert.equal(baseEffect("adjustment", 5, "out"), -5);
  assert.equal(baseEffect("adjustment", 5), 5);
  // projectBalances tolerates a reversal whose target is missing (effect 0).
  const rows: MovementRow[] = [
    {
      id: "r1",
      clientId: "c1",
      itemId: "cement",
      locationId: "sitex",
      date: "2026-12-23",
      type: "reversal",
      qty: 1,
      unit: "bags",
      reference: "",
      party: "",
      note: "",
      createdAt: NOW,
      recordedBy: "",
      reversesId: "missing",
    },
  ];
  assert.equal(projectBalances(rows).get(pairKey("cement", "sitex"))!.onHand, 0);
});
