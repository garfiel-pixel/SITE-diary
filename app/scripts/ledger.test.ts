/* Register ledger tests (gate G19).
   Runs in Node against fake-indexeddb so the real Dexie transactions,
   indexes and the &clientId unique index are exercised. */
import "fake-indexeddb/auto";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.ts";
import * as L from "../src/register/ledger.ts";
import { seedRegisterIfNeeded, SAMPLE_IDS } from "../src/register/seed.ts";
import type { StockMovement } from "../src/register/types.ts";

async function resetRegister() {
  await db.transaction(
    "rw",
    [
      db.stockItems,
      db.stockLocations,
      db.stockLevels,
      db.stockMovements,
      db.stockCounts,
      db.stockBalances,
      db.settings,
    ],
    async () => {
      await db.stockItems.clear();
      await db.stockLocations.clear();
      await db.stockLevels.clear();
      await db.stockMovements.clear();
      await db.stockCounts.clear();
      await db.stockBalances.clear();
      await db.settings.clear();
    }
  );
}

beforeEach(resetRegister);
after(() => {
  db.close();
});

/* ---- independent formula used by the property test ------------------- */
const TYPE_SIGN: Record<string, number> = {
  opening: 1,
  receipt: 1,
  return: 1,
  transfer_in: 1,
  issue: -1,
  transfer_out: -1,
};

function effectOf(
  m: StockMovement,
  byId: Map<string, StockMovement>
): { cat: string; delta: number } {
  if (m.type === "reversal") {
    const original = byId.get(m.reversesId ?? "");
    if (!original) throw new Error(`missing original for reversal ${m.id}`);
    const e = effectOf(original, byId);
    return { cat: e.cat, delta: -e.delta };
  }
  if (m.type === "adjustment") {
    return {
      cat: "adjustment",
      delta: (m.direction === "out" ? -1 : 1) * m.qty,
    };
  }
  return { cat: m.type, delta: TYPE_SIGN[m.type]! * m.qty };
}

/** On hand = Opening + Deliveries + Returns + Transfers in
 *             − Issues − Transfers out + Adjustments */
function independentBalance(movements: StockMovement[]): number {
  const byId = new Map(movements.map((m) => [m.id, m]));
  const totals: Record<string, number> = {
    opening: 0,
    receipt: 0,
    return: 0,
    transfer_in: 0,
    issue: 0,
    transfer_out: 0,
    adjustment: 0,
  };
  for (const m of movements) {
    const e = effectOf(m, byId);
    totals[e.cat] = (totals[e.cat] ?? 0) + e.delta;
  }
  const issues = -totals.issue!;
  const transfersOut = -totals.transfer_out!;
  const sum =
    totals.opening! +
    totals.receipt! +
    totals.return! +
    totals.transfer_in! -
    issues -
    transfersOut +
    totals.adjustment!;
  return Math.round((sum + Number.EPSILON) * 1000) / 1000;
}

