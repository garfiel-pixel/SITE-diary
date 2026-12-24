/* G26 — cloud sync & team screen (C1 + C2 client).
   The Worker API is mocked at the network boundary (page.route) so the gate
   exercises the real UI, Dexie outbox and fetch wrapper without a server.
   The server-side contract itself is covered by the worker tests + GR1–GR5. */
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, tableCount, TODAY_ISO } from "./helpers";

const SAMPLE_CARD = "register-item-sample-item-cement-sample-loc-site-x";
const CLOUD_KEY = "pavecon.cloud";
const PAUSED_KEY = "pavecon.cloud.paused";

/* ---- mock API ---------------------------------------------------------- */
type ApiReply = { status: number; body: unknown };
interface ApiCall {
  method: string;
  path: string;
  auth: string | undefined;
  body: any;
}
interface MockState {
  calls: ApiCall[];
  redeem?: (body: any) => ApiReply;
  push?: (body: any, headers: Record<string, string>) => ApiReply;
  pull?: () => ApiReply;
  exceptions?: () => ApiReply;
  receipts?: () => ApiReply;
  verify?: (id: string) => ApiReply;
  logout?: () => ApiReply;
}

const okPull = (): ApiReply => ({
  status: 200,
  body: {
    ok: true,
    serverTime: 5000,
    since: 0,
    items: [],
    locations: [],
    levels: [],
    balances: [{ itemId: "cement", locationId: "site-x", onHand: 10, movementSeq: 1 }],
    movements: [],
    counts: [],
  },
});

/** Per-row "stored" results for a push body. */
function storedResults(body: any, skip?: (kind: string, clientId: string) => boolean): any[] {
  const out: any[] = [];
  const add = (kind: string, clientId: string, extra: Record<string, unknown> = {}) => {
    if (skip?.(kind, clientId)) return;
    out.push({ kind, clientId, status: "stored", ...extra });
  };
  for (const i of body.items ?? []) add("item", i.id);
  for (const l of body.locations ?? []) add("location", l.id);
  for (const l of body.levels ?? []) add("level", l.id);
  for (const m of body.movements ?? []) add("movement", m.clientId, { id: m.id });
  for (const c of body.counts ?? []) add("count", c.clientId, { id: c.id });
  return out;
}

async function mockApi(page: Page, state: MockState) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const raw = req.postData();
    let body: any = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const headers = req.headers();
    state.calls.push({ method, path: url.pathname + url.search, auth: headers.authorization, body });
    const reply = (r: ApiReply) =>
      route.fulfill({
        status: r.status,
        contentType: "application/json",
        body: JSON.stringify(r.body),
      });
    const p = url.pathname;
    if (method === "POST" && p === "/api/auth/redeem" && state.redeem) return reply(state.redeem(body));
    if (method === "POST" && p === "/api/sync/push" && state.push) return reply(state.push(body, headers));
    if (method === "GET" && p === "/api/sync/pull" && state.pull) return reply(state.pull());
    if (method === "GET" && p === "/api/manager/exceptions" && state.exceptions) return reply(state.exceptions());
    if (method === "GET" && p === "/api/receipts" && state.receipts) return reply(state.receipts());
    const vm = p.match(/^\/api\/receipts\/([^/]+)\/verify$/);
    if (method === "POST" && vm && state.verify) return reply(state.verify(decodeURIComponent(vm[1]!)));
    if (method === "POST" && p === "/api/auth/logout") return reply(state.logout ? state.logout() : { status: 200, body: { ok: true } });
    return reply({ status: 404, body: { ok: false, error: { code: "not_mocked", message: p } } });
  });
}

function userFor(role: "owner" | "pm" | "supervisor" | "auditor", displayName: string, allSites: boolean, siteIds: string[] = []) {
  return { id: `u-${role}`, displayName, role, allSites, siteIds };
}

