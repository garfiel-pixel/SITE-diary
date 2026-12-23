import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, tableCount, TODAY_ISO } from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`;

async function readStore(page: Page, store: string): Promise<Record<string, any>[]> {
  return page.evaluate(async (s) => {
    return new Promise<Record<string, any>[]>((resolve, reject) => {
      const req = indexedDB.open("pavecon-site-diary");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(s, "readonly");
        const all = tx.objectStore(s).getAll();
        all.onsuccess = () => resolve(all.result as Record<string, any>[]);
        all.onerror = () => reject(all.error);
      };
    });
  }, store);
}

async function waitRegisterSeed(page: Page) {
  await expect
    .poll(() => tableCount(page, "stockMovements").catch(() => 0), {
      timeout: 20_000,
      intervals: [100, 250, 500],
    })
    .toBeGreaterThan(0);
}

async function settle(page: Page) {
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) {
      try {
        animation.finish();
      } catch {
        /* infinite animations cannot finish; leave them alone */
      }
    }
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}

async function scan(page: Page, label: string) {
  await settle(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = results.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical"
  );
  if (serious.length) {
    console.log(`G25 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G25 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

async function downloadText(page: Page, testId: string): Promise<{ name: string; text: string }> {
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId(testId).click(),
  ]);
  const p = await dl.path();
  return { name: dl.suggestedFilename(), text: fs.readFileSync(p!, "utf8") };
}

