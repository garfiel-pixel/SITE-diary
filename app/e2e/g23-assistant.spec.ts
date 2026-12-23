import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, getReports, tableCount, TODAY_ISO } from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `overview-card-${SAMPLE_ITEM}-${SAMPLE_LOC}`;

const SAMPLE_BRIEFING =
  "Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags.";
const SAMPLE_ORDER = "Nothing to order — sample stock is left out of the order list.";
const NO_VARIANCE = "No count variance posted in the last 30 days.";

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
    console.log(`G23 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G23 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

/** Short date the same way register/format.ts prints it ("23 Dec"). */
function shortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-JM", { day: "numeric", month: "short" }).format(
    new Date(y!, m! - 1, d!)
  );
}

test.describe("G23 — rules assistant", () => {
  test("G23 rules assistant — exact L0 answers from Register, Diary and Overview, live update, offline, keyboard", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);
    await waitRegisterSeed(page);
    await page.emulateMedia({ colorScheme: "light" });

    // ---- Entry point in the Diary (report bar of the seeded sample report,
    // dated yesterday so today has no diaries and the briefing is just stock) ----
    const sampleReport = (await getReports(page)).find(
      (r) => (r as { isSample?: boolean }).isSample
    ) as Record<string, any>;
    expect(sampleReport).toBeTruthy();
    await page.goto(`/#/report/${sampleReport.id}`);
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });
    const diaryOpen = page.getByTestId("diary-assistant");
    await expect(diaryOpen).toBeVisible({ timeout: 20_000 });
    await diaryOpen.click();
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-mode")).toHaveText("Rules · offline");
    await expect(page.getByTestId("assistant-action-briefing")).toHaveText("Today’s briefing");
    await expect(page.getByTestId("assistant-action-order")).toHaveText("What to order?");
    await expect(page.getByTestId("assistant-action-variance")).toHaveText("Explain variance");
    await expect(page.getByTestId("assistant-hint")).toBeVisible();
    await expect(page.getByTestId("assistant-note")).toHaveText(
      "Built from live numbers, not generated guesses."
    );
    await expect(page.getByTestId("assistant-answer")).toHaveCount(0);

    // Briefing = the exact dashboard briefing sentence.
    await page.getByTestId("assistant-action-briefing").click();
    const answer = page.getByTestId("assistant-answer");
    await expect(answer).toHaveAttribute("data-action", "briefing");
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_BRIEFING);
    await expect(page.getByTestId("assistant-action-briefing")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await expect(page.getByTestId("assistant-action-order")).toHaveAttribute(
      "aria-pressed",
      "false"
    );

    // What to order = the exact order list text (sample excluded).
    await page.getByTestId("assistant-action-order").click();
    await expect(answer).toHaveAttribute("data-action", "order");
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_ORDER);

    // Explain variance = the exact 30-day variance wording.
    await page.getByTestId("assistant-action-variance").click();
    await expect(answer).toHaveAttribute("data-action", "variance");
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(NO_VARIANCE);

    // Escape closes and focus returns to the opener.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("diary-assistant");

    // ---- Entry point in Register ----
    await page.goto("/#/register");
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("register-assistant").click();
    await expect(dialog).toBeVisible();
    await page.getByTestId("assistant-action-order").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_ORDER);
    await page.getByRole("button", { name: "Close Assistant" }).click();
    await expect(dialog).toBeHidden();

    // ---- Entry point in Overview ----
    await page.goto("/#/overview");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("overview-assistant").click();
    await expect(dialog).toBeVisible();
    await page.getByTestId("assistant-action-briefing").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_BRIEFING);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // ---- Live update: add real stock (Yard + Blocks), post a count ----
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
    const yard = (await readStore(page, "stockLocations")).find((l) => l.name === "Yard")!;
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

    await page.goto("/#/overview");
    const blocksCard = page.getByTestId(`overview-card-${blocks.id}-${yard.id}`);
    await expect(blocksCard).toBeVisible({ timeout: 20_000 });
    await expect(blocksCard).toContainText(
      "Blocks · Yard — 20 pcs left, below reorder level 50. Order about 80 pcs."
    );

    await page.getByTestId("overview-assistant").click();
    await expect(dialog).toBeVisible();
    await page.getByTestId("assistant-action-order").click();
    const orderText = `ORDER LIST — ${shortDate(TODAY_ISO)}\nYard\n• Blocks × 80 pcs (20 on hand, reorder at 50)`;
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(orderText);
    // The order answer is character-for-character the Overview order list.
    const overviewOrder = await page.getByTestId("overview-order-text").textContent();
    expect(await page.getByTestId("assistant-answer-text").textContent()).toBe(overviewOrder);
    await page.getByTestId("assistant-action-briefing").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(
      "Blocks · Yard — 20 pcs left, below reorder level 50. Order about 80 pcs. " +
        SAMPLE_BRIEFING
    );
    await page.getByTestId("assistant-action-variance").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(NO_VARIANCE);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Post a count from Overview: Blocks counted 55 → +35 pcs over.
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
    await expect(page.getByTestId("overview-variance-kpi")).toContainText("+35 pcs");

    // ---- Offline: the same three answers, with network disabled ----
    await page.context().setOffline(true);
    await expect(page.getByTestId("offline-banner")).toBeVisible();
    await page.getByTestId("overview-assistant").click();
    await expect(dialog).toBeVisible();

    // No long task while the sheet answers each action.
    await page.evaluate(() => {
      const w = window as unknown as { __g23Long: number[]; __g23Obs?: PerformanceObserver };
      w.__g23Long = [];
      try {
        const obs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) w.__g23Long.push(e.duration);
        });
        obs.observe({ entryTypes: ["longtask"] });
        w.__g23Obs = obs;
      } catch {
        /* longtask unsupported: nothing recorded */
      }
    });
    await page.getByTestId("assistant-action-briefing").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(
      SAMPLE_BRIEFING +
        ` Blocks · Yard — count on ${shortDate(TODAY_ISO)} found 35 pcs over (counting error).`
    );
    await page.getByTestId("assistant-action-order").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_ORDER);
    await page.getByTestId("assistant-action-variance").click();
    const varianceText =
      "Count variance over the last 30 days: +35 pcs — 1 posted count · counting error. " +
      `Last count: Yard · ${shortDate(TODAY_ISO)} · 1 variance.`;
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(varianceText);
    await expect(page.getByTestId("assistant-answer")).toHaveAttribute(
      "data-action",
      "variance"
    );
    const longTasks = await page.evaluate(() => {
      const w = window as unknown as { __g23Long: number[]; __g23Obs?: PerformanceObserver };
      w.__g23Obs?.disconnect();
      return w.__g23Long;
    });
    console.log(`G23 long tasks during three answers: ${JSON.stringify(longTasks)}`);
    expect(longTasks, "no long task while answering").toEqual([]);

    // The variance answer matches what Overview shows, word for word.
    await expect(page.getByTestId("overview-variance-kpi")).toContainText("+35 pcs");
    await expect(page.getByTestId("overview-variance-kpi")).toContainText(
      "1 posted count · counting error"
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.context().setOffline(false);
  });

  test("G23 quality — unit tests, static checks, no model API in the rules build, axe light/dark, keyboard and screen reader, 56 px targets", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Snapshot tests run in the same Node runtime as the gate.
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/assistant.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );

    const root = process.cwd();
    const srcDir = path.resolve(root, "src");
    const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        return e.isDirectory() ? walk(full) : [full];
      });

    const sheetSrc = read("src/assistant/AssistantSheet.tsx");
    const routerSrc = read("src/assistant/router.ts");
    const selectorsSrc = read("src/register/selectors.ts");
    const overviewSrc = read("src/dashboard/Overview.tsx");

    // No hard-coded colours, gradients, glass blur, motion or new fonts.
    for (const [name, src] of [
      ["AssistantSheet.tsx", sheetSrc],
      ["router.ts", routerSrc],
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
    expect(sheetSrc).not.toMatch(/fontFamily:\s*"(?!inherit)/);

    // One selector module: the sheet reads the snapshot, never formats stock
    // wording or computes balances itself.
    expect(sheetSrc).toMatch(/from "\.\.\/register\/selectors"/);
    expect(sheetSrc).not.toMatch(/stockStatus\(|computeOnHand\(|orderSuggestion\b/);
    expect(sheetSrc).not.toMatch(/below reorder level|out of stock\. Order about|All stocked at/);
    expect(routerSrc).toMatch(/from "\.\.\/register\/selectors\.ts"/);
    expect(routerSrc).not.toMatch(/below reorder level|out of stock\. Order about|All stocked at/);
    const templateOwners = walk(srcDir)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith("selectors.ts"))
      .filter((f) => {
        const s = fs.readFileSync(f, "utf8");
        return /below reorder level|out of stock\. Order about|All stocked at /.test(s);
      })
      .map((f) => path.relative(srcDir, f));
    expect(templateOwners).toEqual([]);

    // Model API only in the lazy adapter (A2): no other source file, no
    // static import, nothing in the initial bundle or the precache.
    const modelApi = /LanguageModel|languageModel|responseConstraint/;
    const srcOffenders = walk(srcDir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => modelApi.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(srcDir, f).replace(/\\/g, "/"));
    expect(srcOffenders).toEqual(["assistant/model.ts"]);
    const staticImporters = walk(srcDir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => /from\s+["'][^"']*\/model(?:\.ts)?["']/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(srcDir, f));
    expect(staticImporters).toEqual([]);
    expect(sheetSrc).not.toMatch(/from\s+["']\.\/model["']/);
    const assetsDir = path.resolve(root, "dist", "assets");
    const jsAssets = fs
      .readdirSync(assetsDir)
      .filter((f) => f.endsWith(".js"));
    const indexAssets = jsAssets.filter((f) => /^index-.*\.js$/.test(f));
    expect(indexAssets.length).toBe(1);
    const modelAssets = jsAssets.filter((f) => /^assistant-model-.*\.js$/.test(f));
    expect(modelAssets.length).toBe(1);
    expect(
      modelApi.test(fs.readFileSync(path.join(assetsDir, indexAssets[0]!), "utf8"))
    ).toBe(false);
    expect(
      modelApi.test(fs.readFileSync(path.join(assetsDir, modelAssets[0]!), "utf8"))
    ).toBe(true);
    const swSrc = read("dist/sw.js");
    expect(swSrc).not.toMatch(/assistant-model/);

    // No network or writes in the assistant module (the sheet writes only
    // through recordMovement on Confirm; the adapter never writes).
    const assistantDir = path.join(srcDir, "assistant");
    for (const f of walk(assistantDir)) {
      const s = fs.readFileSync(f, "utf8");
      expect(s, `${path.basename(f)} network`).not.toMatch(
        /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/
      );
      expect(s, `${path.basename(f)} writes`).not.toMatch(
        /\.(put|add|bulkPut|bulkAdd|delete|update|clear)\(/
      );
    }

    // Flag on as "rules" by default; runtime override exists; every entry
    // point is gated by the flag helper.
    const configSrc = read("src/config.ts");
    expect(configSrc).toMatch(/assistant:\s*"rules"\s+as\s+AssistantMode/);
    expect(configSrc).toMatch(/export function assistantEnabled/);
    expect(configSrc).toMatch(/export function assistantMode\(\): AssistantMode/);
    for (const rel of [
      "src/register/RegisterHome.tsx",
      "src/dashboard/Overview.tsx",
      "src/diary/DiaryScreen.tsx",
    ]) {
      const s = read(rel);
      expect(s, `${rel} flag`).toMatch(/assistantEnabled\(\)/);
      expect(s, `${rel} sheet`).toMatch(/<AssistantSheet\b/);
    }
    // No second wording of the variance KPI outside the selector.
    expect(overviewSrc).toMatch(/describeVariance\(/);
    expect(overviewSrc).not.toMatch(/Posted counts from the last 30 days\./);
    expect(selectorsSrc).toMatch(/export function describeVariance/);

    // ---- Runtime: accessible sheet, keyboard, targets, light + dark ----
    await activateDb(page);
    await page.goto("/#/overview");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    const opener = page.getByTestId("overview-assistant");
    await expect(opener).toBeVisible();
    const openerBox = await opener.boundingBox();
    expect(openerBox!.height).toBeGreaterThanOrEqual(48);

    // Keyboard only: open with Enter, Tab to the actions, Enter to answer.
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();
    // SheetWrap focuses the Close button first; Tab moves into the actions.
    await page.keyboard.press("Tab");
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("assistant-action-briefing");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_BRIEFING);
    await expect(page.getByTestId("assistant-action-briefing")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await page.keyboard.press("Tab");
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("assistant-action-order");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_ORDER);
    await expect(page.getByTestId("assistant-answer")).toHaveAttribute("role", "status");
    await expect(page.getByTestId("assistant-answer")).toHaveAttribute("aria-live", "polite");

    // Targets: every button in the dialog at least 48 px; actions 56 px tall.
    const small = await page.evaluate(() => {
      const out: { text: string; h: number; w: number }[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("[role=dialog] button"))) {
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
    for (const id of ["briefing", "order", "variance"]) {
      const box = await page.getByTestId(`assistant-action-${id}`).boundingBox();
      expect(box!.height, `assistant-action-${id} height`).toBeGreaterThanOrEqual(56);
      expect(box!.width, `assistant-action-${id} width`).toBeGreaterThanOrEqual(48);
    }

    await scan(page, "assistant sheet (light)");

    // Dark theme scan with an answer shown.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await page.getByTestId("assistant-action-variance").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(NO_VARIANCE);
    await scan(page, "assistant sheet (dark)");

    // Escape closes and returns focus to the opener.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("overview-assistant");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");
  });
});