function mulberry32(seed: number) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("G19 property — random ledger equals independent sum; rebuild equals incremental", async () => {
  const rng = mulberry32(20261223);
  const site = await L.createLocation({ name: "Site X", kind: "site" });
  const yard = await L.createLocation({ name: "Yard", kind: "yard" });
  assert.ok(site.ok && yard.ok);
  const locIds = [site.location.id, yard.location.id];
  const cement = await L.createItem({ name: "Cement", unit: "bags", locationId: locIds[0]! });
  const sand = await L.createItem({ name: "Sand", unit: "loads", locationId: locIds[1]! });
  assert.ok(cement.ok && sand.ok);
  const itemIds = [cement.item.id, sand.item.id];

  const usedClientIds: string[] = [];
  const reversedIds = new Set<string>();
  const counts = {
    receipt: 0,
    issue: 0,
    return: 0,
    adjustment: 0,
    transfer: 0,
    reversal: 0,
    blockedIssue: 0,
    blockedTransfer: 0,
    duplicate: 0,
  };
  let now = 1_700_000_000_000;

  for (let step = 0; step < 140; step++) {
    now += 60_000;
    const itemId = itemIds[Math.floor(rng() * itemIds.length)]!;
    const locId = locIds[Math.floor(rng() * locIds.length)]!;
    const otherLoc = locIds.find((l) => l !== locId)!;
    const qty = Math.max(1, Math.round(rng() * 25));
    const roll = rng();

    if (roll < 0.2) {
      const res = await L.recordMovement({
        itemId,
        locationId: locId,
        type: "receipt",
        qty,
        createdAt: now,
        clientId: `c-${step}`,
        reference: `D${step}`,
      });
      assert.equal(res.ok, true);
      usedClientIds.push(`c-${step}`);
      counts.receipt++;
    } else if (roll < 0.36) {
      const onHand = (await db.stockBalances.get([itemId, locId]))?.onHand ?? 0;
      const over = rng() < 0.3;
      const q = over ? onHand + qty + 1 : Math.min(qty, Math.max(0, onHand));
      if (q <= 0) {
        const res = await L.recordMovement({
          itemId,
          locationId: locId,
          type: "issue",
          qty: 1,
          createdAt: now,
          clientId: `c-${step}`,
        });
        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.reason, "negative_stock");
        counts.blockedIssue++;
      } else {
        const res = await L.recordMovement({
          itemId,
          locationId: locId,
          type: "issue",
          qty: q,
          createdAt: now,
          clientId: `c-${step}`,
        });
        if (over) {
          assert.equal(res.ok, false);
          if (!res.ok) assert.equal(res.reason, "negative_stock");
          counts.blockedIssue++;
        } else {
          assert.equal(res.ok, true);
          usedClientIds.push(`c-${step}`);
          counts.issue++;
        }
      }
    } else if (roll < 0.47) {
      const res = await L.recordMovement({
        itemId,
        locationId: locId,
        type: "return",
        qty,
        note: "unused bags returned",
        createdAt: now,
        clientId: `c-${step}`,
      });
      assert.equal(res.ok, true);
      usedClientIds.push(`c-${step}`);
      counts.return++;
    } else if (roll < 0.62) {
      const direction = rng() < 0.5 ? "in" : "out";
      const onHand = (await db.stockBalances.get([itemId, locId]))?.onHand ?? 0;
      const q = direction === "out" ? Math.min(qty, Math.max(0, onHand)) : qty;
      if (q > 0) {
        const res = await L.recordMovement({
          itemId,
          locationId: locId,
          type: "adjustment",
          direction,
          qty: q,
          reason: "stock check",
          createdAt: now,
          clientId: `c-${step}`,
        });
        assert.equal(res.ok, true);
        usedClientIds.push(`c-${step}`);
        counts.adjustment++;
      }
    } else if (roll < 0.8) {
      const onHand = (await db.stockBalances.get([itemId, locId]))?.onHand ?? 0;
      const over = rng() < 0.3;
      const q = over ? onHand + qty + 1 : Math.min(qty, Math.max(0, onHand));
      if (q > 0) {
        const res = await L.recordTransfer({
          itemId,
          fromLocationId: locId,
          toLocationId: otherLoc,
          qty: q,
          createdAt: now,
          clientId: `c-${step}-out`,
          clientIdIn: `c-${step}-in`,
        });
        if (over) {
          assert.equal(res.ok, false);
          if (!res.ok) assert.equal(res.reason, "negative_stock");
          counts.blockedTransfer++;
        } else {
          assert.equal(res.ok, true);
          usedClientIds.push(`c-${step}-out`, `c-${step}-in`);
          counts.transfer++;
        }
      }
    } else {
      const all = await db.stockMovements.toArray();
      const candidates = all.filter(
        (m) => m.type !== "reversal" && !reversedIds.has(m.id)
      );
      if (candidates.length > 0) {
        const target = candidates[Math.floor(rng() * candidates.length)]!;
        const res = await L.reverseMovement({
          movementId: target.id,
          reason: "test reversal",
          createdAt: now,
          clientId: `c-${step}`,
        });
        if (res.ok) {
          reversedIds.add(target.id);
          usedClientIds.push(`c-${step}`);
          counts.reversal++;
        } else {
          assert.ok(
            res.reason === "negative_stock" || res.reason === "already_reversed",
            `unexpected reversal failure: ${res.reason}`
          );
        }
      }
    }

    // After every step: cache, ledger rows and independent formula agree.
    for (const it of itemIds) {
      for (const lc of locIds) {
        const pair = await db.stockMovements
          .where("[itemId+locationId]")
          .equals([it, lc])
          .toArray();
        const expected = independentBalance(pair);
        const cached = await db.stockBalances.get([it, lc]);
        assert.equal(
          cached?.onHand ?? 0,
          expected,
          `step ${step} cached balance ${it}@${lc}`
        );
        if (pair.length > 0) {
          assert.equal(cached?.movementSeq, pair.length, `step ${step} seq`);
          assert.equal(
            L.computeOnHand(pair),
            expected,
            `step ${step} computeOnHand`
          );
        } else {
          assert.equal(cached, undefined);
        }
      }
    }

    if (step % 15 === 0) {
      const before = (await db.stockBalances.toArray())
        .map(
          (b) =>
            `${b.itemId}|${b.locationId}|${b.onHand}|${b.movementSeq}|${b.lastMovementAt}`
        )
        .sort();
      await L.rebuildBalances();
      const afterRows = (await db.stockBalances.toArray())
        .map(
          (b) =>
            `${b.itemId}|${b.locationId}|${b.onHand}|${b.movementSeq}|${b.lastMovementAt}`
        )
        .sort();
      assert.deepEqual(afterRows, before, `step ${step} rebuild equals incremental`);
    }

    if (step % 20 === 10 && usedClientIds.length > 0) {
      const cid = usedClientIds[Math.floor(rng() * usedClientIds.length)]!;
      const beforeCount = await db.stockMovements.count();
      const beforeBal = (await db.stockBalances.toArray())
        .map((b) => `${b.itemId}|${b.locationId}|${b.onHand}|${b.movementSeq}`)
        .sort();
      const dup = await L.recordMovement({
        itemId,
        locationId: locId,
        type: "receipt",
        qty: 3,
        createdAt: now,
        clientId: cid,
      });
      assert.equal(dup.ok, false);
      if (!dup.ok) assert.equal(dup.reason, "duplicate_client_id");
      assert.equal(await db.stockMovements.count(), beforeCount);
      const afterBal = (await db.stockBalances.toArray())
        .map((b) => `${b.itemId}|${b.locationId}|${b.onHand}|${b.movementSeq}`)
        .sort();
      assert.deepEqual(afterBal, beforeBal);
      counts.duplicate++;
    }
  }

  assert.ok(
    counts.receipt > 5 &&
      counts.issue > 3 &&
      counts.return > 3 &&
      counts.adjustment > 3 &&
      counts.transfer > 3 &&
      counts.reversal > 3 &&
      counts.blockedIssue > 0 &&
      counts.blockedTransfer > 0 &&
      counts.duplicate > 0,
    `ledger coverage too thin: ${JSON.stringify(counts)}`
  );
});

