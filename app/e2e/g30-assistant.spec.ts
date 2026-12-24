import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import { activateDb, tableCount } from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `overview-card-${SAMPLE_ITEM}-${SAMPLE_LOC}`;

const SAMPLE_BRIEFING =
  "Cement · Site X — 10 bags left, below reorder level 15. Order about 30 bags.";
const SAMPLE_ORDER = "Nothing to order — sample stock is left out of the order list.";
const NO_VARIANCE = "No count variance posted in the last 30 days.";
const NO_DIARIES = "No diaries today. Start a new report to log today's work.";

const ASK_EXAMPLES = [
  "What is low at Site X?",
  "What should I order?",
  "What did we do today?",
  "Explain variance",
];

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
    console.log(`G30 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G30 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

test.describe("G30 — ask the assistant", () => {
  test("G30 ask — typed questions answer from the snapshot, examples work, offline, keyboard, axe light and dark", async ({
    page,
    context,
  }) => {
    test.setTimeout(240_000);

    // Pure router and parser tests run in the same Node runtime as the gate.
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/assistant.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/assistant-model.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );

    const apiCalls: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/")) apiCalls.push(req.url());
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await activateDb(page);
    await waitRegisterSeed(page);
    await page.goto("/#/overview");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    const opener = page.getByTestId("overview-assistant");
    await expect(opener).toBeVisible();
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();

    // The ask block is always there, in the rules build too.
    await expect(page.getByTestId("assistant-ask")).toBeVisible();
    await expect(page.getByTestId("assistant-ask-input")).toBeVisible();
    await expect(page.getByTestId("assistant-ask-submit")).toBeVisible();
    for (let i = 0; i < ASK_EXAMPLES.length; i++) {
      await expect(page.getByTestId(`assistant-ask-example-${i}`)).toHaveText(
        ASK_EXAMPLES[i]!
      );
    }
    await expect(page.getByTestId("assistant-ask-answer")).toHaveCount(0);
    await expect(page.getByTestId("assistant-hint")).toBeVisible();

    // Keyboard only: type a question, press Enter, get an answer from the numbers.
    const input = page.getByTestId("assistant-ask-input");
    await input.focus();
    await page.keyboard.type("What is low at Site X?");
    await page.keyboard.press("Enter");
    const askAnswer = page.getByTestId("assistant-ask-answer");
    await expect(askAnswer).toBeVisible();
    await expect(askAnswer).toHaveAttribute("role", "status");
    await expect(askAnswer).toHaveAttribute("aria-live", "polite");
    await expect(askAnswer).toHaveAttribute("data-intent", "stock");
    await expect(page.getByTestId("assistant-ask-text")).toHaveText(SAMPLE_BRIEFING);
    // The L0 answer card is not shown at the same time.
    await expect(page.getByTestId("assistant-answer")).toHaveCount(0);

    // Example chips ask the same questions with one tap.
    await page.getByTestId("assistant-ask-example-1").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "order");
    await expect(page.getByTestId("assistant-ask-text")).toHaveText(SAMPLE_ORDER);
    await expect(input).toHaveValue("What should I order?");

    await page.getByTestId("assistant-ask-example-3").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "variance");
    await expect(page.getByTestId("assistant-ask-text")).toHaveText(NO_VARIANCE);

    await page.getByTestId("assistant-ask-example-2").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "diaries");
    await expect(page.getByTestId("assistant-ask-text")).toHaveText(NO_DIARIES);

    // Help and unclear questions never invent an answer.
    await input.fill("help");
    await page.getByTestId("assistant-ask-submit").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "help");
    await expect(page.getByTestId("assistant-ask-text")).toContainText(
      "no network, no guesses"
    );
    await input.fill("How is the weather?");
    await page.getByTestId("assistant-ask-submit").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "unclear");
    await expect(page.getByTestId("assistant-ask-text")).toContainText(
      "I could not match that to the numbers on this phone."
    );
    await input.fill("   ");
    await page.getByTestId("assistant-ask-submit").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "unclear");
    await expect(page.getByTestId("assistant-ask-text")).toContainText(
      "Type a question about your site."
    );

    // Asking and the L0 buttons replace each other, never stack.
    await page.getByTestId("assistant-action-order").click();
    await expect(page.getByTestId("assistant-answer")).toBeVisible();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_ORDER);
    await expect(page.getByTestId("assistant-ask-answer")).toHaveCount(0);
    await page.getByTestId("assistant-ask-example-0").click();
    await expect(askAnswer).toHaveAttribute("data-intent", "stock");
    await expect(page.getByTestId("assistant-answer")).toHaveCount(0);

    // Targets: every visible button at least 48 px; ask controls 56 px tall.
    const small = await page.evaluate(() => {
      const out: { text: string; h: number; w: number }[] = [];
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>("[role=dialog] button")
      )) {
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
    for (const id of [
      "assistant-ask-submit",
      "assistant-ask-example-0",
      "assistant-ask-example-1",
      "assistant-ask-example-2",
      "assistant-ask-example-3",
    ]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box!.height, `${id} height`).toBeGreaterThanOrEqual(56);
      expect(box!.width, `${id} width`).toBeGreaterThanOrEqual(48);
    }

    await scan(page, "ask answer (light)");

    // Dark theme with an ask answer shown.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await page.getByTestId("assistant-ask-example-1").click();
    await expect(page.getByTestId("assistant-ask-text")).toHaveText(SAMPLE_ORDER);
    await scan(page, "ask answer (dark)");

    // Offline: the same question still answers; nothing went to the network.
    await context.setOffline(true);
    await input.fill("What is low at Site X?");
    await page.keyboard.press("Enter");
    await expect(askAnswer).toHaveAttribute("data-intent", "stock");
    await expect(page.getByTestId("assistant-ask-text")).toHaveText(SAMPLE_BRIEFING);
    await context.setOffline(false);
    expect(apiCalls).toEqual([]);
    expect(pageErrors).toEqual([]);

    // Escape closes and returns focus to the opener.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("overview-assistant");
    await page.emulateMedia({ colorScheme: "light" });
  });
});
