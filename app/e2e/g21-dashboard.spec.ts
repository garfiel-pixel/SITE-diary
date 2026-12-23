import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, tableCount, TODAY_ISO } from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `overview-card-${SAMPLE_ITEM}-${SAMPLE_LOC}`;
const EMPTY_ORDER =
  "Nothing to order — all items are above their reorder level.";
const SAMPLE_ORDER =
  "Nothing to order — sample stock is left out of the order list.";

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

/** Update every posted count row in place (test-only fixture tweak). */
async function patchPostedCounts(
  page: Page,
  patch: { date?: string; postedAt?: number }
): Promise<void> {
  await page.evaluate(async (p) => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("pavecon-site-diary");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("stockCounts", "readwrite");
        const store = tx.objectStore("stockCounts");
        const all = store.getAll();
        all.onsuccess = () => {
          for (const c of all.result as Record<string, any>[]) {
            if (c.status !== "posted") continue;
            if (p.date !== undefined) c.date = p.date;
            if (p.postedAt !== undefined) c.postedAt = p.postedAt;
            store.put(c);
          }
        };
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  }, patch);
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
    console.log(`G21 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G21 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

/** Short date the same way register/format.ts prints it ("21 Dec"). */
function shortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-JM", { day: "numeric", month: "short" }).format(
    new Date(y!, m! - 1, d!)
  );
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

test.describe("G21 — dashboard and order list", () => {
  test("G21 dashboard — snippets, live update, order list copy/share, 14-day window, out state", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await activateDb(page);

    // Home → Overview.
    await page.goto("/#/");
    await expect(page.getByTestId("home-overview")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("home-overview").click();
    await expect(page).toHaveURL(/#\/overview$/);
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await waitRegisterSeed(page);

    // First run: the sample register shows as a badged Low snippet with the
    // exact sentence, tone pill (text + icon) and a last-movement line.
    const sampleCard = page.getByTestId(SAMPLE_CARD);
    await expect(sampleCard).toBeVisible({ timeout: 20_000 });
    await expect(sampleCard).toHaveAttribute("data-tone", "low");
    await expect(sampleCard).toContainText(
      "Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags."
    );
    const tone = sampleCard.getByTestId("overview-tone");
    await expect(tone).toHaveAttribute("data-tone", "low");
    await expect(tone).toContainText("Low");
    await expect(tone.locator("svg")).toHaveCount(1);
    await expect(sampleCard.getByTestId("overview-sample-badge")).toHaveText("Sample");
    await expect(sampleCard).toContainText("Last movement:");
    await expect(page.getByTestId("overview-sample-note")).toContainText(
      "Sample stock is badged SAMPLE and left out of the order list."
    );

    // Sample stock never enters the order list.
    const orderText = page.getByTestId("overview-order-text");
    await expect(orderText).toHaveText(SAMPLE_ORDER);

    // Today: the sample diary is yesterday, so today starts empty.
    const today = page.getByTestId("overview-today");
    await expect(today).toContainText("No diaries today");
    await page.getByTestId("overview-new-diary").click();
    const newSheet = page.getByRole("dialog", { name: "New report" });
    await expect(newSheet).toBeVisible();
    await page.getByTestId("new-report-site").fill("Site X");
    await page.getByTestId("new-report-start").click();
    await expect(newSheet).toBeHidden();
    await expect(page).toHaveURL(/#\/report\//);
    await page.goto("/#/overview");
    await expect(page.getByTestId("overview-today")).toContainText("1 diary today", {
      timeout: 20_000,
    });
    await expect(page.getByTestId("overview-today")).toContainText("Site X · day shift");

    // Real stock: add Yard + Blocks (20 pcs, reorder 50, order up to 100).
    await page.goto("/#/register");
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("register-add-location").click();
    const locSheet = page.getByRole("dialog", { name: "Add location" });
    await expect(locSheet).toBeVisible();
    await page.getByTestId("add-location-name").fill("Yard");
    await page.getByTestId("add-location-kind-yard").click();
    await page.getByTestId("add-location-save").click();
    await expect(locSheet).toBeHidden();
    await expect
      .poll(async () =>
        (await readStore(page, "stockLocations")).some((l) => l.name === "Yard")
      )
      .toBe(true);
    const yard = (await readStore(page, "stockLocations")).find(
      (l) => l.name === "Yard"
    )!;
    await page.getByTestId("register-add-item").click();
    const itemSheet = page.getByRole("dialog", { name: "Add item" });
    await expect(itemSheet).toBeVisible();
    await page.getByTestId("add-item-name").fill("Blocks");
    await page.getByTestId("add-item-unit").selectOption("pcs");
    await page.getByTestId(`add-item-loc-${yard.id}`).click();
    await page.getByTestId("add-item-opening").fill("20");
    await page.getByTestId("add-item-reorder").fill("50");
    await page.getByTestId("add-item-target").fill("100");
    await page.getByTestId("add-item-save").click();
    await expect(itemSheet).toBeHidden();
    await expect
      .poll(async () => (await readStore(page, "stockItems")).some((i) => i.name === "Blocks"))
      .toBe(true);
    const blocks = (await readStore(page, "stockItems")).find((i) => i.name === "Blocks")!;

    // Overview: real Low card ranked ahead of the sample card; order list has
    // the real item grouped by location.
    await page.goto("/#/overview");
    const blocksCard = page.getByTestId(`overview-card-${blocks.id}-${yard.id}`);
    await expect(blocksCard).toBeVisible({ timeout: 20_000 });
    await expect(blocksCard).toHaveAttribute("data-tone", "low");
    await expect(blocksCard).toContainText(
      "Blocks · Yard — 20 pcs left, below reorder level 50. Order about 80 pcs."
    );
    await expect(blocksCard.getByTestId("overview-sample-badge")).toHaveCount(0);
    const rank = await page.evaluate(
      (sel) => {
        const a = document.querySelector(sel[0]!);
        const b = document.querySelector(sel[1]!);
        return a && b ? a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING : 0;
      },
      [`[data-testid="overview-card-${blocks.id}-${yard.id}"]`, `[data-testid="${SAMPLE_CARD}"]`]
    );
    expect(rank).toBeTruthy();
    const expectedOrder = `ORDER LIST — ${shortDate(TODAY_ISO)}\nYard\n• Blocks × 80 pcs (20 on hand, reorder at 50)`;
    await expect(orderText).toHaveText(expectedOrder);

    // Copy order list → clipboard equals the text, button says Copied.
    const copyBtn = page.getByTestId("overview-copy-order");
    await copyBtn.click();
    await expect(copyBtn).toHaveText("Copied");
    // The OS clipboard may normalise newlines to CRLF (Windows).
    const clip = (await page.evaluate(() => navigator.clipboard.readText())).replace(
      /\r\n/g,
      "\n"
    );
    expect(clip).toBe(expectedOrder);
    await expect(copyBtn).toHaveText("Copy order list", { timeout: 5_000 });

    // Share falls back to copying when the browser has no Web Share sheet.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    });
    await page.getByTestId("overview-share-order").click();
    await expect(copyBtn).toHaveText("Copied");
    expect(
      (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n")
    ).toBe(expectedOrder);

    // Live update: post a count from the Overview quick action (no reload).
    await page.getByTestId("overview-count-stock").click();
    const countSheet = page.getByRole("dialog", { name: "Stock count" });
    await expect(countSheet).toBeVisible();
    await expect(page.getByTestId(`count-expected-${blocks.id}`)).toHaveText(
      "System expected 20 pcs"
    );
    await page.getByTestId(`count-input-${blocks.id}`).fill("55");
    await page.getByTestId(`count-reason-${blocks.id}-counting_error`).click();
    await page.getByTestId("count-post").click();
    await expect(countSheet).toBeHidden();
    await expect(blocksCard).toHaveAttribute("data-tone", "variance");
    await expect(blocksCard).toContainText(
      `Blocks · Yard — count on ${shortDate(TODAY_ISO)} found 35 pcs over (counting error).`
    );
    await expect(blocksCard.getByTestId("overview-tone")).toContainText("Variance");
    await expect(orderText).toHaveText(SAMPLE_ORDER);
    await expect(page.getByTestId("overview-variance-kpi")).toContainText("+35 pcs");
    await expect(page.getByTestId("overview-variance-kpi")).toContainText(
      "1 posted count · counting error"
    );

    // 14-day window is by postedAt: an old physical date still surfaces and
    // the sentence prints the physical date.
    const oldIso = isoDaysAgo(20);
    await patchPostedCounts(page, { date: oldIso });
    await page.reload();
    await expect(page.getByTestId(`overview-card-${blocks.id}-${yard.id}`)).toHaveAttribute(
      "data-tone",
      "variance",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId(`overview-card-${blocks.id}-${yard.id}`)).toContainText(
      `count on ${shortDate(oldIso)} found 35 pcs over (counting error).`
    );

    // Posted 15 days ago: outside the 14-day card window → OK location line,
    // but still inside the 30-day variance KPI.
    await patchPostedCounts(page, { postedAt: Date.now() - 15 * DAY_MS });
    await page.reload();
    const ok = page.getByTestId(`overview-ok-${yard.id}`);
    await expect(ok).toBeVisible({ timeout: 20_000 });
    await expect(ok).toContainText(
      "All stocked at Yard. No count variance posted in the last 14 days."
    );
    await expect(page.getByTestId(`overview-card-${blocks.id}-${yard.id}`)).toHaveCount(0);
    await expect(page.getByTestId("overview-variance-kpi")).toContainText("+35 pcs");
    await expect(page.getByTestId("overview-last-count")).toContainText("Last count: Yard");

    // Posted 31 days ago: outside both windows.
    await patchPostedCounts(page, { postedAt: Date.now() - 31 * DAY_MS });
    await page.reload();
    await expect(page.getByTestId("overview-variance-kpi")).toContainText(
      "No count variance posted.",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("overview-last-count")).toContainText("1 variance");

    // Out of stock: issue all 55 pcs at Yard → exact Out sentence + order line.
    await page.goto("/#/register");
    await expect(
      page.getByTestId(`register-item-${blocks.id}-${yard.id}`)
    ).toBeVisible({ timeout: 20_000 });
    await page.getByTestId(`register-issue-${blocks.id}-${yard.id}`).click();
    const issue = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issue).toBeVisible();
    await page.getByTestId("move-qty-other").click();
    await page.getByTestId("move-key-5").click();
    await page.getByTestId("move-key-5").click();
    await expect(page.getByTestId("move-qty-display")).toHaveText("55 pcs");
    await page.getByTestId("move-save").click();
    await expect(issue).toBeHidden();
    await page.goto("/#/overview");
    await expect(page.getByTestId(`overview-card-${blocks.id}-${yard.id}`)).toHaveAttribute(
      "data-tone",
      "out",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId(`overview-card-${blocks.id}-${yard.id}`)).toContainText(
      "Blocks · Yard — out of stock. Order about 100 pcs now."
    );
    await expect(orderText).toHaveText(
      `ORDER LIST — ${shortDate(TODAY_ISO)}\nYard\n• Blocks × 100 pcs (out of stock)`
    );
    await expect(page.getByTestId("overview-attention")).toBeVisible();
  });

  test("G21 dashboard — empty and offline states", async ({ page }) => {
    test.setTimeout(120_000);
    await activateDb(page);

    // Delete the sample register so nothing is tracked.
    await page.goto("/#/register");
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toBeVisible({ timeout: 20_000 });
    await waitRegisterSeed(page);
    await page.getByTestId("register-delete-sample").click();
    await page.getByTestId("register-delete-sample-confirm").click();
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toHaveCount(0);

    await page.goto("/#/overview");
    const empty = page.getByTestId("overview-empty");
    await expect(empty).toBeVisible({ timeout: 20_000 });
    await expect(empty).toContainText("No stock tracked yet — add cement at Site X.");
    await expect(page.getByTestId("overview-order-text")).toHaveText(EMPTY_ORDER);
    await expect(page.getByTestId("overview-today")).toContainText("No diaries today");
    await expect(page.getByTestId("overview-variance-kpi")).toContainText(
      "No count variance posted."
    );
    await expect(page.getByTestId("overview-attention")).toHaveCount(0);

    // The empty state's button opens the register.
    await page.getByTestId("overview-empty-register").click();
    await expect(page).toHaveURL(/#\/register$/);

    // Offline: the overview still renders from this phone's data.
    await page.goto("/#/overview");
    await expect(page.getByTestId("overview-empty")).toBeVisible({ timeout: 20_000 });
    await page.context().setOffline(true);
    await expect(page.getByTestId("offline-banner")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByTestId("overview-order-text")).toHaveText(EMPTY_ORDER);
    await page.getByTestId("overview-back").click();
    await expect(page).toHaveURL(/#\/$/);
    await page.context().setOffline(false);
  });

  test("G21 quality — unit tests, anti-slop static checks, axe light/dark, 56 px targets, no layout shift", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Snapshot tests run in the same Node runtime as the gate.
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/selectors.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );

    const overviewSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "dashboard", "Overview.tsx"),
      "utf8"
    );
    const selectorsSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "register", "selectors.ts"),
      "utf8"
    );

    // No hard-coded colours, gradients, glass blur, motion or new fonts.
    for (const [name, src] of [
      ["Overview.tsx", overviewSrc],
      ["selectors.ts", selectorsSrc],
    ] as const) {
      expect(src, `${name} hard-coded colour`).not.toMatch(
        /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/
      );
      expect(src, `${name} gradient/glass`).not.toMatch(
        /gradient\(|backdrop-filter|backdropFilter|\bblur\(/
      );
      expect(src, `${name} motion`).not.toMatch(
        /\banimation\s*:|\btransition\s*:|@keyframes/
      );
      expect(src, `${name} font`).not.toMatch(/font-family\s*:|@font-face|fonts\.googleapis/);
    }
    // The <pre> only resets to the inherited font.
    expect(overviewSrc).not.toMatch(/fontFamily:\s*"(?!inherit)/);

    // One selector module: Overview imports the selectors and never formats
    // stock wording or computes balances itself.
    expect(overviewSrc).toMatch(/from "\.\.\/register\/selectors"/);
    expect(overviewSrc).not.toMatch(/stockStatus\(|computeOnHand\(|orderSuggestion\b/);
    expect(overviewSrc).not.toMatch(/below reorder level|out of stock\. Order about|All stocked at/);
    const srcDir = path.resolve(process.cwd(), "src");
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        return e.isDirectory() ? walk(full) : [full];
      });
    const templateOwners = walk(srcDir)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith("selectors.ts"))
      .filter((f) => {
        const s = fs.readFileSync(f, "utf8");
        return /below reorder level|out of stock\. Order about|All stocked at /.test(s);
      })
      .map((f) => path.relative(srcDir, f));
    expect(templateOwners).toEqual([]);

    // Anti-slop: the screen is a ranked list of rows, not a wall of cards
    // (one bordered list surface); the one accent primary button is checked
    // at runtime below.
    expect(overviewSrc).not.toMatch(/grid-cols-2|grid-cols-3|grid-cols-4/);

    await activateDb(page);
    await page.goto("/#/overview");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // No layout shift after the overview has rendered.
    const cls = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let total = 0;
          try {
            const obs = new PerformanceObserver((list) => {
              for (const entry of list.getEntries() as unknown as {
                value: number;
                hadRecentInput: boolean;
              }[]) {
                if (!entry.hadRecentInput) total += entry.value;
              }
            });
            obs.observe({ type: "layout-shift", buffered: true });
          } catch {
            /* layout-shift unsupported: nothing to add */
          }
          setTimeout(() => resolve(total), 600);
        })
    );
    console.log(`G21 layout shift (CLS) = ${cls}`);
    expect(cls).toBeLessThan(0.01);

    await scan(page, "overview (light)");
    await expect(page.getByTestId("overview-tone").first().locator("svg")).toHaveCount(1);

    // 56 px primary; every visible button in main at least 48 px; one accent.
    const copyBox = await page.getByTestId("overview-copy-order").boundingBox();
    expect(copyBox!.height).toBeGreaterThanOrEqual(56);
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

    // Dark theme scan.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "overview (dark)");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // Count sheet opened from Overview.
    await page.getByTestId("overview-count-stock").click();
    const count = page.getByRole("dialog", { name: "Stock count" });
    await expect(count).toBeVisible();
    await expect(page.getByTestId(`count-expected-${SAMPLE_ITEM}`)).toHaveText(
      "System expected 10 bags"
    );
    await scan(page, "count sheet from overview (light)");
    await page.keyboard.press("Escape");
    await expect(count).toBeHidden();
  });
});