test("G19 guards — negative issue, unit lock, opening once, transfer atomic, reversal rules", async () => {
  const site = await L.createLocation({ name: "Site X", kind: "site" });
  const yard = await L.createLocation({ name: "Yard", kind: "yard" });
  assert.ok(site.ok && yard.ok);
  const locId = site.location.id;
  const yardId = yard.location.id;
  const created = await L.createItem({ name: "Cement", unit: "bags", locationId: locId });
  assert.ok(created.ok);
  const itemId = created.item.id;

  // No negative stock: over-issue is blocked and writes nothing.
  const over = await L.recordMovement({ itemId, locationId: locId, type: "issue", qty: 5 });
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.reason, "negative_stock");
    assert.equal(over.onHand, 0);
  }
  assert.equal(await db.stockMovements.count(), 0);
  assert.equal(await db.stockBalances.count(), 0);

  // Opening once per item + location.
  const open = await L.recordMovement({ itemId, locationId: locId, type: "opening", qty: 40 });
  assert.ok(open.ok);
  const open2 = await L.recordMovement({ itemId, locationId: locId, type: "opening", qty: 10 });
  assert.equal(open2.ok, false);
  if (!open2.ok) assert.equal(open2.reason, "opening_exists");

  const rec = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "receipt",
    qty: 100,
    reference: "D1",
  });
  assert.ok(rec.ok);

  // Unit locks after any movement for the item.
  const locked = await L.updateItemAndLevel({
    itemId,
    locationId: locId,
    name: "Cement",
    category: "Material",
    unit: "tonnes",
    reorderLevel: 15,
    targetQty: 40,
    supplier: "",
  });
  assert.equal(locked.ok, false);
  if (!locked.ok) assert.equal(locked.reason, "unit_locked");
  const edited = await L.updateItemAndLevel({
    itemId,
    locationId: locId,
    name: "Cement",
    category: "Material",
    unit: "bags",
    reorderLevel: 15,
    targetQty: 40,
    supplier: "Hardware Co",
  });
  assert.ok(edited.ok);
  assert.equal((await db.stockItems.get(itemId))?.unit, "bags");

  // Unit can still change before any movement exists.
  const fresh = await L.createItem({ name: "Sand", unit: "loads", locationId: yardId });
  assert.ok(fresh.ok);
  const freshEdit = await L.updateItemAndLevel({
    itemId: fresh.item.id,
    locationId: yardId,
    name: "Sand",
    category: "Material",
    unit: "tonnes",
    reorderLevel: 0,
    targetQty: 0,
    supplier: "",
  });
  assert.ok(freshEdit.ok);
  assert.equal((await db.stockItems.get(fresh.item.id))?.unit, "tonnes");

  // Delete only an item with no movements.
  const delUsed = await L.deleteItem(itemId);
  assert.equal(delUsed.ok, false);
  if (!delUsed.ok) assert.equal(delUsed.reason, "has_movements");
  const delFresh = await L.deleteItem(fresh.item.id);
  assert.ok(delFresh.ok);
  assert.equal(await db.stockItems.get(fresh.item.id), undefined);

  // Duplicate clientId rejected in the same transaction as the balance update.
  const cid = "fixed-client-1";
  const m1 = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "receipt",
    qty: 4,
    clientId: cid,
  });
  assert.ok(m1.ok);
  const balBefore = (await db.stockBalances.get([itemId, locId]))?.onHand;
  const m2 = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "receipt",
    qty: 4,
    clientId: cid,
  });
  assert.equal(m2.ok, false);
  if (!m2.ok) {
    assert.equal(m2.reason, "duplicate_client_id");
    assert.equal(m2.existingId, m1.movement.id);
  }
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, balBefore);

  // Transfer: two linked rows, both or neither, no in-transit balance.
  const t1 = await L.recordTransfer({
    itemId,
    fromLocationId: locId,
    toLocationId: yardId,
    qty: 50,
  });
  assert.ok(t1.ok);
  assert.equal(t1.out.transferId, t1.into.transferId);
  assert.equal(t1.out.type, "transfer_out");
  assert.equal(t1.into.type, "transfer_in");
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 94);
  assert.equal((await db.stockBalances.get([itemId, yardId]))?.onHand, 50);
  const beforeCount = await db.stockMovements.count();
  const tOver = await L.recordTransfer({
    itemId,
    fromLocationId: locId,
    toLocationId: yardId,
    qty: 1000,
  });
  assert.equal(tOver.ok, false);
  if (!tOver.ok) {
    assert.equal(tOver.reason, "negative_stock");
    assert.equal(tOver.onHand, 94);
  }
  assert.equal(await db.stockMovements.count(), beforeCount);
  const tDup = await L.recordTransfer({
    itemId,
    fromLocationId: locId,
    toLocationId: yardId,
    qty: 10,
    clientIdIn: t1.out.clientId,
  });
  assert.equal(tDup.ok, false);
  if (!tDup.ok) assert.equal(tDup.reason, "duplicate_client_id");
  assert.equal(await db.stockMovements.count(), beforeCount);
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 94);
  assert.equal((await db.stockBalances.get([itemId, yardId]))?.onHand, 50);
  const tSame = await L.recordTransfer({
    itemId,
    fromLocationId: locId,
    toLocationId: locId,
    qty: 10,
  });
  assert.equal(tSame.ok, false);
  if (!tSame.ok) assert.equal(tSame.reason, "same_location");

  // A movement and its balance row commit together or not at all.
  await assert.rejects(
    db.transaction(
      "rw",
      [
        db.stockItems,
        db.stockLocations,
        db.stockLevels,
        db.stockMovements,
        db.stockBalances,
        db.stockCounts,
      ],
      async () => {
        const res = await L.recordMovement({
          itemId,
          locationId: locId,
          type: "receipt",
          qty: 7,
          reference: "rollback",
        });
        assert.ok(res.ok);
        throw new Error("boom");
      }
    ),
    /boom/
  );
  assert.equal(await db.stockMovements.count(), beforeCount);
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 94);

  // Manual adjustment reversal nets to zero and is allowed once.
  const adj = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "adjustment",
    direction: "in",
    qty: 5,
    reason: "found on pallet",
  });
  assert.ok(adj.ok);
  const noReason = await L.reverseMovement({
    movementId: adj.movement.id,
    reason: "   ",
  });
  assert.equal(noReason.ok, false);
  if (!noReason.ok) assert.equal(noReason.reason, "reason_required");
  const rev = await L.reverseMovement({
    movementId: adj.movement.id,
    reason: "entry mistake",
  });
  assert.ok(rev.ok);
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 94);
  const revAgain = await L.reverseMovement({
    movementId: adj.movement.id,
    reason: "again",
  });
  assert.equal(revAgain.ok, false);
  if (!revAgain.ok) assert.equal(revAgain.reason, "already_reversed");
  const revRev = await L.reverseMovement({
    movementId: rev.reversal.id,
    reason: "no",
  });
  assert.equal(revRev.ok, false);
  if (!revRev.ok) assert.equal(revRev.reason, "cannot_reverse_reversal");
  const adjPair = (
    await db.stockMovements.where("[itemId+locationId]").equals([itemId, locId]).toArray()
  ).filter((m) => m.id === adj.movement.id || m.reversesId === adj.movement.id);
  assert.equal(L.computeOnHand(adjPair), 0);

  // Count-generated adjustments are never reversed.
  const now = Date.now();
  const countAdj: StockMovement = {
    id: "count-adj-1",
    clientId: "count-adj-client",
    itemId,
    locationId: locId,
    date: "2026-01-01",
    type: "adjustment",
    direction: "out",
    qty: 1,
    unit: "bags",
    reason: "wastage",
    countId: "count-1",
    reference: "",
    party: "",
    note: "",
    createdAt: now,
    recordedBy: "",
    syncState: "pending",
  };
  await db.transaction("rw", db.stockMovements, db.stockBalances, async () => {
    await db.stockMovements.put(countAdj);
    const b = await db.stockBalances.get([itemId, locId]);
    await db.stockBalances.put({
      ...b!,
      onHand: (b?.onHand ?? 0) - 1,
      movementSeq: (b?.movementSeq ?? 0) + 1,
      lastMovementAt: Math.max(b?.lastMovementAt ?? 0, now),
    });
  });
  const revCount = await L.reverseMovement({
    movementId: countAdj.id,
    reason: "cannot",
  });
  assert.equal(revCount.ok, false);
  if (!revCount.ok) assert.equal(revCount.reason, "cannot_reverse_count_adjustment");

  // Opening is reversible only while it is the only movement.
  const blocks = await L.createItem({
    name: "Blocks",
    unit: "pcs",
    locationId: yardId,
    openingQty: 30,
  });
  assert.ok(blocks.ok && blocks.movement);
  const revOpen = await L.reverseMovement({
    movementId: blocks.movement.id,
    reason: "wrong opening",
  });
  assert.ok(revOpen.ok);
  assert.equal((await db.stockBalances.get([blocks.item.id, yardId]))?.onHand, 0);
  const rebar = await L.createItem({
    name: "Rebar",
    unit: "lengths",
    locationId: yardId,
    openingQty: 10,
  });
  assert.ok(rebar.ok && rebar.movement);
  await L.recordMovement({
    itemId: rebar.item.id,
    locationId: yardId,
    type: "receipt",
    qty: 5,
  });
  const revOpen2 = await L.reverseMovement({
    movementId: rebar.movement.id,
    reason: "too late",
  });
  assert.equal(revOpen2.ok, false);
  if (!revOpen2.ok) assert.equal(revOpen2.reason, "opening_not_only_movement");

  // Rebuild matches the incremental cache after all of that.
  const before = (await db.stockBalances.toArray())
    .map((b) => `${b.itemId}|${b.locationId}|${b.onHand}|${b.movementSeq}|${b.lastMovementAt}`)
    .sort();
  await L.rebuildBalances();
  const afterRows = (await db.stockBalances.toArray())
    .map((b) => `${b.itemId}|${b.locationId}|${b.onHand}|${b.movementSeq}|${b.lastMovementAt}`)
    .sort();
  assert.deepEqual(afterRows, before);
});