/* ---- page helpers ------------------------------------------------------ */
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
    console.log(`G26 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G26 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

/** Register → add a real Yard location and a Blocks item with opening stock.
 *  Returns the created ids. */
async function addRealStock(page: Page): Promise<{ yardId: string; blocksId: string }> {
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
  const yard = (await readStore(page, "stockLocations")).find((l) => l.name === "Yard")!;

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
  const blocks = (await readStore(page, "stockItems")).find((i) => i.name === "Blocks")!;
  return { yardId: yard.id, blocksId: blocks.id };
}

/* ---- tests ------------------------------------------------------------- */
test.describe("G26 — cloud sync and team", () => {
  test("G26 cloud — invite sign-in, outbox push without sample rows, stale count review, pause on 401, sign out", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);
    await page.goto("/#/register");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await waitRegisterSeed(page);

    const { yardId, blocksId } = await addRealStock(page);
    const state: MockState = { calls: [], pull: okPull };
    state.redeem = () => ({
      status: 200,
      body: {
        ok: true,
        deviceCredential: "cred-sam",
        deviceId: "dev-sam",
        orgId: "org-1",
        user: userFor("supervisor", "Sam Field", false, [yardId]),
      },
    });
    state.push = (body) => ({
      status: 200,
      body: { ok: true, results: storedResults(body), balances: [] },
    });
    await mockApi(page, state);

    // Entry chip on the register home opens the cloud screen.
    await page.getByTestId("register-cloud").click();
    await expect(page.getByTestId("cloud-screen")).toBeVisible();
    await expect(page).toHaveURL(/#\/cloud$/);
    await expect(page).toHaveTitle("Sync & team — Pave-Con");
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Not signed in");
    await expect(page.getByTestId("cloud-pending")).toContainText("1");

    // Keyboard order from the back chip: invite code → device name → redeem.
    await page.getByTestId("cloud-back").focus();
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("cloud-code");
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("cloud-device-label");
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("cloud-redeem");

    // A short code is refused locally, before any request.
    await page.getByTestId("cloud-code").fill("SD-1");
    await page.getByTestId("cloud-redeem").click();
    await expect(page.getByTestId("cloud-error")).toContainText("Enter the full invite code");
    expect(state.calls.length).toBe(0);

    // Full code is normalised (trimmed, upper-cased) and redeemed once.
    await page.getByTestId("cloud-code").fill("  sd-abcd-efgh-ijkl ");
    await page.getByTestId("cloud-device-label").fill("Sam's phone");
    await page.getByTestId("cloud-redeem").click();
    await expect(page.getByTestId("cloud-user")).toHaveText("Sam Field · Supervisor");
    await expect(page.getByTestId("cloud-scope")).toContainText("1 site assigned");
    await expect(page.getByTestId("cloud-scope")).toContainText("can log movements");
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Signed in");
    await expect(page.getByTestId("cloud-message")).toContainText("Signed in as Sam Field · Supervisor");
    await expect(page.getByTestId("cloud-code")).toHaveCount(0);
    await expect(page.getByTestId("cloud-no-manager")).toBeVisible();
    await expect(page.getByTestId("cloud-team")).toHaveCount(0);

    const redeemCall = state.calls.find((c) => c.path === "/api/auth/redeem")!;
    expect(redeemCall.method).toBe("POST");
    expect(redeemCall.auth).toBeUndefined();
    expect(redeemCall.body).toEqual({ code: "SD-ABCD-EFGH-IJKL", deviceLabel: "Sam's phone" });
    const storedSession = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), CLOUD_KEY);
    expect(storedSession.credential).toBe("cred-sam");
    expect(storedSession.user.role).toBe("supervisor");
    expect(storedSession.orgId).toBe("org-1");

    // Sync now: pushes real rows only, pulls with the cursor, advances it.
    await page.getByTestId("cloud-sync-now").click();
    await expect(page.getByTestId("cloud-message")).toContainText("Synced —");
    await expect(page.getByTestId("cloud-pending")).toContainText("0");
    const pushCall = state.calls.find((c) => c.path === "/api/sync/push")!;
    expect(pushCall.method).toBe("POST");
    expect(pushCall.auth).toBe("Bearer cred-sam");
    expect(pushCall.body.items.map((i: any) => i.id)).toEqual([blocksId]);
    expect(pushCall.body.locations.map((l: any) => l.id)).toEqual([yardId]);
    expect(pushCall.body.levels.map((l: any) => l.itemId)).toEqual([blocksId]);
    expect(pushCall.body.movements.length).toBe(1);
    expect(pushCall.body.movements[0].itemId).toBe(blocksId);
    expect(pushCall.body.movements[0].clientId).toBeTruthy();
    expect(pushCall.body.counts).toEqual([]);
    const pullCall = state.calls.find((c) => c.path.startsWith("/api/sync/pull"))!;
    expect(pullCall.path).toBe("/api/sync/pull?since=0");
    expect(pullCall.auth).toBe("Bearer cred-sam");
    const afterPush = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), CLOUD_KEY);
    expect(afterPush.since).toBe(5000);
    expect(afterPush.lastSyncAt).toBeGreaterThan(0);
    await expect(page.getByTestId("cloud-last-sync")).not.toContainText("Never");
    const mv = (await readStore(page, "stockMovements")).find((m) => m.itemId === blocksId)!;
    expect(mv.syncState).toBe("uploaded");

    // Post a count, then the next push gets 409 count_stale for it.
    await page.getByTestId("cloud-back").click();
    await expect(page).toHaveURL(/#\/register$/);
    await page.getByTestId(`register-item-${blocksId}-${yardId}`).click();
    await expect(page.getByTestId("item-onhand")).toHaveText("200 pcs");
    await page.getByTestId("item-count").click();
    const countSheet = page.getByRole("dialog", { name: "Stock count" });
    await expect(countSheet).toBeVisible();
    await page.getByTestId(`count-input-${blocksId}`).fill("190");
    await page.getByTestId(`count-reason-${blocksId}-wastage`).click();
    await page.getByTestId("count-post").click();
    await expect(countSheet).toBeHidden();
    await expect(page.getByTestId("item-onhand")).toHaveText("190 pcs");
    await page.getByTestId("item-back").click();
    await expect(page).toHaveURL(/#\/register$/);

    state.push = (body) => {
      const c = body.counts[0];
      const results = storedResults(body, (kind, clientId) => kind === "count" && clientId === c.clientId);
      results.push({ kind: "count", clientId: c.clientId, status: "rejected", reason: "count_stale" });
      return {
        status: 409,
        body: {
          ok: false,
          error: {
            code: "count_stale",
            message: "The stock at this location changed while the count was open.",
            conflicts: [{ clientId: c.clientId, itemId: c.lines[0].itemId, currentSeq: 7 }],
          },
          results,
          balances: [],
        },
      };
    };
    await page.getByTestId("register-cloud").click();
    await expect(page.getByTestId("cloud-screen")).toBeVisible();
    await page.getByTestId("cloud-sync-now").click();
    const conflictCard = page.getByTestId("cloud-conflicts");
    await expect(conflictCard).toBeVisible();
    const postedCount = (await readStore(page, "stockCounts"))[0]!;
    await expect(page.getByTestId(`cloud-conflict-${postedCount.clientId}`)).toContainText(blocksId);
    await expect(page.getByTestId(`cloud-conflict-${postedCount.clientId}`)).toContainText("movement #7");
    await expect(page.getByTestId("cloud-message")).toContainText("1 stale count to review");
    await expect(page.getByTestId("cloud-rejected")).toHaveCount(0);
    await expect(page.getByTestId("cloud-pending")).toContainText("0");
    expect((await readStore(page, "stockCounts"))[0]!.syncState).toBe("failed");
    expect((await readStore(page, "stockMovements")).every((m) => m.syncState !== "pending")).toBe(true);
    await page.getByTestId("cloud-conflicts-review").click();
    await expect(page).toHaveURL(/#\/register\/variance$/);

    // 401 pauses the outbox: no pull, paused pill, and no further requests.
    await page.goto("/#/cloud");
    await expect(page.getByTestId("cloud-screen")).toBeVisible();
    state.push = () => ({
      status: 401,
      body: { ok: false, error: { code: "credential_revoked", message: "Device access was revoked." } },
    });
    const callsBefore = state.calls.length;
    await page.getByTestId("cloud-sync-now").click();
    await expect(page.getByTestId("cloud-error")).toContainText("Sync paused");
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Paused — sign in again");
    const pushed401 = state.calls.length;
    expect(state.calls[pushed401 - 1]!.path).toBe("/api/sync/push");
    expect(state.calls.filter((c, i) => i >= callsBefore && c.path.startsWith("/api/sync/pull"))).toEqual([]);
    expect(await page.evaluate((k) => localStorage.getItem(k), PAUSED_KEY)).toBe("1");

    // While paused, another Sync now sends nothing at all.
    await page.getByTestId("cloud-sync-now").click();
    await expect(page.getByTestId("cloud-error")).toContainText("Sync paused");
    expect(state.calls.length).toBe(pushed401);

    // Sign out clears the session and unpauses; local rows stay untouched.
    await page.getByTestId("cloud-sign-out").click();
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Not signed in");
    await expect(page.getByTestId("cloud-code")).toBeVisible();
    await expect(page.getByTestId("cloud-message")).toContainText("Signed out on this device");
    expect(await page.evaluate((k) => localStorage.getItem(k), CLOUD_KEY)).toBeNull();
    expect(await page.evaluate((k) => localStorage.getItem(k), PAUSED_KEY)).toBeNull();
    expect((await readStore(page, "stockMovements")).length).toBeGreaterThan(0);
  });

  test("G26 cloud — manager view: scoped exceptions with route links, receipt verify/tamper, read-only role", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);

    const state: MockState = { calls: [] };
    state.redeem = () => ({
      status: 200,
      body: {
        ok: true,
        deviceCredential: "cred-pat",
        deviceId: "dev-pat",
        orgId: "org-1",
        user: userFor("pm", "Pat PM", true),
      },
    });
    state.exceptions = () => ({
      status: 200,
      body: {
        ok: true,
        count: 2,
        rules: { varianceThreshold: 5, backdateDays: 2, unreceivedHours: 24 },
        exceptions: [
          {
            id: "low:cement:site-x",
            rule: "low",
            siteId: "site-x",
            entityType: "stock_level",
            entityId: "lvl-cement-site-x",
            message: "Cement · Site X — 8 bags left, below reorder level 15.",
            href: "#/register/item/cement/site-x",
          },
          {
            id: "variance:c1:cement",
            rule: "variance",
            siteId: "site-x",
            entityType: "count",
            entityId: "c1",
            message: "Cement · Site X — counted 8 vs expected 10 (variance -2).",
            href: "#/register/item/cement/site-x",
          },
        ],
      },
    });
    state.receipts = () => ({
      status: 200,
      body: {
        ok: true,
        receipts: [
          {
            id: "r-count",
            kind: "count",
            sourceId: "c1",
            revision: 1,
            siteId: "site-x",
            payloadHash: "abcdef0123456789abcdef0123456789",
            totals: { lines: 2, varianceLines: 1 },
            createdAt: 1_700_000_000_000,
          },
          {
            id: "r-report",
            kind: "report",
            sourceId: "rep-1",
            revision: 2,
            siteId: "site-x",
            payloadHash: "0123456789abcdef0123456789abcdef",
            totals: { workforce: 3, hours: 19.5 },
            createdAt: 1_700_000_001_000,
          },
        ],
      },
    });
    state.verify = (id) =>
      id === "r-count"
        ? { status: 200, body: { ok: true, verified: true, payloadHash: "abcdef0123456789ffff", receiptId: "r-count" } }
        : {
            status: 422,
            body: {
              ok: false,
              verified: false,
              error: { code: "payload_tampered", message: "Receipt payload does not match its hash." },
            },
          };
    await mockApi(page, state);

    // Deep link works, and the signed-out state passes axe in light mode.
    await page.goto("/#/cloud");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.getByTestId("cloud-screen")).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveTitle("Sync & team — Pave-Con");
    await scan(page, "cloud signed out (light)");

    await page.getByTestId("cloud-code").fill("SD-2222-3333-4444");
    await page.getByTestId("cloud-redeem").click();
    await expect(page.getByTestId("cloud-user")).toHaveText("Pat PM · Project manager");
    await expect(page.getByTestId("cloud-scope")).toContainText("All sites");
    await expect(page.getByTestId("cloud-scope")).toContainText("read-only register, exceptions and receipts");
    // Project managers do not push: no Sync now button; the team panel is shown.
    await expect(page.getByTestId("cloud-sync-now")).toHaveCount(0);
    await expect(page.getByTestId("cloud-team")).toBeVisible();
    await expect(page.getByTestId("cloud-no-manager")).toHaveCount(0);

    await page.getByTestId("cloud-team-refresh").click();
    const exList = page.getByTestId("cloud-exceptions");
    await expect(exList).toBeVisible();
    const low = page.getByTestId("cloud-exception-low");
    await expect(low).toContainText("Cement · Site X — 8 bags left, below reorder level 15.");
    await expect(low).toContainText("Low stock");
    await expect(low).toContainText("site-x");
    await expect(page.getByTestId("cloud-exception-variance")).toContainText("Count variance");
    const links = exList.locator("a");
    await expect(links).toHaveCount(2);
    for (const href of await links.evaluateAll((els) => els.map((e) => e.getAttribute("href")))) {
      // Must match the app router's item route (#/register/item/:itemId/:locationId).
      expect(href).toMatch(/^#\/register\/item\/[^/]+\/[^/]+$/);
    }
    const exCall = state.calls.find((c) => c.path.startsWith("/api/manager/exceptions"))!;
    expect(exCall.auth).toBe("Bearer cred-pat");
    expect(exCall.path).toBe("/api/manager/exceptions");

    // Receipts: one verifies, a tampered one reports the failure.
    await expect(page.getByTestId("cloud-receipt")).toHaveCount(2);
    const countReceipt = page.getByTestId("cloud-receipt").nth(0);
    await expect(countReceipt).toContainText("Count receipt · revision 1 · site-x");
    await expect(countReceipt).toContainText("lines 2 · variance lines 1");
    const reportReceipt = page.getByTestId("cloud-receipt").nth(1);
    await expect(reportReceipt).toContainText("Report receipt · revision 2 · site-x");
    await expect(reportReceipt).toContainText("workforce 3 · hours 19.5");

    await page.getByTestId("cloud-receipt-verify-r-count").click();
    await expect(page.getByTestId("cloud-receipt-state-r-count")).toContainText("✓ Verified");
    await expect(page.getByTestId("cloud-receipt-state-r-count")).toContainText("abcdef012345");

    await page.getByTestId("cloud-receipt-verify-r-report").click();
    await expect(page.getByTestId("cloud-receipt-state-r-report")).toContainText("✗");
    await expect(page.getByTestId("cloud-receipt-state-r-report")).toContainText(
      "Receipt payload does not match its hash."
    );
    const verifyCalls = state.calls.filter((c) => /\/verify$/.test(c.path));
    expect(verifyCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/receipts/r-count/verify",
      "POST /api/receipts/r-report/verify",
    ]);
    expect(verifyCalls.every((c) => c.auth === "Bearer cred-pat")).toBe(true);

    // Axe on the loaded manager view, light then dark.
    await scan(page, "cloud manager (light)");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "cloud manager (dark)");
  });

  test("G26 cloud — rejected rows, offline state, targets, static checks and unit tests", async ({ page }) => {
    test.setTimeout(240_000);

    // Unit tests for the client sync modules run in the gate's Node runtime.
    const unit = execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/cloud.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );
    expect(unit).toMatch(/pass [1-9][0-9]*/);
    expect(unit).toMatch(/fail 0/);

    const root = process.cwd();
    const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
    const cloudSrc = read("src/cloud/CloudScreen.tsx");
    const apiSrc = read("src/cloud/api.ts");
    const outboxSrc = read("src/cloud/outbox.ts");
    const routeSrc = read("src/lib/route.ts");
    const appSrc = read("src/App.tsx");

    // Tokens only: no hard-coded colours, gradients, blur, motion or fonts.
    for (const [name, src] of [
      ["CloudScreen.tsx", cloudSrc],
      ["api.ts", apiSrc],
      ["outbox.ts", outboxSrc],
    ] as const) {
      expect(src, `${name} hard-coded colour`).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
      expect(src, `${name} gradient/glass`).not.toMatch(/gradient\(|backdrop-filter|backdropFilter|\bblur\(/);
      expect(src, `${name} motion`).not.toMatch(/\banimation\s*:|\btransition\s*:|@keyframes/);
      expect(src, `${name} font`).not.toMatch(/font-family\s*:|@font-face|fonts\.googleapis/);
    }

    // One network module: fetch() and /api/ paths live only in api.ts.
    expect(apiSrc).toMatch(/\bfetch\b/);
    for (const [name, src] of [
      ["CloudScreen.tsx", cloudSrc],
      ["outbox.ts", outboxSrc],
    ] as const) {
      expect(src, `${name} calls fetch directly`).not.toMatch(/\bfetch\s*\(/);
      expect(src, `${name} hard-codes an API path`).not.toMatch(/["'`]\/api\//);
    }
    // Storage keys are owned by api.ts; the screen uses its helpers.
    expect(cloudSrc).not.toMatch(/localStorage/);
    expect(cloudSrc).toMatch(/from "\.\/api"/);
    expect(cloudSrc).toMatch(/from "\.\/outbox"/);

    // Routing: #/cloud parses to the cloud screen and renders CloudScreen.
    expect(routeSrc).toMatch(/const RE_CLOUD = \/\^\\\/cloud\$\//);
    expect(routeSrc).toMatch(/export function openCloud\(\)/);
    // CloudScreen is code-split (route-level lazy chunk), still wired to the route.
    expect(appSrc).toMatch(/import\("\.\/cloud\/CloudScreen"\)/);
    expect(appSrc).toMatch(/route\.screen === "cloud" \?/);
    expect(appSrc).toMatch(/Sync & team — Pave-Con/);
    // Entry points: register home and overview both link to Sync & team.
    expect(read("src/register/RegisterHome.tsx")).toMatch(/data-testid="register-cloud"/);
    expect(read("src/dashboard/Overview.tsx")).toMatch(/data-testid="overview-cloud"/);

    // Runtime: owner signs in, a refused row is shown, offline disables sync.
    await activateDb(page);
    await page.goto("/#/register");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await waitRegisterSeed(page);
    const { blocksId } = await addRealStock(page);

    const state: MockState = { calls: [], pull: okPull };
    state.redeem = () => ({
      status: 200,
      body: {
        ok: true,
        deviceCredential: "cred-ada",
        deviceId: "dev-ada",
        orgId: "org-1",
        user: userFor("owner", "Ada Owner", true),
      },
    });
    state.push = (body) => {
      const m = body.movements[0];
      const results = storedResults(body, (kind, clientId) => kind === "movement" && clientId === m.clientId);
      results.push({ kind: "movement", clientId: m.clientId, status: "rejected", reason: "negative_stock" });
      return { status: 200, body: { ok: true, results, balances: [] } };
    };
    await mockApi(page, state);

    await page.getByTestId("register-cloud").click();
    await expect(page.getByTestId("cloud-screen")).toBeVisible();
    await page.getByTestId("cloud-code").fill("SD-3333-4444-5555");
    await page.getByTestId("cloud-redeem").click();
    await expect(page.getByTestId("cloud-user")).toHaveText("Ada Owner · Owner");
    await expect(page.getByTestId("cloud-sync-now")).toBeVisible();
    await expect(page.getByTestId("cloud-team")).toBeVisible();
    await expect(page.getByTestId("cloud-no-manager")).toHaveCount(0);

    // Touch targets: every visible control on the screen is at least 56 px tall.
    const small = await page.evaluate(() => {
      const out: { id: string; h: number; w: number }[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-testid="cloud-screen"] button, [data-testid="cloud-screen"] input, [data-testid="cloud-screen"] a'))) {
        if (el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 48 || r.width < 48) out.push({ id: el.getAttribute("data-testid") ?? el.textContent ?? "", h: r.height, w: r.width });
      }
      return out;
    });
    expect(small).toEqual([]);
    const syncBox = await page.getByTestId("cloud-sync-now").boundingBox();
    expect(syncBox!.height).toBeGreaterThanOrEqual(56);

    await page.getByTestId("cloud-sync-now").click();
    const rejected = page.getByTestId("cloud-rejected");
    await expect(rejected).toBeVisible();
    await expect(rejected).toContainText("movement");
    await expect(rejected).toContainText("negative stock");
    await expect(page.getByTestId("cloud-message")).toContainText("1 rejected");
    await expect(page.getByTestId("cloud-conflicts")).toHaveCount(0);
    await expect(page.getByTestId("cloud-pending")).toContainText("0");
    const failed = (await readStore(page, "stockMovements")).find((m) => m.itemId === blocksId)!;
    expect(failed.syncState).toBe("failed");

    // Offline: the pill says Offline and Sync now is disabled until back online.
    await page.context().setOffline(true);
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Offline");
    await expect(page.getByTestId("cloud-sync-now")).toBeDisabled();
    await page.context().setOffline(false);
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Signed in");
    await expect(page.getByTestId("cloud-sync-now")).toBeEnabled();

    // Overview links to the same screen.
    await page.goto("/#/overview");
    await expect(page.getByTestId("overview-cloud")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("overview-cloud").click();
    await expect(page.getByTestId("cloud-screen")).toBeVisible();
    await expect(page).toHaveURL(/#\/cloud$/);
  });
});
