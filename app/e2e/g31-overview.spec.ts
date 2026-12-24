import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import path from "node:path";
import { activateDb, tableCount } from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `overview-card-${SAMPLE_ITEM}-${SAMPLE_LOC}`;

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
    console.log(`G31 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G31 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

test.describe("G31 — overview design", () => {
  test("G31 overview — KPI band, attention rows, order card, quick action tiles, live update, axe light and dark", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Static guardrails for the redesigned screen.
    const overviewSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "dashboard", "Overview.tsx"),
      "utf8"
    );
    expect(overviewSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
    expect(overviewSrc).not.toMatch(/gradient\(|backdrop-filter|backdropFilter|\bblur\(/);
    expect(overviewSrc).not.toMatch(/\banimation\s*:|\btransition\s*:|@keyframes/);
    expect(overviewSrc).not.toMatch(/grid-cols-2|grid-cols-3|grid-cols-4/);
    expect(overviewSrc).toMatch(/data-testid="overview-kpis"/);
    expect(overviewSrc).toMatch(/data-testid="overview-quick"/);

    await activateDb(page);
    await waitRegisterSeed(page);
    await page.goto("/#/overview");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // At-a-glance band: seeded sample register = 1 attention, 0 to order, 0 diaries.
    const kpis = page.getByTestId("overview-kpis");
    await expect(kpis).toBeVisible();
    await expect(page.getByTestId("overview-kpi-attention")).toHaveText("1");
    await expect(page.getByTestId("overview-kpi-order")).toHaveText("0");
    await expect(page.getByTestId("overview-kpi-diaries")).toHaveText("0");
    const kpiText = (await kpis.textContent()) ?? "";
    expect(kpiText).toContain("needs attention");
    expect(kpiText).toContain("lines to order");
    expect(kpiText).toContain("diaries today");
    // The band sits above the attention list.
    const bandTop = (await kpis.boundingBox())!.y;
    const listTop = (await page.getByTestId("overview-attention").boundingBox())!.y;
    expect(bandTop).toBeLessThan(listTop);

    // Order list: text and both buttons live in one card.
    const sameCard = await page.evaluate(() => {
      const pre = document.querySelector('[data-testid="overview-order-text"]');
      const copy = document.querySelector('[data-testid="overview-copy-order"]');
      const share = document.querySelector('[data-testid="overview-share-order"]');
      const card = pre?.parentElement ?? null;
      return !!(card && copy && share && card.contains(copy) && card.contains(share));
    });
    expect(sameCard).toBe(true);

    // Quick action tiles: 2 per row at 400 px, 56 px tall, inside the viewport.
    const tiles = [
      "overview-new-diary",
      "overview-log-stock",
      "overview-count-stock",
      "overview-variance",
      "overview-assistant",
    ];
    const boxes: { id: string; x: number; y: number; w: number; h: number }[] = [];
    for (const id of tiles) {
      const el = page.getByTestId(id);
      await expect(el).toBeVisible();
      const b = (await el.boundingBox())!;
      expect(b.height, `${id} height`).toBeGreaterThanOrEqual(56);
      expect(b.width, `${id} width`).toBeGreaterThanOrEqual(48);
      boxes.push({ id, x: b.x, y: b.y, w: b.width, h: b.height });
    }
    const sameRow = (a: number, b: number) => Math.abs(boxes[a]!.y - boxes[b]!.y) <= 2;
    expect(sameRow(0, 1), "New diary and Log stock share a row").toBe(true);
    expect(sameRow(2, 3), "Count stock and Variance report share a row").toBe(true);
    expect(boxes[2]!.y).toBeGreaterThan(boxes[0]!.y + 10);
    expect(boxes[4]!.y).toBeGreaterThan(boxes[2]!.y + 10);
    for (const b of boxes) {
      expect(b.x + b.w, `${b.id} right edge`).toBeLessThanOrEqual(400);
    }
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow, "no horizontal overflow at 400 px").toBeLessThanOrEqual(1);

    // One accent button in main, and it is Copy order list.
    const accentIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>("main button"))
        .filter((b) => (b.getAttribute("style") ?? "").includes("var(--accent)"))
        .map((b) => b.getAttribute("data-testid"))
    );
    expect(accentIds).toEqual(["overview-copy-order"]);

    await scan(page, "overview redesign (light)");

    // Dark theme.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "overview redesign (dark)");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // Live update through the quick action: a new diary raises the band count.
    await page.getByTestId("overview-new-diary").click();
    const newSheet = page.getByRole("dialog", { name: "New report" });
    await expect(newSheet).toBeVisible();
    await page.getByTestId("new-report-site").fill("Site X");
    await page.getByTestId("new-report-start").click();
    await expect(newSheet).toBeHidden();
    await expect(page).toHaveURL(/#\/report\//);
    await page.goto("/#/overview");
    await expect(page.getByTestId("overview-kpi-diaries")).toHaveText("1", {
      timeout: 20_000,
    });
    await expect(page.getByTestId("overview-kpi-attention")).toHaveText("1");
    await expect(page.getByTestId("overview-kpi-order")).toHaveText("0");
    await expect(page.getByTestId("overview-kpis")).toContainText("diary today");
  });

  test("G31 overview — empty register keeps the band at zero and the empty state readable", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await activateDb(page);
    await waitRegisterSeed(page);
    await page.goto("/#/register");
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("register-delete-sample").click();
    await page.getByTestId("register-delete-sample-confirm").click();
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toHaveCount(0);

    await page.goto("/#/overview");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId("overview-empty")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("overview-kpi-attention")).toHaveText("0");
    await expect(page.getByTestId("overview-kpi-order")).toHaveText("0");
    await expect(page.getByTestId("overview-kpi-diaries")).toHaveText("0");
    await expect(page.getByTestId("overview-attention")).toHaveCount(0);
    await scan(page, "overview empty (light)");
  });
});