test("G19 sample register — badged, excluded from real totals, deletable, never re-seeded", async () => {
  assert.equal(await seedRegisterIfNeeded(), true);
  assert.equal(await seedRegisterIfNeeded(), false);
  assert.equal(await db.stockMovements.count(), 5);
  const bal = await db.stockBalances.get([
    SAMPLE_IDS.itemCement,
    SAMPLE_IDS.locationSiteX,
  ]);
  assert.equal(bal?.onHand, 10);
  const item = await db.stockItems.get(SAMPLE_IDS.itemCement);
  const level = await db.stockLevels.get(SAMPLE_IDS.levelCementSiteX);
  assert.equal(item?.isSample, true);
  assert.equal(level?.reorderLevel, 15);
  assert.equal(L.stockStatus(bal!.onHand, level!.reorderLevel), "low");
  const rows = await db.stockMovements
    .where("[itemId+locationId]")
    .equals([SAMPLE_IDS.itemCement, SAMPLE_IDS.locationSiteX])
    .toArray();
  assert.equal(L.computeOnHand(rows), 10);
  assert.equal(L.locationMovementSeq(await db.stockBalances.toArray(), SAMPLE_IDS.locationSiteX), 5);

  // Sample stock is excluded from real totals.
  assert.deepEqual(
    L.realStockTotals(
      await db.stockItems.toArray(),
      await db.stockLocations.toArray(),
      await db.stockBalances.toArray()
    ),
    { totalOnHand: 0, pairs: 0 }
  );

  // Real stock is counted.
  const yard = await L.createLocation({ name: "Yard", kind: "yard" });
  assert.ok(yard.ok);
  const real = await L.createItem({
    name: "Blocks",
    unit: "pcs",
    locationId: yard.location.id,
    openingQty: 25,
  });
  assert.ok(real.ok);
  assert.deepEqual(
    L.realStockTotals(
      await db.stockItems.toArray(),
      await db.stockLocations.toArray(),
      await db.stockBalances.toArray()
    ),
    { totalOnHand: 25, pairs: 1 }
  );

  // Delete sample only.
  const removed = await L.deleteSampleRegister();
  assert.equal(removed.items, 1);
  assert.equal(removed.locations, 1);
  assert.equal(removed.movements, 5);
  assert.equal(await db.stockItems.get(SAMPLE_IDS.itemCement), undefined);
  assert.equal(
    await db.stockBalances.get([SAMPLE_IDS.itemCement, SAMPLE_IDS.locationSiteX]),
    undefined
  );
  assert.ok(await db.stockItems.get(real.item.id));
  assert.equal(
    (await db.stockBalances.get([real.item.id, yard.location.id]))?.onHand,
    25
  );

  // Deleting sample data is permanent: next boot does not re-create it.
  assert.equal(await seedRegisterIfNeeded(), false);
  assert.equal(await db.stockItems.get(SAMPLE_IDS.itemCement), undefined);
  assert.equal(
    await db.stockMovements
      .where("[itemId+locationId]")
      .equals([SAMPLE_IDS.itemCement, SAMPLE_IDS.locationSiteX])
      .count(),
    0
  );
});

