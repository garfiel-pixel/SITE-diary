import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, tableCount, TODAY_ISO } from "./helpers";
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
    console.log(`G20 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G20 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

/** Every visible button inside the open dialog must be at least 48 px square. */
async function expectDialogTargets(page: Page, label: string) {
  const small = await page.evaluate((dialogLabel) => {
    const panel = document.querySelector<HTMLElement>(
      `[role="dialog"][aria-label="${dialogLabel}"]`
    );
    if (!panel) return [{ text: "dialog not found", h: 0, w: 0 }];
    const out: { text: string; h: number; w: number }[] = [];
    for (const el of Array.from(panel.querySelectorAll<HTMLElement>("button"))) {
      if (el.offsetParent === null) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 48 || r.width < 48) {
        out.push({
          text: (el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 30),
          h: r.height,
          w: r.width,
        });
      }
    }
    return out;
  }, label);
  expect(small).toEqual([]);
}

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`;

test.describe("G20 — movements, counts, variance", () => {
  test("G20 movements — 3-tap delivery, undo before sync, negative guard, move, reversal", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await activateDb(page);
    await page.goto("/#/register");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await waitRegisterSeed(page);

    // Add a Yard so transfers have a destination.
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

    // Open Cement at Site X: 10 bags on hand, 5 seeded movements.
    await page.getByTestId(SAMPLE_CARD).click();
    await expect(page).toHaveURL(/#\/register\/item\/sample-item-cement\/sample-loc-site-x$/);
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    const cementMoves = async () =>
      (await readStore(page, "stockMovements")).filter((m) => m.itemId === SAMPLE_ITEM);
    expect(await cementMoves()).toHaveLength(5);

    // Delivery in three taps: Delivery → 10 → Save. Nothing is typed.
    await page.getByTestId("item-delivery").click();
    const delivery = page.getByRole("dialog", { name: "Delivery stock" });
    await expect(delivery).toBeVisible();
    await page.getByTestId("move-qty-10").click();
    await expect(page.getByTestId("move-qty-display")).toHaveText("10 bags");
    await expect(page.getByTestId("move-save")).toHaveText("Save delivery · 10 bags");
    await page.getByTestId("move-save").click();
    await expect(delivery).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("20 bags");
    const afterDelivery = await cementMoves();
    expect(afterDelivery).toHaveLength(6);
    const receipt = afterDelivery.find((m) => m.type === "receipt" && m.qty === 10)!;
    expect(receipt.syncState).toBe("pending");
    expect(receipt.unit).toBe("bags");
    expect(typeof receipt.clientId).toBe("string");
    expect(receipt.clientId.length).toBeGreaterThan(8);

    // Undo before sync: the row is removed and the balance goes back to 10.
    const snack = page.getByTestId("undo-snackbar");
    await expect(snack).toBeVisible();
    await expect(snack).toContainText("Delivery saved · 10 bags at Site X");
    await snack.getByRole("button", { name: "Undo last change" }).click();
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    await expect
      .poll(async () => (await cementMoves()).length)
      .toBe(5);
    expect(await cementMoves()).toHaveLength(5);
    expect((await cementMoves()).some((m) => m.id === receipt.id)).toBe(false);
    const siteBalAfterUndo = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
    )!;
    expect(siteBalAfterUndo.onHand).toBe(10);
    expect(siteBalAfterUndo.movementSeq).toBe(5);

    // Issuing more than is on hand is blocked with a plain message; nothing is written.
    await page.getByTestId("item-issue").click();
    const issue = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issue).toBeVisible();
    await page.getByTestId("move-qty-40").click();
    await page.getByTestId("move-save").click();
    await expect(page.getByTestId("move-error")).toContainText(
      "Only 10 bags recorded at Site X"
    );
    await expect(issue).toBeVisible();
    expect(await cementMoves()).toHaveLength(5);

    await page.getByTestId("move-qty-5").click();
    await page.getByTestId("move-save").click();
    await expect(issue).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("5 bags");
    const issueRow = (await cementMoves()).find(
      (m) => m.type === "issue" && m.qty === 5
    )!;
    expect(issueRow).toBeTruthy();

    // Move 2 bags to Yard through the number pad (Other → 2 → Save).
    await page.getByTestId("item-move").click();
    const move = page.getByRole("dialog", { name: "Move stock" });
    await expect(move).toBeVisible();
    await page.getByTestId(`move-to-${yard.id}`).click();
    await page.getByTestId("move-qty-other").click();
    await page.getByTestId("move-key-2").click();
    await expect(page.getByTestId("move-qty-display")).toHaveText("2 bags");
    await page.getByTestId("move-save").click();
    await expect(move).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("3 bags");
    const moves = await cementMoves();
    expect(moves).toHaveLength(8);
    const out = moves.find((m) => m.type === "transfer_out")!;
    const into = moves.find((m) => m.type === "transfer_in")!;
    expect(out.transferId).toBeTruthy();
    expect(into.transferId).toBe(out.transferId);
    expect(into.locationId).toBe(yard.id);
    const siteBal = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
    )!;
    expect(siteBal.onHand).toBe(3);
    expect(siteBal.movementSeq).toBe(7);
    const yardBal = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === SAMPLE_ITEM && b.locationId === yard.id
    )!;
    expect(yardBal.onHand).toBe(2);
    expect(yardBal.movementSeq).toBe(1);

    // Reverse the 5-bag issue: a reason is required, the original row stays.
    await page.getByTestId(`ledger-reverse-${issueRow.id}`).click();
    const reverse = page.getByRole("dialog", { name: "Reverse movement" });
    await expect(reverse).toBeVisible();
    await expect(page.getByTestId("reverse-summary")).toContainText("Issue · 5 bags");
    await page.getByTestId("reverse-save").click();
    await expect(page.getByTestId("reverse-error")).toContainText(
      "Enter a reason for the reversal."
    );
    expect((await cementMoves()).filter((m) => m.type === "reversal")).toHaveLength(0);
    await page.getByTestId("reverse-chip-entry-mistake").click();
    await page.getByTestId("reverse-save").click();
    await expect(reverse).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("8 bags");
    const afterReverse = await cementMoves();
    expect(afterReverse).toHaveLength(9);
    const revRow = afterReverse.find((m) => m.type === "reversal")!;
    expect(revRow.reversesId).toBe(issueRow.id);
    expect(revRow.reason).toBe("Entry mistake");
    expect(revRow.qty).toBe(5);
    const ledger = page.getByTestId("item-ledger");
    // Site X ledger: 5 seeded + issue + transfer out + reversal = 8 rows
    // (the transfer-in partner lives at Yard).
    await expect(ledger.locator('[data-testid^="ledger-row-"]')).toHaveCount(8);
    await expect(page.getByTestId(`ledger-row-${revRow.id}`)).toContainText("Reversal");
    await expect(page.getByTestId(`ledger-row-${revRow.id}`)).toContainText("Entry mistake");
    await expect(page.getByTestId(`ledger-row-${issueRow.id}`)).toContainText("Issue");

    // Reverse rules in the UI: no button on the reversal, on the already-reversed
    // issue, or on opening stock once other movements exist.
    const opening = afterReverse.find((m) => m.type === "opening")!;
    await expect(page.getByTestId(`ledger-reverse-${revRow.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`ledger-reverse-${issueRow.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`ledger-reverse-${opening.id}`)).toHaveCount(0);

    // Opening stock is reversible only while it is the only movement.
    await page.getByTestId("item-back").click();
    await expect(page).toHaveURL(/#\/register$/);
    await page.getByTestId("register-add-item").click();
    const itemSheet = page.getByRole("dialog", { name: "Add item" });
    await expect(itemSheet).toBeVisible();
    await page.getByTestId("add-item-name").fill("Sand");
    await page.getByTestId("add-item-unit").selectOption("tonnes");
    await page.getByTestId(`add-item-loc-${yard.id}`).click();
    await page.getByTestId("add-item-opening").fill("20");
    await page.getByTestId("add-item-save").click();
    await expect(itemSheet).toBeHidden();
    await expect
      .poll(async () =>
        (await readStore(page, "stockItems")).some((i) => i.name === "Sand")
      )
      .toBe(true);
    const sand = (await readStore(page, "stockItems")).find((i) => i.name === "Sand")!;
    await page.getByTestId(`register-item-${sand.id}-${yard.id}`).click();
    await expect(page.getByTestId("item-onhand")).toHaveText("20 tonnes");
    const sandOpening = (await readStore(page, "stockMovements")).find(
      (m) => m.itemId === sand.id && m.type === "opening"
    )!;
    await page.getByTestId(`ledger-reverse-${sandOpening.id}`).click();
    const rev2 = page.getByRole("dialog", { name: "Reverse movement" });
    await expect(rev2).toBeVisible();
    await page.getByTestId("reverse-chip-wrong-quantity").click();
    await page.getByTestId("reverse-save").click();
    await expect(rev2).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("0 tonnes");
    const sandAfter = (await readStore(page, "stockMovements")).filter(
      (m) => m.itemId === sand.id
    );
    expect(sandAfter.map((m) => m.type).sort()).toEqual(["opening", "reversal"]);
    expect(sandAfter.find((m) => m.type === "reversal")!.reversesId).toBe(sandOpening.id);
    // Already reversed: the button is gone and the balance stays at zero.
    await expect(page.getByTestId(`ledger-reverse-${sandOpening.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`ledger-reverse-${sandAfter.find((m) => m.type === "reversal")!.id}`)).toHaveCount(0);
  });

  test("G20 count and variance — snapshot, live variance, reason, stale guard, post, CSV", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await activateDb(page);
    await page.goto("/#/register");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await waitRegisterSeed(page);

    // Count stock opens for the active location (Site X) with a snapshot.
    await page.getByTestId("register-count").click();
    const sheet = page.getByRole("dialog", { name: "Stock count" });
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId(`count-expected-${SAMPLE_ITEM}`)).toHaveText(
      "System expected 10 bags"
    );
    const input = page.getByTestId(`count-input-${SAMPLE_ITEM}`);
    await expect(input).toHaveValue("10");
    await input.fill("7");
    const variance = page.getByTestId(`count-variance-${SAMPLE_ITEM}`);
    await expect(variance).toHaveAttribute("data-variance", "-3");
    await expect(variance).toContainText("Variance −3 bags");
    await expect(variance.locator("svg")).toHaveCount(1);

    // Posting without a reason is refused and nothing is written.
    await page.getByTestId("count-post").click();
    await expect(page.getByTestId("count-error")).toContainText(
      "Choose a reason for the difference on Cement."
    );
    expect(
      (await readStore(page, "stockCounts")).filter((c) => c.status === "posted")
    ).toHaveLength(0);
    expect(
      (await readStore(page, "stockMovements")).filter((m) => m.countId)
    ).toHaveLength(0);

    // Stale guard: the draft's cursor no longer matches the location, so the
    // post is blocked with "recount or review" and nothing is written.
    await page.getByTestId(`count-reason-${SAMPLE_ITEM}-wastage`).click();
    await page.evaluate(async () => {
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
              if (c.status === "draft") {
                store.put({ ...c, baseMovementSeq: c.baseMovementSeq - 1 });
              }
            }
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    });
    await page.getByTestId("count-post").click();
    await expect(page.getByTestId("count-error")).toContainText(
      "Stock moved since this count started — recount or review."
    );
    await expect(page.getByTestId("count-recount")).toBeVisible();
    expect(
      (await readStore(page, "stockCounts")).filter((c) => c.status === "posted")
    ).toHaveLength(0);
    expect(
      (await readStore(page, "stockMovements")).filter((m) => m.countId)
    ).toHaveLength(0);
    expect(
      (await readStore(page, "stockBalances")).find(
        (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
      )!.onHand
    ).toBe(10);

    // Recount now replaces the stale draft with a fresh snapshot.
    await page.getByTestId("count-recount").click();
    await expect(page.getByTestId(`count-expected-${SAMPLE_ITEM}`)).toHaveText(
      "System expected 10 bags"
    );
    await expect(input).toHaveValue("10");
    await expect(page.getByTestId("count-error")).toHaveCount(0);
    await expect
      .poll(async () => (await readStore(page, "stockCounts")).length)
      .toBe(1);
    await expect
      .poll(async () => (await readStore(page, "stockCounts"))[0]?.baseMovementSeq)
      .toBe(5);

    // Post with a reason: count + adjustment + balance in one go.
    await input.fill("7");
    await page.getByTestId(`count-reason-${SAMPLE_ITEM}-wastage`).click();
    await page.getByTestId("count-post").click();
    await expect(sheet).toBeHidden();
    await expect(page.getByTestId(SAMPLE_CARD)).toContainText("7 bags on hand");
    const counts = await readStore(page, "stockCounts");
    expect(counts).toHaveLength(1);
    const posted = counts[0]!;
    expect(posted.status).toBe("posted");
    expect(typeof posted.postedAt).toBe("number");
    expect(posted.lines).toHaveLength(1);
    expect(posted.lines[0]).toMatchObject({
      itemId: SAMPLE_ITEM,
      expected: 10,
      counted: 7,
      variance: -3,
      reason: "wastage",
    });
    const adj = (await readStore(page, "stockMovements")).filter(
      (m) => m.countId === posted.id
    );
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({
      type: "adjustment",
      direction: "out",
      qty: 3,
      reason: "wastage",
      clientId: `${posted.clientId}:${SAMPLE_ITEM}`,
      note: `Stock count ${posted.date}`,
    });
    const bal = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === SAMPLE_ITEM && b.locationId === SAMPLE_LOC
    )!;
    expect(bal.onHand).toBe(7);
    expect(bal.movementSeq).toBe(6);

    // The count-generated adjustment shows in the ledger but has no Reverse.
    await page.getByTestId(SAMPLE_CARD).click();
    await expect(page.getByTestId("item-onhand")).toHaveText("7 bags");
    await expect(page.getByTestId(`ledger-row-${adj[0]!.id}`)).toContainText("Adjustment");
    await expect(page.getByTestId(`ledger-reverse-${adj[0]!.id}`)).toHaveCount(0);

    // Variance report: row, totals, reconciliation and CSV download.
    await page.getByTestId("item-back").click();
    await expect(page).toHaveURL(/#\/register$/);
    await page.getByTestId("register-variance").click();
    await expect(page).toHaveURL(/#\/register\/variance$/);
    await expect(page.getByRole("heading", { name: "Variance report" })).toBeVisible();
    const row = page.getByTestId(`variance-row-${posted.id}-${SAMPLE_ITEM}`);
    await expect(row).toBeVisible();
    const cells = row.locator("td");
    await expect(cells.nth(1)).toHaveText("Cement");
    await expect(cells.nth(2)).toHaveText("40"); // opening
    await expect(cells.nth(3)).toHaveText("100"); // received
    await expect(cells.nth(4)).toHaveText("130"); // issued
    await expect(cells.nth(5)).toHaveText("10"); // expected
    await expect(cells.nth(6)).toHaveText("7"); // counted
    await expect(cells.nth(7)).toHaveText("−3 bags"); // variance
    await expect(cells.nth(8)).toHaveText("-1.3%"); // variance %
    await expect(cells.nth(9)).toHaveText("Wastage");
    await expect(page.getByTestId("variance-total")).toHaveText("−3");
    await expect(page.getByTestId("variance-ledger")).toHaveText("−3");
    await expect(page.getByTestId("variance-reconciled")).toHaveAttribute(
      "data-reconciled",
      "true"
    );
    await expect(page.getByTestId("variance-reconciled")).toContainText("Matches ledger");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("variance-download").click(),
    ]);
    expect(download.suggestedFilename()).toMatch(
      /^variance-site-x-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/
    );
    const csvPath = await download.path();
    const csv = fs.readFileSync(csvPath!, "utf8");
    const lines = csv.split(/\r?\n/);
    expect(lines[0]).toBe(
      "Date,Item,Unit,Opening,Received,Issued,Expected,Counted,Variance,Variance %,Reason,Counted by"
    );
    expect(lines[1]).toBe(
      `${TODAY_ISO},Cement,bags,40,100,130,10,7,-3,-1.3,Wastage,`
    );
    expect(lines[2]).toBe("TOTAL,,,,,,10,7,-3,,,");
    expect(lines).toHaveLength(3);

    // A range with no posted counts shows the empty state.
    await page.getByTestId("variance-from").fill("2020-01-01");
    await page.getByTestId("variance-to").fill("2020-01-31");
    await expect(page.getByTestId("variance-empty")).toContainText(
      "No posted counts for this location and date range."
    );
    await expect(page.getByTestId("variance-table")).toHaveCount(0);
    await page.getByTestId("variance-back").click();
    await expect(page).toHaveURL(/#\/register$/);
  });

  test("G20 quality — unit tests, no hard-coded colours, axe on new sheets, 56 px targets", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Ledger, count, undo and variance tests run in the same Node runtime.
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/ledger.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );

    // No hard-coded colours in any register file.
    const dir = path.resolve(process.cwd(), "src", "register");
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .sort();
    expect(files.length).toBeGreaterThan(8);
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
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // Delivery sheet: number pad open, axe, 56 px save, 48 px targets.
    await page.getByTestId(`register-delivery-${SAMPLE_ITEM}-${SAMPLE_LOC}`).click();
    const delivery = page.getByRole("dialog", { name: "Delivery stock" });
    await expect(delivery).toBeVisible();
    await page.getByTestId("move-qty-other").click();
    await scan(page, "delivery sheet (light)");
    await expectDialogTargets(page, "Delivery stock");
    const saveBox = await page.getByTestId("move-save").boundingBox();
    expect(saveBox!.height).toBeGreaterThanOrEqual(56);
    await page.keyboard.press("Escape");
    await expect(delivery).toBeHidden();

    // Issue sheet from the row action.
    await page.getByTestId(`register-issue-${SAMPLE_ITEM}-${SAMPLE_LOC}`).click();
    const issue = page.getByRole("dialog", { name: "Issue stock" });
    await expect(issue).toBeVisible();
    await scan(page, "issue sheet (light)");
    await expectDialogTargets(page, "Issue stock");
    await page.keyboard.press("Escape");
    await expect(issue).toBeHidden();

    // Item detail, reverse sheet, adjust sheet with reasons.
    await page.getByTestId(SAMPLE_CARD).click();
    await expect(page.getByTestId("item-onhand")).toHaveText("10 bags");
    await scan(page, "item detail with actions (light)");
    const seededIssue = (await readStore(page, "stockMovements")).find(
      (m) => m.itemId === SAMPLE_ITEM && m.type === "issue"
    )!;
    await page.getByTestId(`ledger-reverse-${seededIssue.id}`).click();
    const reverse = page.getByRole("dialog", { name: "Reverse movement" });
    await expect(reverse).toBeVisible();
    await scan(page, "reverse sheet (light)");
    await expectDialogTargets(page, "Reverse movement");
    const reverseSave = await page.getByTestId("reverse-save").boundingBox();
    expect(reverseSave!.height).toBeGreaterThanOrEqual(56);
    await page.keyboard.press("Escape");
    await expect(reverse).toBeHidden();

    await page.getByTestId("item-adjust").click();
    const adjust = page.getByRole("dialog", { name: "Adjust stock" });
    await expect(adjust).toBeVisible();
    await page.getByTestId("move-reason-wastage").click();
    await scan(page, "adjust sheet (light)");
    await page.keyboard.press("Escape");
    await expect(adjust).toBeHidden();

    // Count sheet: axe, then post a count so the variance table has a row.
    await page.getByTestId("item-count").click();
    const count = page.getByRole("dialog", { name: "Stock count" });
    await expect(count).toBeVisible();
    await expect(page.getByTestId(`count-expected-${SAMPLE_ITEM}`)).toHaveText(
      "System expected 10 bags"
    );
    await page.getByTestId(`count-input-${SAMPLE_ITEM}`).fill("8");
    await page.getByTestId(`count-reason-${SAMPLE_ITEM}-unrecorded_use`).click();
    await scan(page, "count sheet with variance (light)");
    await expectDialogTargets(page, "Stock count");
    const postBox = await page.getByTestId("count-post").boundingBox();
    expect(postBox!.height).toBeGreaterThanOrEqual(56);
    await page.getByTestId("count-post").click();
    await expect(count).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("8 bags");

    // Variance report in light and dark.
    await page.getByTestId("item-back").click();
    await page.getByTestId("register-variance").click();
    await expect(page.getByRole("heading", { name: "Variance report" })).toBeVisible();
    await expect(page.getByTestId("variance-table")).toBeVisible();
    await scan(page, "variance report (light)");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "variance report (dark)");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");
  });
});
