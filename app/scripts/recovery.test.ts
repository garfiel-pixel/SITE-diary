/* Safe Mode bundle and backup/restore tests (gate G25). Uses fake-indexeddb so
   the real Dexie tables, bulkPut and rebuild are exercised. */
import "fake-indexeddb/auto";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, type MemoRow, type Report } from "../src/db.ts";
import * as L from "../src/register/ledger.ts";
import { seedRegisterIfNeeded, SAMPLE_IDS } from "../src/register/seed.ts";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  buildRecoveryBundle,
  parseBackup,
  recoveryBundleJson,
  redactClientId,
} from "../src/register/recovery.ts";
import {
  collectRecoveryBundle,
  exportBackup,
  restoreBackup,
} from "../src/register/recoveryDb.ts";

async function resetAll() {
  await db.transaction(
    "rw",
    [
      "reports",
      "memo",
      "settings",
      "stockItems",
      "stockLocations",
      "stockLevels",
      "stockMovements",
      "stockCounts",
      "stockBalances",
    ],
    async () => {
      await db.reports.clear();
      await db.memo.clear();
      await db.settings.clear();
      await db.stockItems.clear();
      await db.stockLocations.clear();
      await db.stockLevels.clear();
      await db.stockMovements.clear();
      await db.stockCounts.clear();
      await db.stockBalances.clear();
    }
  );
}

beforeEach(resetAll);
after(() => {
  db.close();
});

function sampleReport(id: string): Report {
  return {
    id,
    date: "2026-12-23",
    shift: "day",
    project: "Project A",
    site: "Site X",
    siteKey: "project-a::site-x",
    siteKeyVersion: 1,
    weather: { am: "clear", pm: "clear" },
    timeLost: { reason: "none", hours: 0 },
    equipment: [],
    materials: [{ id: "mat-1", name: "Cement", qty: 10, unit: "bags" }],
    workforce: { groups: ["Own crew", "Subcontractors"], a: [], b: [] },
    wip: "Secret diary text that must not appear in diagnostics",
    visitors: "",
    instructions: "",
    toolbox: null,
    recordedBy: "Tester",
    recordedAt: null,
    isSample: false,
    syncState: "draft",
    updatedAt: 1234,
  };
}

test("G25 recovery bundle — redacts failed clientIds and carries no secrets", () => {
  const full = "client-secret-123456";
  assert.equal(redactClientId(full), "cli…456");
  assert.equal(redactClientId("short"), "…");

  const bundle = buildRecoveryBundle({
    generatedAt: Date.UTC(2026, 11, 23, 9, 0, 0),
    schemaVersion: 4,
    online: false,
    tables: {
      reports: 2,
      photos: 3,
      memo: 4,
      settings: 1,
      stockItems: 2,
      stockLocations: 1,
      stockLevels: 2,
      stockMovements: 9,
      stockCounts: 1,
      stockBalances: 2,
    },
    queue: {
      reports: { draft: 1, saved: 1, uploading: 0, uploaded: 0 },
      movements: { pending: 8, uploading: 0, uploaded: 0, failed: 1 },
      counts: { pending: 0, uploading: 0, uploaded: 1, failed: 0 },
    },
    failedClientIds: [full],
    storage: { usage: 2048, quota: 65536, persisted: true },
  });
  const json = recoveryBundleJson(bundle);
  const parsed = JSON.parse(json);
  assert.equal(parsed.format, "pavecon-diagnostics");
  assert.equal(parsed.version, 1);
  assert.equal(parsed.schemaVersion, 4);
  assert.equal(parsed.online, false);
  assert.equal(parsed.tables.stockMovements, 9);
  assert.equal(parsed.queue.movements.failed, 1);
  assert.equal(parsed.queue.reports.saved, 1);
  assert.deepEqual(parsed.failedClientIds, ["cli…456"]);
  assert.deepEqual(parsed.storage, { usage: 2048, quota: 65536, persisted: true });
  assert.equal(parsed.generatedAt, "2026-12-23T09:00:00.000Z");

  // No full id, worker name, demo token or blob/prompt markers.
  assert.ok(!json.includes(full));
  for (const forbidden of ["site-diary", "workers.dev", "PAVECON-DEMO", "blob", "data:image", "prompt"]) {
    assert.ok(!json.toLowerCase().includes(forbidden.toLowerCase()), `bundle leaked ${forbidden}`);
  }
});

