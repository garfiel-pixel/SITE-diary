import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  activateDb,
  getReportForDate,
  openSection,
  startBlankReport,
  tableCount,
  TODAY_ISO,
  waitSaved,
} from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";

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
    console.log(`G22 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G22 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

async function cementBalance(page: Page) {
  return (await readStore(page, "stockBalances")).find(
    (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
  )!;
}

test.describe("G22 — diary ↔ register link", () => {
  test("G22 diary link — chip on matching rows only, cancel changes nothing, save links reportId, reversal restores stock and keeps diary text", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);
    await startBlankReport(page, "Site X");
    await openSection(page, "sec-materials");

    // Add Cement (matches the sample stock item) and Asphalt (no stock item).
    await page.getByRole("button", { name: "Add Cement", exact: true }).click();
    await page.getByRole("button", { name: "Add Asphalt", exact: true }).click();
    await waitSaved(page);

    const report = (await getReportForDate(page, TODAY_ISO)) as Record<string, any>;
    expect(report).toBeTruthy();
    const reportId = report.id as string;
    const cementMat = report.materials.find((m: any) => m.name === "Cement");
    const asphaltMat = report.materials.find((m: any) => m.name === "Asphalt");
    expect(cementMat).toBeTruthy();
    expect(asphaltMat).toBeTruthy();
    expect(cementMat.stockItemId).toBe(SAMPLE_ITEM);
    expect(asphaltMat.stockItemId).toBeUndefined();

    const cementRow = page.locator("#sec-materials .row-vt").filter({ hasText: "Cement" });
    const asphaltRow = page.locator("#sec-materials .row-vt").filter({ hasText: "Asphalt" });
    await expect(cementRow).toHaveCount(1);
    await expect(asphaltRow).toHaveCount(1);

    // Matching row gets the chip; the unmatched row stays a plain diary note.
    const take = page.getByTestId(`mat-take-${cementMat.id}`);
    await expect(take).toBeVisible();
    await expect(take).toHaveText("Take from stock");
    await expect(asphaltRow.locator('[data-testid^="mat-take-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="mat-take-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid^="mat-stock-status-"]')).toHaveCount(0);

    // Diary save alone never touches stock.
    expect(await tableCount(page, "stockMovements")).toBe(5);
    expect((await cementBalance(page)).onHand).toBe(10);

    // Changing the row's unit to one the stock item does not use hides the chip.
    const unitSelect = cementRow.locator('select[aria-label="Unit"]');
    await unitSelect.selectOption("tonnes");
    await expect(take).toHaveCount(0);
    await unitSelect.selectOption("bags");
    await expect(take).toBeVisible();

    // Set the diary quantity to 10 bags; the chip pre-fills that amount.
    await cementRow.getByRole("button", { name: "Increase by 10" }).click();
    await expect(
      cementRow.getByRole("button", { name: /Quantity 10 bags/ })
    ).toBeVisible();
    await waitSaved(page);

    // Cancel changes nothing: no movement, no balance change, no status.
    await take.click();
    const issue = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issue).toBeVisible();
    await expect(page.getByTestId("move-linked-note")).toContainText(
      "Linked to this diary report"
    );
    await expect(page.getByTestId("move-qty-display")).toHaveText("10 bags");
    await expect(page.getByTestId("move-save")).toHaveText("Save issue · 10 bags");
    await page.getByRole("button", { name: "Close Issue stock" }).click();
    await expect(issue).toBeHidden();
    expect(await tableCount(page, "stockMovements")).toBe(5);
    expect((await cementBalance(page)).onHand).toBe(10);
    await expect(page.locator('[data-testid^="mat-stock-status-"]')).toHaveCount(0);

    // Save the issue: one movement carrying reportId, stock drops to 0.
    await take.click();
    await expect(issue).toBeVisible();
    await page.getByTestId("move-save").click();
    await expect(issue).toBeHidden();
    const movements = await readStore(page, "stockMovements");
    expect(movements).toHaveLength(6);
    const linkedIssue = movements.find(
      (m) => m.type === "issue" && m.reportId === reportId
    )!;
    expect(linkedIssue).toBeTruthy();
    expect(linkedIssue.itemId).toBe(SAMPLE_ITEM);
    expect(linkedIssue.locationId).toBe(SAMPLE_LOC);
    expect(linkedIssue.qty).toBe(10);
    expect(linkedIssue.unit).toBe("bags");
    expect((await cementBalance(page)).onHand).toBe(0);
    await expect(page.getByTestId(`mat-stock-status-${cementMat.id}`)).toHaveText(
      "Issued 10 bags from stock"
    );

    // Reverse the issue from item detail: stock effect is cleared.
    await page.goto(`/#/register/item/${SAMPLE_ITEM}/${SAMPLE_LOC}`);
    await expect(page.getByTestId("item-onhand")).toHaveText("0 bags", {
      timeout: 20_000,
    });
    await page.getByTestId(`ledger-reverse-${linkedIssue.id}`).click();
    const reverse = page.getByRole("dialog", { name: "Reverse movement" });
    await expect(reverse).toBeVisible();
    await page.getByTestId("reverse-chip-entry-mistake").click();
    await page.getByTestId("reverse-save").click();
    await expect(reverse).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    const afterReverse = await readStore(page, "stockMovements");
    const reversal = afterReverse.find((m) => m.type === "reversal")!;
    expect(reversal.reversesId).toBe(linkedIssue.id);
    expect((await cementBalance(page)).onHand).toBe(10);

    // The diary text is untouched: same row, same quantity, status flips.
    await page.goto(`/#/report/${reportId}`);
    await openSection(page, "sec-materials");
    await expect(page.getByTestId(`mat-stock-status-${cementMat.id}`)).toHaveText(
      "Issue reversed — stock restored",
      { timeout: 20_000 }
    );
    await expect(cementRow.getByRole("button", { name: /Quantity 10 bags/ })).toBeVisible();
    await expect(page.getByTestId(`mat-take-${cementMat.id}`)).toBeVisible();
    const afterReport = (await getReportForDate(page, TODAY_ISO)) as Record<string, any>;
    const cementAfter = afterReport.materials.find((m: any) => m.name === "Cement");
    expect(cementAfter).toEqual({
      id: cementMat.id,
      name: "Cement",
      qty: 10,
      unit: "bags",
      stockItemId: SAMPLE_ITEM,
    });
    expect(afterReport.materials.find((m: any) => m.name === "Asphalt")).toEqual(
      asphaltMat
    );
  });

  test("G22 quality — unit tests, no ledger writes in the diary, axe light/dark, 56 px chip", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/stock-link.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );

    const diarySrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "diary", "DiaryScreen.tsx"),
      "utf8"
    );
    const linkSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "diary", "stockLink.ts"),
      "utf8"
    );
    const sheetSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "register", "MovementSheet.tsx"),
      "utf8"
    );

    // The diary never writes to the stock ledger; saving an Issue sheet does.
    expect(diarySrc).not.toMatch(
      /recordMovement|recordTransfer|reverseMovement|undoUnsyncedMovement|postCount|startCount|cancelCount|createItem|createLocation/
    );
    expect(diarySrc).not.toMatch(/db\.stock(?:Movements|Balances|Counts|Items|Levels|Locations)\.(?:put|add|bulkPut|bulkAdd|delete|update|clear)/);
    expect(diarySrc).not.toMatch(/stockMovements\.(?:put|add|bulkPut|bulkAdd|delete|update)/);
    expect(linkSrc).not.toMatch(/dexie|indexedDB|from "\.\.\/db/);
    expect(sheetSrc).toMatch(/recordMovement\(\{[\s\S]*?reportId,/);
    expect(sheetSrc).toMatch(/initialQty/);

    await activateDb(page);
    await startBlankReport(page, "Site X");
    await openSection(page, "sec-materials");
    await page.getByRole("button", { name: "Add Cement", exact: true }).click();
    await waitSaved(page);

    const take = page.locator('#sec-materials [data-testid^="mat-take-"]');
    await expect(take).toBeVisible();
    const box = await take.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(56);
    expect(box!.width).toBeGreaterThanOrEqual(56);

    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");
    // Scan from the top: when the page is scrolled, the sticky report bar
    // sits over the date nav buttons (normal sticky-header overlap).
    await page.evaluate(() => window.scrollTo(0, 0));
    await scan(page, "diary materials with Take from stock chip (light)");

    await take.click();
    const issue = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issue).toBeVisible();
    await expect(page.getByTestId("move-linked-note")).toBeVisible();
    await scan(page, "linked issue sheet (light)");

    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "linked issue sheet (dark)");

    await page.keyboard.press("Escape");
    await expect(issue).toBeHidden();
    await page.evaluate(() => window.scrollTo(0, 0));
    await scan(page, "diary materials with Take from stock chip (dark)");
    await page.emulateMedia({ colorScheme: "light" });
  });
});