/* ---- G20: counts, undo before sync, variance report -------------------- */

test("G20 counts — snapshot, stale guard, reasons, atomic post, not reversible", async () => {
  const loc = await L.createLocation({ name: "Site Count" });
  assert.ok(loc.ok);
  const created = await L.createItem({
    name: "Sand",
    unit: "tonnes",
    locationId: loc.location.id,
    reorderLevel: 5,
    targetQty: 10,
    openingQty: 20,
    openingDate: "2026-12-01",
  });
  assert.ok(created.ok);
  const itemId = created.item.id;
  const locId = loc.location.id;

  const started = await L.startCount({
    locationId: locId,
    date: "2026-12-11",
    countedBy: "Ann",
  });
  assert.ok(started.ok);
  const count = started.count;
  assert.equal(count.status, "draft");
  assert.equal(count.lines.length, 1);
  assert.equal(count.lines[0]!.expected, 20);
  assert.equal(count.lines[0]!.counted, 20);
  assert.equal(count.lines[0]!.variance, 0);
  assert.equal(count.baseMovementSeq, 1);

  // Starting a second count with the same clientId is rejected.
  const dupStart = await L.startCount({
    locationId: locId,
    clientId: count.clientId,
  });
  assert.ok(!dupStart.ok);
  assert.equal(dupStart.reason, "duplicate_client_id");

  // A non-zero variance without a valid reason writes nothing.
  const noReason = await L.postCount({
    countId: count.id,
    lines: [{ itemId, counted: 17 }],
  });
  assert.ok(!noReason.ok);
  assert.equal(noReason.reason, "reason_required");
  assert.equal((await db.stockCounts.get(count.id))?.status, "draft");
  assert.equal(await db.stockMovements.where("countId").equals(count.id).count(), 0);

  const badCounted = await L.postCount({
    countId: count.id,
    lines: [{ itemId, counted: -1, reason: "wastage" }],
  });
  assert.ok(!badCounted.ok);
  assert.equal(badCounted.reason, "invalid_counted");

  // A movement after the count started moves the location cursor → stale.
  const issue = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "issue",
    qty: 2,
    date: "2026-12-11",
  });
  assert.ok(issue.ok);
  const stale = await L.postCount({
    countId: count.id,
    lines: [{ itemId, counted: 17, reason: "wastage" }],
  });
  assert.ok(!stale.ok);
  assert.equal(stale.reason, "count_stale");
  assert.equal(
    L.COUNT_STALE_MESSAGE,
    "Stock moved since this count started — recount or review."
  );
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 18);
  assert.equal(await db.stockMovements.where("countId").equals(count.id).count(), 0);

  // Drafts can be cancelled; a posted count cannot.
  assert.ok((await L.cancelCount(count.id)).ok);
  assert.equal(await db.stockCounts.get(count.id), undefined);

  // Fresh count: expected is the current balance (18), not the stale draft.
  const fresh = await L.startCount({
    locationId: locId,
    date: "2026-12-11",
    countedBy: "Ann",
  });
  assert.ok(fresh.ok);
  assert.equal(fresh.count.lines[0]!.expected, 18);
  assert.equal(fresh.count.baseMovementSeq, 2);

  // Post with a −3 variance: one transaction writes count + adjustment + balance.
  const posted = await L.postCount({
    countId: fresh.count.id,
    lines: [{ itemId, counted: 15, reason: "wastage" }],
  });
  assert.ok(posted.ok);
  assert.equal(posted.movements.length, 1);
  const adj = posted.movements[0]!;
  assert.equal(adj.type, "adjustment");
  assert.equal(adj.direction, "out");
  assert.equal(adj.qty, 3);
  assert.equal(adj.reason, "wastage");
  assert.equal(adj.countId, fresh.count.id);
  assert.equal(adj.clientId, `${fresh.count.clientId}:${itemId}`);
  assert.equal(adj.recordedBy, "Ann");
  const postedRow = await db.stockCounts.get(fresh.count.id);
  assert.equal(postedRow?.status, "posted");
  assert.ok(postedRow?.postedAt);
  assert.equal(postedRow?.lines[0]!.variance, -3);
  assert.equal(postedRow?.lines[0]!.reason, "wastage");
  const bal = await db.stockBalances.get([itemId, locId]);
  assert.equal(bal?.onHand, 15);
  assert.equal(bal?.movementSeq, 3);

  // Posting the same count again is rejected and adds nothing.
  const again = await L.postCount({
    countId: fresh.count.id,
    lines: [{ itemId, counted: 14, reason: "wastage" }],
  });
  assert.ok(!again.ok);
  assert.equal(again.reason, "already_posted");
  assert.equal(await db.stockMovements.where("countId").equals(fresh.count.id).count(), 1);
  assert.ok(!(await L.cancelCount(fresh.count.id)).ok);

  // Count-generated adjustments are corrected by a new count, not a reversal.
  const pair = await db.stockMovements
    .where("[itemId+locationId]")
    .equals([itemId, locId])
    .toArray();
  const revCheck = L.checkReversible(adj, pair, "mistake");
  assert.ok(!revCheck.ok);
  assert.equal(revCheck.reason, "cannot_reverse_count_adjustment");
  const tryReverse = await L.reverseMovement({
    movementId: adj.id,
    reason: "mistake",
  });
  assert.ok(!tryReverse.ok);
  assert.equal(tryReverse.reason, "cannot_reverse_count_adjustment");

  // A later backdated receipt never rewrites the posted snapshot.
  const backdated = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "receipt",
    qty: 10,
    date: "2026-12-05",
  });
  assert.ok(backdated.ok);
  const unchanged = await db.stockCounts.get(fresh.count.id);
  assert.equal(unchanged?.lines[0]!.expected, 18);
  assert.equal(unchanged?.lines[0]!.variance, -3);
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 25);

  // Duplicate clientId inside the post transaction is rejected atomically,
  // even when the clash is at another location: no adjustments, count stays draft.
  const loc2 = await L.createLocation({ name: "Yard Count" });
  assert.ok(loc2.ok);
  const other = await L.createItem({
    name: "Sand",
    unit: "tonnes",
    locationId: loc2.location.id,
    openingQty: 1,
  });
  assert.ok(other.ok);
  const dupCount = await L.startCount({
    locationId: locId,
    date: "2026-12-12",
    clientId: "cnt-dup",
  });
  assert.ok(dupCount.ok);
  assert.equal(dupCount.count.lines[0]!.expected, 25);
  const clash = await L.recordMovement({
    itemId: other.item.id,
    locationId: loc2.location.id,
    type: "receipt",
    qty: 1,
    clientId: `cnt-dup:${itemId}`,
  });
  assert.ok(clash.ok);
  const dupPost = await L.postCount({
    countId: dupCount.count.id,
    lines: [{ itemId, counted: 20, reason: "unrecorded_use" }],
  });
  assert.ok(!dupPost.ok);
  assert.equal(dupPost.reason, "duplicate_client_id");
  assert.equal((await db.stockCounts.get(dupCount.count.id))?.status, "draft");
  assert.equal(await db.stockMovements.where("countId").equals(dupCount.count.id).count(), 0);
  assert.equal((await db.stockBalances.get([itemId, locId]))?.onHand, 25);

  // Posting a zero-variance line needs no reason and writes no adjustment.
  const clean = await L.startCount({
    locationId: loc2.location.id,
    date: "2026-12-12",
  });
  assert.ok(clean.ok);
  const cleanPost = await L.postCount({
    countId: clean.count.id,
    lines: [{ itemId: other.item.id, counted: 2 }],
  });
  assert.ok(cleanPost.ok);
  assert.equal(cleanPost.movements.length, 0); // zero variance writes nothing

  // Negative counted is blocked before any write.
  const neg = await L.startCount({
    locationId: loc2.location.id,
    date: "2026-12-13",
  });
  assert.ok(neg.ok);
  const negPost = await L.postCount({
    countId: neg.count.id,
    lines: [{ itemId: other.item.id, counted: 0, reason: "counting_error" }],
  });
  assert.ok(negPost.ok);
  assert.equal(negPost.movements[0]!.direction, "out");
});