test("G25 backup format — invalid files are refused before any write", () => {
  assert.deepEqual(parseBackup("not json"), { ok: false, reason: "invalid_json" });
  assert.deepEqual(parseBackup("[]"), { ok: false, reason: "invalid_format" });
  assert.deepEqual(parseBackup(JSON.stringify({ format: "other", version: 1 })), {
    ok: false,
    reason: "invalid_format",
  });
  assert.deepEqual(
    parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 99, data: {} })),
    { ok: false, reason: "invalid_format" }
  );
  assert.deepEqual(
    parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, data: { reports: [] } })),
    { ok: false, reason: "invalid_data" }
  );
  const empty = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: "2026-12-23T00:00:00.000Z",
    schemaVersion: 4,
    photoCount: 2,
    data: {
      reports: [],
      memo: [],
      stockItems: [],
      stockLocations: [],
      stockLevels: [],
      stockMovements: [],
      stockCounts: [],
      stockBalances: [],
    },
  };
  const parsed = parseBackup(JSON.stringify(empty));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.backup, empty);
});

test("G25 backup/restore — restoring a backup reproduces diaries, memo and the ledger", async () => {
  assert.equal(await seedRegisterIfNeeded(), true);
  await db.reports.put(sampleReport("report-1"));
  await db.memo.put({ kind: "material", value: "Cement", uses: 2, lastUsed: 10 } as MemoRow);
  const issued = await L.recordMovement({
    itemId: SAMPLE_IDS.itemCement,
    locationId: SAMPLE_IDS.locationSiteX,
    type: "issue",
    qty: 4,
    date: "2026-12-23",
    recordedBy: "Tester",
  });
  assert.equal(issued.ok, true);

  const { json, backup } = await exportBackup();
  assert.equal(backup.format, BACKUP_FORMAT);
  assert.equal(backup.version, BACKUP_VERSION);
  assert.equal(backup.photoCount, 0);
  assert.equal(backup.data.reports.length, 1);
  assert.equal(backup.data.stockMovements.length, 6);
  assert.equal(backup.data.stockBalances.length, 1);
  assert.equal(backup.data.stockBalances[0] && (backup.data.stockBalances[0] as { onHand: number }).onHand, 6);

  // Wipe and replace with different local data.
  await resetAll();
  await db.reports.put(sampleReport("other-report"));
  await db.memo.put({ kind: "material", value: "Sand", uses: 9, lastUsed: 99 } as MemoRow);

  const restored = await restoreBackup(json);
  assert.equal(restored.ok, true);
  if (restored.ok) {
    assert.deepEqual(restored.counts, {
      reports: 1,
      memo: 1,
      stockItems: 1,
      stockLocations: 1,
      stockLevels: 1,
      stockMovements: 6,
      stockCounts: 0,
      stockBalances: 1,
    });
  }

  assert.deepEqual(await db.reports.toArray(), backup.data.reports);
  assert.deepEqual(await db.memo.toArray(), backup.data.memo);
  assert.deepEqual(await db.stockItems.toArray(), backup.data.stockItems);
  assert.deepEqual(await db.stockLocations.toArray(), backup.data.stockLocations);
  assert.deepEqual(await db.stockLevels.toArray(), backup.data.stockLevels);
  assert.deepEqual(await db.stockMovements.toArray(), backup.data.stockMovements);
  assert.deepEqual(await db.stockCounts.toArray(), backup.data.stockCounts);
  assert.deepEqual(await db.stockBalances.toArray(), backup.data.stockBalances);

  // The rebuilt balance equals the independent ledger sum.
  const rebuilt = await L.rebuildBalances();
  const bal = rebuilt.find(
    (b) => b.itemId === SAMPLE_IDS.itemCement && b.locationId === SAMPLE_IDS.locationSiteX
  )!;
  assert.equal(bal.onHand, 6);
  assert.equal(
    L.computeOnHand(
      await db.stockMovements.where("[itemId+locationId]").equals([SAMPLE_IDS.itemCement, SAMPLE_IDS.locationSiteX]).toArray()
    ),
    6
  );
});

test("G25 backup/restore — an invalid file changes nothing; failed queue ids are redacted", async () => {
  assert.equal(await seedRegisterIfNeeded(), true);
  const before = await db.stockMovements.toArray();
  const bad = await restoreBackup("{ broken");
  assert.deepEqual(bad, { ok: false, reason: "invalid_json" });
  assert.equal((await db.stockMovements.toArray()).length, before.length);

  const target = before[0]!;
  await db.stockMovements.update(target.id, { syncState: "failed" });
  const bundle = await collectRecoveryBundle();
  assert.equal(bundle.format, "pavecon-diagnostics");
  assert.equal(bundle.schemaVersion, 4);
  assert.equal(bundle.tables.stockMovements, before.length);
  assert.equal(bundle.tables.reports, 0);
  assert.equal(bundle.queue.movements.failed, 1);
  assert.equal(bundle.failedClientIds.length, 1);
  assert.notEqual(bundle.failedClientIds[0], target.clientId);
  assert.equal(bundle.failedClientIds[0], redactClientId(target.clientId));
  const json = recoveryBundleJson(bundle);
  assert.ok(!json.includes(target.clientId));
  assert.ok(!json.includes("Secret diary text"));
});