test.describe("G25 — handover and recovery", () => {
  test("G25 handover pack — totals reconcile to ledger and variance report, JSON and CSV download, works offline", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);
    await page.goto("/#/register");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await waitRegisterSeed(page);

    // Ledger activity: issue 5, count 3 (variance -2), reverse the issue.
    await page.getByTestId(SAMPLE_CARD).click();
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    await page.getByTestId("item-issue").click();
    const issueSheet = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issueSheet).toBeVisible();
    await page.getByTestId("move-qty-5").click();
    await page.getByTestId("move-save").click();
    await expect(issueSheet).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("5 bags");

    await page.getByTestId("item-count").click();
    const countSheet = page.getByRole("dialog", { name: "Stock count" });
    await expect(countSheet).toBeVisible();
    await expect(page.getByTestId(`count-expected-${SAMPLE_ITEM}`)).toHaveText(
      "System expected 5 bags"
    );
    await page.getByTestId(`count-input-${SAMPLE_ITEM}`).fill("3");
    await page.getByTestId(`count-reason-${SAMPLE_ITEM}-wastage`).click();
    await page.getByTestId("count-post").click();
    await expect(countSheet).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("3 bags");

    const issue = (await readStore(page, "stockMovements")).find(
      (m) => m.type === "issue" && m.qty === 5
    )!;
    expect(issue).toBeTruthy();
    await page.getByTestId(`ledger-reverse-${issue.id}`).click();
    const reverse = page.getByRole("dialog", { name: "Reverse movement" });
    await expect(reverse).toBeVisible();
    await page.getByTestId("reverse-chip-entry-mistake").click();
    await page.getByTestId("reverse-save").click();
    await expect(reverse).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("8 bags");

    // Register → Handover & recovery.
    await page.getByTestId("item-back").click();
    await expect(page).toHaveURL(/#\/register$/);
    await page.getByTestId("register-recovery").click();
    await expect(page).toHaveURL(/#\/recovery$/);
    await expect(
      page.getByRole("heading", { name: "Handover & recovery" })
    ).toBeVisible();

    // Default range: last 30 days, Site X. 5 sample + issue + adjustment + reversal.
    const totals = page.getByTestId("handover-totals");
    await expect(totals).toContainText(
      "Movements 8 · Reversals 1 · Count variance −2 · Ledger adjustments −2 · Matches ledger",
      { timeout: 20_000 }
    );
    await expect(totals).toContainText("Posted count lines 1");
    await expect(totals).toHaveAttribute("data-reconciled", "true");
    await expect(page.getByTestId(`handover-item-${SAMPLE_ITEM}`)).toHaveText(
      "Cement — opening 0, in range +8, closing 8 bags · variance −2 · reconciled"
    );

    // JSON download.
    const json = await downloadText(page, "handover-json");
    expect(json.name).toMatch(/^handover-site-x-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.json$/);
    const pack = JSON.parse(json.text);
    expect(pack.format).toBe("pavecon-handover");
    expect(pack.schemaVersion).toBe(1);
    expect(pack.location.name).toBe("Site X");
    expect(pack.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(pack.to).toBe(TODAY_ISO);
    expect(pack.movements).toHaveLength(8);
    expect(pack.movements.filter((m: any) => m.type === "reversal")).toHaveLength(1);
    expect(pack.totals).toEqual({
      movements: 8,
      reversals: 1,
      countVariance: -2,
      ledgerAdjustments: -2,
      reconciled: true,
    });
    expect(pack.variance.totals).toEqual({
      expected: 5,
      counted: 3,
      variance: -2,
      ledgerAdjustments: -2,
      reconciled: true,
    });
    const cement = pack.items.find((i: any) => i.itemId === SAMPLE_ITEM);
    expect(cement).toEqual({
      itemId: SAMPLE_ITEM,
      itemName: "Cement",
      unit: "bags",
      opening: 0,
      inRange: 8,
      closing: 8,
      countVariance: -2,
      ledgerAdjustments: -2,
      reconciled: true,
    });
    // Closing equals the live ledger balance cache.
    const balance = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
    )!;
    expect(balance.onHand).toBe(cement.closing);

    // CSV download: sections, variance TOTAL row and per-item totals.
    const csv = await downloadText(page, "handover-csv");
    expect(csv.name).toMatch(/^handover-site-x-.*\.csv$/);
    expect(csv.text).toContain("PAVECON HANDOVER PACK");
    expect(csv.text).toContain("Location,Site X");
    expect(csv.text).toContain("MOVEMENTS");
    expect(csv.text).toContain("VARIANCE");
    expect(csv.text).toContain("TOTAL,,,,,,5,3,-2,,,");
    expect(csv.text).toContain("Wastage");
    expect(csv.text).toContain("TOTALS");
    expect(csv.text).toContain("Cement,bags,0,8,8,-2,-2,yes");
    expect(csv.text).toContain("ALL,,,,,-2,-2,yes");
    expect(csv.text).toContain(issue.id);

    // The variance report screen shows the same reconciled numbers.
    await page.goto("/#/register/variance");
    await expect(page.getByTestId("variance-total")).toHaveText("−2");
    await expect(page.getByTestId("variance-ledger")).toHaveText("−2");
    await expect(page.getByTestId("variance-reconciled")).toHaveText("Matches ledger");
    await page.goto("/#/recovery");
    await expect(totals).toContainText("Movements 8", { timeout: 20_000 });

    // Works offline: banner shows, the pack still builds and downloads.
    await page.context().setOffline(true);
    await expect(page.getByTestId("offline-banner")).toBeVisible();
    const offlineJson = await downloadText(page, "handover-json");
    const offlinePack = JSON.parse(offlineJson.text);
    expect(offlinePack.movements).toHaveLength(8);
    expect(offlinePack.totals).toEqual(pack.totals);
    expect(offlinePack.items).toEqual(pack.items);
    await page.context().setOffline(false);
  });

  test("G25 Safe Mode — diagnostics bundle, backup/restore drill, guided steps, axe and targets", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    execFileSync(
      process.execPath,
      [
        "--test",
        "--experimental-strip-types",
        "scripts/handover.test.ts",
        "scripts/recovery.test.ts",
      ],
      { encoding: "utf8", timeout: 120_000 }
    );

    const screenSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "register", "RecoveryScreen.tsx"),
      "utf8"
    );
    const handoverSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "register", "handover.ts"),
      "utf8"
    );
    const recoverySrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "register", "recovery.ts"),
      "utf8"
    );
    for (const [name, src] of [
      ["RecoveryScreen.tsx", screenSrc],
      ["handover.ts", handoverSrc],
      ["recovery.ts", recoverySrc],
    ] as const) {
      expect(src, `${name} hard-coded colour`).not.toMatch(
        /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/
      );
      expect(src, `${name} gradient/glass`).not.toMatch(
        /gradient\(|backdrop-filter|backdropFilter|\bblur\(/
      );
    }
    // No ledger arithmetic in the screen: totals come from handover.ts.
    expect(screenSrc).toMatch(/from "\.\/handover"/);
    expect(screenSrc).not.toMatch(/signedDelta\(|computeOnHand\(|buildVarianceReport\(/);

    await activateDb(page);
    await waitRegisterSeed(page);

    // Make one movement look failed so the bundle has something to redact.
    const failedClientId = await page.evaluate(async () => {
      return new Promise<string>((resolve, reject) => {
        const req = indexedDB.open("pavecon-site-diary");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("stockMovements", "readwrite");
          const store = tx.objectStore("stockMovements");
          const all = store.getAll();
          let clientId = "";
          all.onsuccess = () => {
            const rows = all.result as Record<string, any>[];
            const first = rows[0]!;
            first.syncState = "failed";
            clientId = first.clientId;
            store.put(first);
          };
          tx.oncomplete = () => {
            db.close();
            resolve(clientId);
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    });
    expect(failedClientId).toBeTruthy();

    await page.goto("/#/recovery");
    await expect(
      page.getByRole("heading", { name: "Handover & recovery" })
    ).toBeVisible();
    await expect(page.getByTestId("recovery-summary")).toContainText(
      "Schema v4 · 1 reports · 5 movements · 0 counts · 1 failed",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("recovery-storage")).toContainText("Storage:");
    await expect(page.getByTestId("recovery-storage")).not.toContainText("unavailable");
    const failedLine = page.getByTestId("recovery-failed-ids");
    await expect(failedLine).toContainText("Failed client IDs (redacted):");
    await expect(failedLine).not.toContainText(failedClientId);
    await expect(failedLine).toContainText("…");

    // Axe, 56 px targets and one accent button on the loaded screen.
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");
    await scan(page, "recovery screen (light)");
    const small = await page.evaluate(() => {
      const out: { text: string; h: number; w: number }[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("main button"))) {
        if (el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 48 || r.width < 48) {
          out.push({
            text: (el.textContent ?? "").trim().slice(0, 30),
            h: r.height,
            w: r.width,
          });
        }
      }
      return out;
    });
    expect(small).toEqual([]);
    const accentCount = await page.evaluate(
      () =>
        Array.from(document.querySelectorAll<HTMLElement>("main button")).filter(
          (b) => (b.getAttribute("style") ?? "").includes("var(--accent)")
        ).length
    );
    expect(accentCount).toBe(1);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "recovery screen (dark)");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // Diagnostics bundle: schema version, queue counts, redacted failed id,
    // storage estimate, and none of the forbidden content.
    const diag = await downloadText(page, "recovery-export-diagnostics");
    expect(diag.name).toBe(`pavecon-diagnostics-${TODAY_ISO}.json`);
    const bundle = JSON.parse(diag.text);
    expect(bundle.format).toBe("pavecon-diagnostics");
    expect(bundle.version).toBe(1);
    expect(bundle.schemaVersion).toBe(4);
    expect(bundle.tables.stockMovements).toBe(5);
    expect(bundle.tables.reports).toBeGreaterThanOrEqual(1);
    expect(bundle.queue.movements.failed).toBe(1);
    // The other four sample movements were seeded as already uploaded.
    expect(bundle.queue.movements.uploaded).toBe(4);
    expect(bundle.queue.movements.pending).toBe(0);
    expect(bundle.queue.counts.failed).toBe(0);
    expect(bundle.failedClientIds).toHaveLength(1);
    expect(bundle.failedClientIds[0]).not.toBe(failedClientId);
    expect(bundle.failedClientIds[0]).toContain("…");
    expect(typeof bundle.storage.quota).toBe("number");
    expect(bundle.storage.quota).toBeGreaterThan(0);
    expect(typeof bundle.storage.usage).toBe("number");
    expect(typeof bundle.storage.persisted).toBe("boolean");
    expect(new Date(bundle.generatedAt).toString()).not.toBe("Invalid Date");
    expect(diag.text).not.toContain(failedClientId);
    expect(diag.text).not.toContain("PAVECON-DEMO");
    expect(diag.text).not.toContain("site-diary");
    expect(diag.text).not.toContain("workers.dev");
    expect(diag.text).not.toContain("data:image");
    expect(diag.text).not.toContain("blob");
    expect(diag.text.toLowerCase()).not.toContain("prompt");
    expect(diag.text).not.toContain("Milling"); // no diary text
    await expect(page.getByTestId("recovery-step-status")).toHaveText(
      "Diagnostics bundle downloaded."
    );

    // Backup download.
    const backup = await downloadText(page, "recovery-export-backup");
    expect(backup.name).toBe(`pavecon-backup-${TODAY_ISO}.json`);
    const backupFile = JSON.parse(backup.text);
    expect(backupFile.format).toBe("pavecon-backup");
    expect(backupFile.version).toBe(1);
    expect(backupFile.schemaVersion).toBe(4);
    expect(backupFile.data.stockMovements).toHaveLength(5);
    expect(backupFile.data.reports.length).toBeGreaterThanOrEqual(1);
    expect(backupFile.data.stockBalances[0].onHand).toBe(10);
    await expect(page.getByTestId("recovery-step-status")).toHaveText(
      "Backup downloaded. Keep it somewhere safe."
    );
    const backupPath = path.resolve(process.cwd(), "test-results", "g25-backup.json");
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(backupPath, backup.text);

    // Mutate local data: issue 4 bags so the balance becomes 6.
    await page.goto(`/#/register/item/${SAMPLE_ITEM}/${SAMPLE_LOC}`);
    await page.getByTestId("item-issue").click();
    const issueSheet = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issueSheet).toBeVisible();
    await page.getByTestId("move-qty-other").click();
    await page.getByTestId("move-key-4").click();
    await page.getByTestId("move-save").click();
    await expect(issueSheet).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("6 bags");

    // Restore the backup: confirm first, then every table matches the backup.
    await page.goto("/#/recovery");
    await page.getByTestId("recovery-restore-file").setInputFiles(backupPath);
    await expect(page.getByTestId("recovery-restore-pending")).toContainText(
      "Ready to restore: 5 movements"
    );
    await page.getByTestId("recovery-restore-confirm").click();
    await expect(page.getByTestId("recovery-restore-status")).toContainText(
      "Restored 5 movements, 0 counts",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("recovery-restore-pending")).toHaveCount(0);
    await expect
      .poll(async () => (await readStore(page, "stockMovements")).length)
      .toBe(5);
    const restoredBalance = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
    )!;
    expect(restoredBalance.onHand).toBe(10);
    for (const table of [
      "reports",
      "memo",
      "stockItems",
      "stockLocations",
      "stockLevels",
      "stockMovements",
      "stockCounts",
      "stockBalances",
    ] as const) {
      expect(await readStore(page, table), `${table} after restore`).toEqual(
        backupFile.data[table]
      );
    }
    await page.goto(`/#/register/item/${SAMPLE_ITEM}/${SAMPLE_LOC}`);
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags", {
      timeout: 20_000,
    });

    // Invalid file is refused and changes nothing.
    await page.goto("/#/recovery");
    const badPath = path.resolve(process.cwd(), "test-results", "g25-bad.json");
    fs.writeFileSync(badPath, "{ not a backup");
    await page.getByTestId("recovery-restore-file").setInputFiles(badPath);
    await expect(page.getByTestId("recovery-restore-status")).toHaveText(
      "That file is not a Pave-Con backup."
    );
    expect(await tableCount(page, "stockMovements")).toBe(5);

    // Guided steps: retry queue and clear cache without deleting drafts.
    await page.getByTestId("recovery-retry-queue").click();
    await expect(page.getByTestId("recovery-step-status")).toContainText(
      "Queue retry requested"
    );
    await page.getByTestId("recovery-clear-cache").click();
    await expect(page.getByTestId("recovery-step-status")).toContainText(
      "Cache cleared",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("recovery-step-status")).toContainText(
      "Diaries and stock are still on this phone."
    );
    expect(await tableCount(page, "reports")).toBeGreaterThanOrEqual(1);
    expect(await tableCount(page, "stockMovements")).toBe(5);
    const cacheKeys = await page.evaluate(() =>
      typeof caches === "undefined" ? [] : caches.keys()
    );
    expect(cacheKeys).toEqual([]);
  });
});
