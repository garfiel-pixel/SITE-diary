import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, getPhotos, tableCount } from "./helpers";
import type { Page } from "@playwright/test";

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
    console.log(`G19 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G19 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

test.describe("G19 — register foundation", () => {
  test("G19 register — sample stock, add location/item, opening stock, running ledger, delete sample", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await activateDb(page);

    await page.goto("/#/");
    await expect(page.getByTestId("home-register")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("home-register").click();
    await expect(page).toHaveURL(/#\/register$/);
    await expect(page.getByRole("heading", { name: "Stock register" })).toBeVisible();
    await waitRegisterSeed(page);

    // Sample register: Cement at Site X, 10 bags, Low, badged SAMPLE.
    const sampleCard = page.getByTestId(
      "register-item-sample-item-cement-sample-loc-site-x"
    );
    await expect(sampleCard).toBeVisible();
    await expect(sampleCard).toContainText("Cement");
    await expect(sampleCard).toContainText("Site X");
    await expect(sampleCard).toContainText("10 bags on hand");
    await expect(sampleCard).toContainText("Sample");
    await expect(sampleCard.getByTestId("stock-status")).toHaveAttribute(
      "data-status",
      "low"
    );
    await expect(sampleCard.getByTestId("stock-status")).toContainText("Low");
    await expect(page.getByTestId("register-sample-banner")).toBeVisible();

    // Item detail: running ledger from the seeded movements.
    await sampleCard.click();
    await expect(page).toHaveURL(
      /#\/register\/item\/sample-item-cement\/sample-loc-site-x$/
    );
    await expect(page.getByRole("heading", { name: "Cement" })).toBeVisible();
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    const sampleLedger = page.getByTestId("item-ledger");
    await expect(
      sampleLedger.locator('[data-testid^="ledger-row-"]')
    ).toHaveCount(5);
    await expect(sampleLedger).toContainText("Opening stock");
    await expect(sampleLedger).toContainText("Delivery");
    await expect(sampleLedger).toContainText("Issue");
    const openingRow = sampleLedger.locator('[data-type="opening"]');
    await expect(openingRow).toContainText("+40 bags");
    await expect(openingRow).toContainText("Balance");
    await expect(sampleLedger.locator('[data-type="issue"]').first()).toContainText(
      "Out"
    );
    await expect(sampleLedger.locator('[data-type="issue"]').first()).toContainText(
      "Balance"
    );
    // Sample item has movements, so opening stock is not offered again.
    await expect(page.getByTestId("item-add-opening")).toHaveCount(0);

    await page.getByTestId("item-back").click();
    await expect(page).toHaveURL(/#\/register$/);

    // Add a location (Yard).
    await page.getByTestId("register-add-location").click();
    const locSheet = page.getByRole("dialog", { name: "Add location" });
    await expect(locSheet).toBeVisible();
    await page.getByTestId("add-location-name").fill("Yard");
    await page.getByTestId("add-location-kind-yard").click();
    await page.getByTestId("add-location-save").click();
    await expect(locSheet).toBeHidden();
    await expect
      .poll(async () => (await readStore(page, "stockLocations")).some((l) => l.name === "Yard"))
      .toBe(true);
    const yard = (await readStore(page, "stockLocations")).find(
      (l) => l.name === "Yard"
    )!;
    expect(yard.kind).toBe("yard");
    expect(yard.isSample).toBe(false);
    await expect(page.getByTestId(`register-loc-${yard.id}`)).toBeVisible();

    // Add an item with opening stock, level and supplier.
    await page.getByTestId("register-add-item").click();
    const itemSheet = page.getByRole("dialog", { name: "Add item" });
    await expect(itemSheet).toBeVisible();
    await page.getByTestId("add-item-name").fill("Blocks");
    await page.getByTestId("add-item-unit").selectOption("pcs");
    await page.getByTestId(`add-item-loc-${yard.id}`).click();
    await page.getByTestId("add-item-opening").fill("200");
    await page.getByTestId("add-item-reorder").fill("50");
    await page.getByTestId("add-item-target").fill("300");
    await page.getByTestId("add-item-supplier").fill("Hardware Co");
    await page.getByTestId("add-item-save").click();
    await expect(itemSheet).toBeHidden();
    await expect
      .poll(async () => (await readStore(page, "stockItems")).some((i) => i.name === "Blocks"))
      .toBe(true);
    const blocks = (await readStore(page, "stockItems")).find(
      (i) => i.name === "Blocks"
    )!;
    expect(blocks.unit).toBe("pcs");
    expect(blocks.isSample).toBe(false);

    const blocksCard = page.getByTestId(`register-item-${blocks.id}-${yard.id}`);
    await expect(blocksCard).toBeVisible();
    await expect(blocksCard).toContainText("200 pcs on hand");
    await expect(blocksCard.getByTestId("stock-status")).toHaveAttribute(
      "data-status",
      "ok"
    );
    await expect(blocksCard.getByTestId("stock-status")).toContainText("OK");

    // Ledger rows and balance cache written in one go.
    const mv = (await readStore(page, "stockMovements")).filter(
      (m) => m.itemId === blocks.id
    );
    expect(mv).toHaveLength(1);
    expect(mv[0]!.type).toBe("opening");
    expect(mv[0]!.qty).toBe(200);
    expect(mv[0]!.unit).toBe("pcs");
    expect(typeof mv[0]!.clientId).toBe("string");
    expect(mv[0]!.clientId.length).toBeGreaterThan(8);
    const bal = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === blocks.id && b.locationId === yard.id
    )!;
    expect(bal.onHand).toBe(200);
    expect(bal.movementSeq).toBe(1);
    const level = (await readStore(page, "stockLevels")).find(
      (l) => l.itemId === blocks.id && l.locationId === yard.id
    )!;
    expect(level.reorderLevel).toBe(50);
    expect(level.targetQty).toBe(300);
    expect(level.supplier).toBe("Hardware Co");

    // Item detail + edit level; the unit is locked once movements exist.
    await blocksCard.click();
    await expect(page.getByTestId("item-onhand")).toHaveText("200 pcs");
    const blocksLedger = page.getByTestId("item-ledger");
    await expect(
      blocksLedger.locator('[data-testid^="ledger-row-"]')
    ).toHaveCount(1);
    await expect(blocksLedger.locator('[data-type="opening"]')).toContainText(
      "+200 pcs"
    );
    await page.getByTestId("item-edit").click();
    const editSheet = page.getByRole("dialog", { name: "Edit item" });
    await expect(editSheet).toBeVisible();
    await expect(page.getByTestId("edit-item-unit")).toBeDisabled();
    await expect(page.getByTestId("edit-item-unit-lock")).toBeVisible();
    await expect(page.getByTestId("edit-item-deactivate")).toBeVisible();
    await page.getByTestId("edit-item-reorder").fill("250");
    await page.getByTestId("edit-item-save").click();
    await expect(editSheet).toBeHidden();
    await expect(page.getByTestId("stock-status")).toHaveAttribute(
      "data-status",
      "low"
    );
    await expect(page.getByTestId("stock-status")).toContainText("Low");
    const updatedLevel = (await readStore(page, "stockLevels")).find(
      (l) => l.itemId === blocks.id && l.locationId === yard.id
    )!;
    expect(updatedLevel.reorderLevel).toBe(250);

    // Reload keeps the item, balance and status.
    await page.reload();
    await expect(page.getByTestId("item-onhand")).toHaveText("200 pcs", {
      timeout: 20_000,
    });
    await expect(page.getByTestId("stock-status")).toHaveAttribute(
      "data-status",
      "low"
    );

    // Delete sample data only; real stock stays; reload does not re-seed.
    await page.getByTestId("item-back").click();
    await expect(page).toHaveURL(/#\/register$/);
    await expect(sampleCard).toBeVisible();
    await page.getByTestId("register-delete-sample").click();
    await page.getByTestId("register-delete-sample-confirm").click();
    await expect(sampleCard).toHaveCount(0);
    await expect(page.getByTestId("register-sample-banner")).toHaveCount(0);
    await expect(blocksCard).toBeVisible();
    expect((await readStore(page, "stockItems")).map((i) => i.id)).toEqual([
      blocks.id,
    ]);
    expect((await readStore(page, "stockLocations")).map((l) => l.id)).toEqual([
      yard.id,
    ]);
    expect(await readStore(page, "stockMovements")).toHaveLength(1);
    expect(
      (await readStore(page, "stockBalances")).map(
        (b) => `${b.itemId}|${b.locationId}|${b.onHand}`
      )
    ).toEqual([`${blocks.id}|${yard.id}|200`]);

    await page.reload();
    await expect(blocksCard).toBeVisible({ timeout: 20_000 });
    await expect(sampleCard).toHaveCount(0);
    await expect(page.getByTestId("register-sample-banner")).toHaveCount(0);
  });

  test("G19 register — ledger unit tests, no hard-coded colours, axe and 56 px targets", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Property and guard tests run in the same Node runtime as the gate.
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/ledger.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );

    // No hard-coded colours in any new register file.
    const dir = path.resolve(process.cwd(), "src", "register");
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .sort();
    expect(files.length).toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const f of files) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      if (
        /#[0-9a-fA-F]{3,8}\b/.test(src) ||
        /\brgba?\(/.test(src) ||
        /\bhsla?\(/.test(src)
      ) {
        offenders.push(f);
      }
    }
    expect(offenders).toEqual([]);

    await activateDb(page);
    await page.goto("/#/register");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId("register-item-sample-item-cement-sample-loc-site-x")).toBeVisible({
      timeout: 20_000,
    });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");
    await scan(page, "register home (light)");

    // Touch targets: every visible button in main is at least 48 px; the
    // primary Add item button is at least 56 px.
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
    const addBox = await page.getByTestId("register-add-item").boundingBox();
    expect(addBox!.height).toBeGreaterThanOrEqual(56);

    // Status is text + icon + colour, never colour alone.
    const pill = page
      .getByTestId("register-item-sample-item-cement-sample-loc-site-x")
      .getByTestId("stock-status");
    await expect(pill).toContainText("Low");
    await expect(pill.locator("svg")).toHaveCount(1);

    // Dark theme scan.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "register home (dark)");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // Add item sheet.
    await page.getByTestId("register-add-item").click();
    const itemSheet = page.getByRole("dialog", { name: "Add item" });
    await expect(itemSheet).toBeVisible();
    await scan(page, "add item sheet (light)");
    await page.keyboard.press("Escape");
    await expect(itemSheet).toBeHidden();

    // Add location sheet.
    await page.getByTestId("register-add-location").click();
    const locSheet = page.getByRole("dialog", { name: "Add location" });
    await expect(locSheet).toBeVisible();
    await scan(page, "add location sheet (light)");
    await page.keyboard.press("Escape");
    await expect(locSheet).toBeHidden();

    // Item detail and edit sheet.
    await page.getByTestId("register-item-sample-item-cement-sample-loc-site-x").click();
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    await scan(page, "item detail (light)");
    await page.getByTestId("item-edit").click();
    const editSheet = page.getByRole("dialog", { name: "Edit item" });
    await expect(editSheet).toBeVisible();
    await scan(page, "edit item sheet (light)");
    await page.keyboard.press("Escape");
    await expect(editSheet).toBeHidden();
  });

  test("G19 migration — v3 fixture keeps reports and photos while register tables are added", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const fixtureReport = {
      id: "r-v3-1",
      date: "2026-12-01",
      shift: "night",
      project: "Proj",
      site: "Site A",
      siteKey: "proj::site a",
      siteKeyVersion: 1,
      weather: { am: "clear", pm: null },
      timeLost: { reason: null, hours: 0 },
      equipment: [],
      materials: [],
      workforce: { groups: ["Own crew", "Subcontractors"], a: [], b: [] },
      wip: "v3 wip",
      visitors: "",
      instructions: "",
      toolbox: null,
      recordedBy: "",
      recordedAt: null,
      isSample: false,
      syncState: "draft",
      updatedAt: 1_700_000_000_002,
    };

    // Build a real v3 database (IndexedDB version 30) before the app boots.
    await page.goto("/manifest.webmanifest");
    await page.evaluate(async (report) => {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("pavecon-site-diary", 30);
        req.onupgradeneeded = () => {
          const db = req.result;
          const reports = db.createObjectStore("reports", { keyPath: "id" });
          for (const idx of ["date", "syncState", "updatedAt", "siteKey"]) {
            reports.createIndex(idx, idx);
          }
          reports.createIndex("[siteKey+date+shift]", ["siteKey", "date", "shift"]);
          const photos = db.createObjectStore("photos", { keyPath: "id" });
          photos.createIndex("reportId", "reportId");
          photos.createIndex("groupId", "groupId");
          const register = db.createObjectStore("register", { keyPath: "id" });
          register.createIndex("name", "name", { unique: true });
          const memo = db.createObjectStore("memo", { keyPath: ["kind", "value"] });
          for (const idx of ["kind", "uses", "lastUsed"]) memo.createIndex(idx, idx);
          db.createObjectStore("settings", { keyPath: "key" });
        };
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(
            ["reports", "photos", "memo", "settings"],
            "readwrite"
          );
          tx.objectStore("reports").put(report);
          tx.objectStore("photos").put({
            id: "ph-v3-1",
            reportId: "r-v3-1",
            groupId: null,
            blob: new Blob([new Uint8Array([9, 8, 7])], { type: "image/jpeg" }),
            w: 10,
            h: 10,
            description: "v3 photo",
            takenAt: 1_700_000_000_000,
          });
          tx.objectStore("memo").put({
            kind: "site",
            value: "Site A",
            uses: 2,
            lastUsed: 1_700_000_000_000,
          });
          tx.objectStore("settings").put({ key: "activation", value: "on" });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    }, fixtureReport);

    // Boot the new build: v3 → v4 adds the register tables only.
    await page.goto("/");
    await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 30_000 });
    await waitRegisterSeed(page);

    const info = await page.evaluate(async () => {
      return new Promise<{ version: number; stores: string[] }>((resolve, reject) => {
        const req = indexedDB.open("pavecon-site-diary");
        req.onsuccess = () => {
          const db = req.result;
          const out = {
            version: db.version,
            stores: Array.from(db.objectStoreNames),
          };
          db.close();
          resolve(out);
        };
        req.onerror = () => reject(req.error);
      });
    });
    expect(info.version).toBe(40);
    for (const store of [
      "stockItems",
      "stockLocations",
      "stockLevels",
      "stockMovements",
      "stockCounts",
      "stockBalances",
      "reports",
      "photos",
      "memo",
      "settings",
    ]) {
      expect(info.stores).toContain(store);
    }

    // Reports and photos survived untouched.
    const reports = await readStore(page, "reports");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.id).toBe("r-v3-1");
    expect(reports[0]!.shift).toBe("night");
    expect(reports[0]!.siteKey).toBe("proj::site a");
    expect(reports[0]!.siteKeyVersion).toBe(1);
    expect(reports[0]!.wip).toBe("v3 wip");
    const photos = await getPhotos(page);
    expect(photos).toHaveLength(1);
    expect(photos[0]!.reportId).toBe("r-v3-1");
    expect(photos[0]!.bytes).toBe(3);

    // Sample register was seeded independently of the existing report.
    expect(await readStore(page, "stockItems")).toHaveLength(1);
    expect(await readStore(page, "stockMovements")).toHaveLength(5);
    const settings = await readStore(page, "settings");
    expect(
      settings.some((s) => s.key === "activation" && s.value === "on")
    ).toBe(true);
    expect(settings.some((s) => s.key === "registerSeededAt")).toBe(true);

    await page.goto("/#/register");
    await expect(
      page.getByTestId("register-item-sample-item-cement-sample-loc-site-x")
    ).toBeVisible({ timeout: 15_000 });
    await page.goto("/#/");
    await expect(page.getByTestId("home-row-2026-12-01")).toContainText("Site A");
  });
});