test("G20 undo — only unsynced rows are undone, balances rebuilt, synced refused", async () => {
  const loc = await L.createLocation({ name: "Site Undo" });
  assert.ok(loc.ok);
  const yard = await L.createLocation({ name: "Yard Undo", kind: "yard" });
  assert.ok(yard.ok);
  const created = await L.createItem({
    name: "Blocks",
    unit: "pcs",
    locationId: loc.location.id,
    openingQty: 10,
  });
  assert.ok(created.ok);
  const itemId = created.item.id;

  // Opening is pending right after creation: undo removes it and the balance.
  const openingId = created.movement!.id;
  const undoOpening = await L.undoUnsyncedMovement(openingId);
  assert.ok(undoOpening.ok);
  assert.equal(undoOpening.undone, 1);
  assert.equal(await db.stockMovements.get(openingId), undefined);
  assert.equal(await db.stockBalances.get([itemId, loc.location.id]), undefined);

  // A pending movement is removed and the balance returns to its prior value.
  const a = await L.recordMovement({
    itemId,
    locationId: loc.location.id,
    type: "receipt",
    qty: 5,
  });
  assert.ok(a.ok);
  assert.equal((await db.stockBalances.get([itemId, loc.location.id]))?.onHand, 5);
  const undoA = await L.undoUnsyncedMovement(a.movement.id);
  assert.ok(undoA.ok);
  assert.equal(await db.stockBalances.get([itemId, loc.location.id]), undefined);

  // Transfer undo removes both rows and rebuilds both balances.
  const b = await L.recordMovement({
    itemId,
    locationId: loc.location.id,
    type: "receipt",
    qty: 8,
  });
  assert.ok(b.ok);
  const t = await L.recordTransfer({
    itemId,
    fromLocationId: loc.location.id,
    toLocationId: yard.location.id,
    qty: 3,
  });
  assert.ok(t);
  assert.equal((await db.stockBalances.get([itemId, loc.location.id]))?.onHand, 5);
  assert.equal((await db.stockBalances.get([itemId, yard.location.id]))?.onHand, 3);
  const undoT = await L.undoUnsyncedMovement(t.out.id);
  assert.ok(undoT.ok);
  assert.equal(undoT.undone, 2);
  assert.equal(await db.stockMovements.get(t.out.id), undefined);
  assert.equal(await db.stockMovements.get(t.into.id), undefined);
  assert.equal((await db.stockBalances.get([itemId, loc.location.id]))?.onHand, 8);
  assert.equal(await db.stockBalances.get([itemId, yard.location.id]), undefined);

  // Synced rows cannot be undone; nothing changes.
  const c = await L.recordMovement({
    itemId,
    locationId: loc.location.id,
    type: "issue",
    qty: 2,
  });
  assert.ok(c.ok);
  await db.stockMovements.update(c.movement.id, { syncState: "uploaded" });
  const undoBad = await L.undoUnsyncedMovement(c.movement.id);
  assert.ok(!undoBad.ok);
  assert.equal(undoBad.reason, "already_synced");
  assert.ok(await db.stockMovements.get(c.movement.id));
  assert.equal((await db.stockBalances.get([itemId, loc.location.id]))?.onHand, 6);

  // A transfer with one synced row cannot be undone either.
  const t2 = await L.recordTransfer({
    itemId,
    fromLocationId: loc.location.id,
    toLocationId: yard.location.id,
    qty: 1,
  });
  assert.ok(t2);
  await db.stockMovements.update(t2.into.id, { syncState: "uploaded" });
  const undoBad2 = await L.undoUnsyncedMovement(t2.out.id);
  assert.ok(!undoBad2.ok);
  assert.equal(undoBad2.reason, "already_synced");
  assert.equal(
    await db.stockMovements.where("transferId").equals(t2.transferId).count(),
    2
  );
  // Rebuild equals the incremental cache after the undo churn.
  const before = await db.stockBalances.toArray();
  await L.rebuildBalances();
  assert.deepEqual(await db.stockBalances.toArray(), before);
});

test("G20 variance report — flows, totals reconcile with ledger, CSV", async () => {
  const loc = await L.createLocation({ name: "Site Var" });
  assert.ok(loc.ok);
  const locId = loc.location.id;
  const created = await L.createItem({
    name: "Cement",
    unit: "bags",
    locationId: locId,
    openingQty: 20,
    openingDate: "2026-12-01",
  });
  assert.ok(created.ok);
  const itemId = created.item.id;

  const issue = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "issue",
    qty: 2,
    date: "2026-12-11",
  });
  assert.ok(issue.ok);

  const started = await L.startCount({
    locationId: locId,
    date: "2026-12-11",
    countedBy: "Ann",
  });
  assert.ok(started.ok);
  const posted = await L.postCount({
    countId: started.count.id,
    lines: [{ itemId, counted: 15, reason: "wastage" }],
  });
  assert.ok(posted.ok);

  const backdated = await L.recordMovement({
    itemId,
    locationId: locId,
    type: "receipt",
    qty: 10,
    date: "2026-12-05",
  });
  assert.ok(backdated.ok);

  // A draft count in the range is ignored.
  const draft = await L.startCount({ locationId: locId, date: "2026-12-12" });
  assert.ok(draft.ok);

  const counts = await db.stockCounts.toArray();
  const movements = await db.stockMovements.toArray();
  const items = await db.stockItems.toArray();

  const report = L.buildVarianceReport({
    locationId: locId,
    from: "2026-12-01",
    to: "2026-12-31",
    counts,
    movements,
    items,
  });
  assert.equal(report.rows.length, 1);
  const row = report.rows[0]!;
  assert.equal(row.date, "2026-12-11");
  assert.equal(row.itemName, "Cement");
  assert.equal(row.unit, "bags");
  assert.equal(row.opening, 20);
  assert.equal(row.received, 10);
  assert.equal(row.issued, 2);
  assert.equal(row.expected, 18);
  assert.equal(row.counted, 15);
  assert.equal(row.variance, -3);
  assert.equal(row.variancePct, -25);
  assert.equal(row.reason, "wastage");
  assert.equal(row.countedBy, "Ann");
  assert.deepEqual(report.totals, {
    expected: 18,
    counted: 15,
    variance: -3,
    ledgerAdjustments: -3,
    reconciled: true,
  });

  // Out-of-range filters drop the row and the totals reconcile at zero.
  const empty = L.buildVarianceReport({
    locationId: locId,
    from: "2026-11-01",
    to: "2026-11-30",
    counts,
    movements,
    items,
  });
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.totals.reconciled, true);

  const csv = L.varianceReportCsv(report);
  const lines = csv.split("\n");
  assert.equal(
    lines[0],
    "Date,Item,Unit,Opening,Received,Issued,Expected,Counted,Variance,Variance %,Reason,Counted by"
  );
  assert.equal(
    lines[1],
    "2026-12-11,Cement,bags,20,10,2,18,15,-3,-25,Wastage,Ann"
  );
  assert.equal(lines[2], "TOTAL,,,,,,18,15,-3,,,");
  assert.equal(lines.length, 3);
});
