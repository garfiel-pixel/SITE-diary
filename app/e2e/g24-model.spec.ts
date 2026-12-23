/* G24 — on-device model adapter (A2).
   The browser Prompt API is mocked through page.addInitScript; the adapter is
   still loaded lazily by the app, probed at runtime and exercised through the
   real sheet UI. Nothing here calls a real model or the network. */
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb, getReports, openSection, tableCount, TODAY_ISO } from "./helpers";
import type { Page } from "@playwright/test";

const SAMPLE_ITEM = "sample-item-cement";
const SAMPLE_LOC = "sample-loc-site-x";
const SAMPLE_CARD = `overview-card-${SAMPLE_ITEM}-${SAMPLE_LOC}`;
const SAMPLE_ORDER = "Nothing to order — sample stock is left out of the order list.";

const TIDY_TEXT = "Cement delivered, 40 bags, Site X. No rain.";
const SUMMARY_TEXT = "Cement delivered to Site X. No rain.";
const NOTE = "cement delivrd 40 bags at site x. no rain";

const FLAG_KEY = "pavecon.assistant.mode";

/** Mock Prompt API installed before any app script runs. State is read and
 *  changed from the tests through window.__lm. */
const LM_INIT = () => {
  const w = window as any;
  try {
    if (window.localStorage.getItem("pavecon.test.lm") === "none") {
      // Simulate a browser without the Prompt API (this Chromium ships one).
      Object.defineProperty(window, "LanguageModel", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      return;
    }
  } catch {
    /* storage blocked: still install the mock */
  }
  const state = {
    availability: "available",
    createCalls: 0,
    destroyCalls: 0,
    aborted: 0,
    createFails: false,
    progressDelayMs: 40,
    promptMode: "normal",
    rawResponse: "",
    responses: {
      tidy: "Cement delivered, 40 bags, Site X. No rain.",
      summarise: "Cement delivered to Site X. No rain.",
      draft: '{"type":"receipt","item":"Blocks","qty":40,"unit":"pcs","location":"Yard"}',
    },
    prompts: [] as {
      kind: string;
      text: string;
      hasSignal: boolean;
      constraint: unknown;
    }[],
    lastCreate: null as any,
  };
  w.__lm = state;
  const lm = {
    async availability() {
      return state.availability;
    },
    async create(opts: any) {
      state.createCalls++;
      state.lastCreate = {
        expectedInputs: opts?.expectedInputs,
        expectedOutputs: opts?.expectedOutputs,
        hasMonitor: typeof opts?.monitor === "function",
        hasSignal: !!opts?.signal,
      };
      if (state.availability === "downloadable" || state.availability === "downloading") {
        const listeners: ((e: { loaded: number; total: number }) => void)[] = [];
        if (typeof opts?.monitor === "function") {
          opts.monitor({
            addEventListener(
              type: string,
              fn: (e: { loaded: number; total: number }) => void
            ) {
              if (type === "downloadprogress") listeners.push(fn);
            },
          });
        }
        for (const loaded of [10, 40, 80, 100]) {
          await new Promise((r) => setTimeout(r, state.progressDelayMs));
          if (opts?.signal?.aborted) throw new Error("aborted");
          for (const fn of listeners) fn({ loaded, total: 100 });
        }
        state.availability = "available";
      }
      if (state.createFails) throw new Error("create failed");
      return {
        async prompt(text: string, promptOpts: any) {
          const kind = text.startsWith("You tidy")
            ? "tidy"
            : text.startsWith("You summarise")
              ? "summarise"
              : "draft";
          state.prompts.push({
            kind,
            text,
            hasSignal: !!promptOpts?.signal,
            constraint: promptOpts?.responseConstraint ?? null,
          });
          if (state.promptMode === "hang") {
            return await new Promise((_resolve, reject) => {
              promptOpts?.signal?.addEventListener("abort", () => {
                state.aborted++;
                reject(new Error("aborted"));
              });
            });
          }
          if (state.promptMode === "throw") throw new Error("model failed");
          if (state.promptMode === "raw") return state.rawResponse;
          if (kind === "tidy") return state.responses.tidy;
          if (kind === "summarise") return state.responses.summarise;
          return state.responses.draft;
        },
        destroy() {
          state.destroyCalls++;
        },
      };
    },
  };
  Object.defineProperty(window, "LanguageModel", {
    value: lm,
    configurable: true,
    writable: true,
  });
};

async function lm(page: Page, patch: Record<string, unknown>) {
  await page.evaluate((p) => {
    Object.assign((window as any).__lm, p);
  }, patch);
}

async function lmState(page: Page) {
  return page.evaluate(() => {
    const s = (window as any).__lm;
    return {
      createCalls: s.createCalls as number,
      destroyCalls: s.destroyCalls as number,
      aborted: s.aborted as number,
      prompts: s.prompts as { kind: string; text: string; hasSignal: boolean; constraint: any }[],
      lastCreate: s.lastCreate as any,
    };
  });
}

async function setFlag(page: Page, mode: "off" | "rules" | "on-device" | null) {
  await page.evaluate(
    ([key, m]) => {
      if (m === null) localStorage.removeItem(key);
      else localStorage.setItem(key, m);
    },
    [FLAG_KEY, mode] as const
  );
  await page.reload();
  await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 30_000 });
}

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

/** Real stock for movement drafts: Yard (yard) + Blocks (pcs, opening 20). */
async function addYardAndBlocks(page: Page) {
  await page.goto("/#/register");
  await expect(page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)).toBeVisible({
    timeout: 20_000,
  });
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
  await page.getByTestId("add-item-opening").fill("20");
  await page.getByTestId("add-item-reorder").fill("50");
  await page.getByTestId("add-item-target").fill("100");
  await page.getByTestId("add-item-save").click();
  await expect(itemSheet).toBeHidden();
  await expect
    .poll(async () => (await readStore(page, "stockItems")).some((i) => i.name === "Blocks"))
    .toBe(true);
  const blocks = (await readStore(page, "stockItems")).find((i) => i.name === "Blocks")!;
  return { yard, blocks };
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
    console.log(`G24 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  }
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G24 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

test.describe("G24 — on-device model adapter", () => {
  test("G24 unsupported device and kill switch — hidden when the probe fails, adapter never fetched on rules/off", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    // Real browser evidence before any mock: engine version, whether the
    // shipping browser exposes the Prompt API and what its read-only
    // availability() probe answers (availability only — create() is never
    // called on the native API, so no model can be downloaded).
    await page.goto("/");
    const real = await page.evaluate(async () => {
      const lm = (window as any).LanguageModel;
      let availability: string | null = null;
      let probeError: string | null = null;
      if (lm && typeof lm.availability === "function") {
        try {
          availability = await lm.availability({
            expectedInputs: [{ type: "text", languages: ["en"] }],
            expectedOutputs: [{ type: "text", languages: ["en"] }],
          });
        } catch (err) {
          probeError = String(err);
        }
      }
      return {
        ua: navigator.userAgent,
        hasLanguageModel: typeof lm !== "undefined",
        availability,
        probeError,
      };
    });
    console.log(`G24 real browser: ${JSON.stringify(real)}`);
    expect(real.ua).toMatch(/Chrome\//);

    await page.addInitScript(LM_INIT);
    await activateDb(page);
    await waitRegisterSeed(page);

    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("assistant-model")) requests.push(r.url());
    });

    const sampleReport = (await getReports(page)).find(
      (r) => (r as { isSample?: boolean }).isSample
    ) as Record<string, any>;
    expect(sampleReport).toBeTruthy();
    await page.goto(`/#/report/${sampleReport.id}`);
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });

    // Shipped flag "rules": L0 only, no L1 section, adapter chunk never fetched.
    await page.getByTestId("diary-assistant").click();
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-mode")).toHaveText("Rules · offline");
    await page.getByTestId("assistant-action-briefing").click();
    await expect(page.getByTestId("assistant-answer")).toBeVisible();
    await expect(page.getByTestId("assistant-l1")).toHaveCount(0);
    await expect(page.getByTestId("assistant-l1-checking")).toHaveCount(0);
    await expect(page.getByTestId("assistant-action-tidy")).toHaveCount(0);
    await expect(page.getByTestId("assistant-input")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(requests, "rules flag never fetches the model chunk").toEqual([]);

    // Kill switch "off": every entry point disappears, still no fetch.
    await setFlag(page, "off");
    await page.goto(`/#/report/${sampleReport.id}`);
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("diary-assistant")).toHaveCount(0);
    await page.goto("/#/register");
    await expect(
      page.getByTestId(`register-item-${SAMPLE_ITEM}-${SAMPLE_LOC}`)
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("register-assistant")).toHaveCount(0);
    await page.goto("/#/overview");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("overview-assistant")).toHaveCount(0);
    expect(requests).toEqual([]);

    // Flag "on-device" but the runtime probe reports unavailable: the
    // adapter chunk loads to probe, then L1 stays hidden and L0 still works.
    await setFlag(page, "on-device");
    await lm(page, { availability: "unavailable" });
    await page.goto("/#/overview");
    await expect(page.getByTestId(SAMPLE_CARD)).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("overview-assistant").click();
    await expect(dialog).toBeVisible();
    await expect.poll(() => requests.length).toBeGreaterThan(0);
    await expect(page.getByTestId("assistant-l1-checking")).toHaveCount(0);
    await expect(page.getByTestId("assistant-l1")).toHaveCount(0);
    await expect(page.getByTestId("assistant-action-tidy")).toHaveCount(0);
    await expect(page.getByTestId("assistant-mode")).toHaveText("Rules · offline");
    await page.getByTestId("assistant-action-order").click();
    await expect(page.getByTestId("assistant-answer-text")).toHaveText(SAMPLE_ORDER);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // No Prompt API at all (mock disabled): same quiet fallback.
    await page.evaluate(() => localStorage.setItem("pavecon.test.lm", "none"));
    await page.reload();
    await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("overview-assistant")).toBeVisible({ timeout: 20_000 });
    expect(await page.evaluate(() => typeof (window as any).LanguageModel)).toBe("undefined");
    await page.getByTestId("overview-assistant").click();
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-l1-checking")).toHaveCount(0);
    await expect(page.getByTestId("assistant-l1")).toHaveCount(0);
    await expect(page.getByTestId("assistant-action-tidy")).toHaveCount(0);
    await page.getByTestId("assistant-action-briefing").click();
    await expect(page.getByTestId("assistant-answer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("G24 downloadable model — user-gesture download with progress, tidy and summarise drafts, Use this text with Undo", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.addInitScript(LM_INIT);
    await activateDb(page);
    await waitRegisterSeed(page);
    await setFlag(page, "on-device");
    await lm(page, { availability: "downloadable", progressDelayMs: 60 });

    const sampleReport = (await getReports(page)).find(
      (r) => (r as { isSample?: boolean }).isSample
    ) as Record<string, any>;
    await page.goto(`/#/report/${sampleReport.id}`);
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });

    // A messy note typed in the diary.
    await openSection(page, "sec-wip");
    const wip = page.locator("#sec-wip textarea");
    await wip.fill(NOTE);

    await page.getByTestId("diary-assistant").click();
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-mode")).toHaveText("Rules · offline");
    await expect(page.getByTestId("assistant-l1")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("assistant-l1-state")).toHaveText(
      "The model can be downloaded once, then works offline on this device."
    );
    await expect(page.getByTestId("assistant-model-prepare")).toHaveText(
      "Download on-device model"
    );
    await expect(page.getByTestId("assistant-input")).toHaveCount(0);

    // User gesture starts the download; progress is shown, then available.
    await page.getByTestId("assistant-model-prepare").click();
    const progress = page.getByTestId("assistant-download-progress");
    await expect(progress).toBeVisible();
    await expect(progress).toContainText(/Downloading… \d+%/);
    await expect(page.getByTestId("assistant-l1-ready")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("assistant-download-progress")).toHaveCount(0);
    await expect(page.getByTestId("assistant-mode")).toHaveText("On-device · offline");
    const st = await lmState(page);
    expect(st.lastCreate).toMatchObject({ hasMonitor: true, hasSignal: true });
    expect(st.lastCreate.expectedInputs).toEqual([{ type: "text", languages: ["en"] }]);
    expect(st.lastCreate.expectedOutputs).toEqual([{ type: "text", languages: ["en"] }]);
    // The L1 input is prefilled from the diary note.
    await expect(page.getByTestId("assistant-input")).toHaveValue(NOTE);

    // Tidy: labelled draft with before/after; the note is untouched until Use.
    await page.getByTestId("assistant-action-tidy").click();
    await expect(page.getByTestId("text-draft")).toBeVisible();
    await expect(page.getByTestId("text-draft-label")).toHaveText("Draft from assistant");
    await expect(page.getByTestId("text-draft-before")).toHaveText(NOTE);
    await expect(page.getByTestId("text-draft-after")).toHaveText(TIDY_TEXT);
    await expect(wip).toHaveValue(NOTE);
    let prompts = (await lmState(page)).prompts;
    let last = prompts[prompts.length - 1]!;
    expect(last.kind).toBe("tidy");
    expect(last.text).toContain(NOTE);
    expect(last.constraint).toBe(null);
    expect(last.hasSignal).toBe(true);

    // Use this text → notes updated, Undo puts the original back.
    await page.getByTestId("text-draft-use").click();
    await expect(page.getByTestId("text-draft")).toHaveCount(0);
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "Notes updated from the assistant draft. The original is in Undo."
    );
    await expect(wip).toHaveValue(TIDY_TEXT);
    await expect(page.getByTestId("undo-snackbar")).toBeVisible();
    await page.getByRole("button", { name: "Undo last change" }).click();
    await expect(wip).toHaveValue(NOTE);
    await expect(page.getByTestId("undo-snackbar")).toHaveCount(0);

    // Summarise: a separate labelled draft; Discard leaves the note alone.
    await page.getByTestId("assistant-action-summarise").click();
    await expect(page.getByTestId("text-draft-after")).toHaveText(SUMMARY_TEXT);
    await expect(page.getByTestId("text-draft-label")).toHaveText("Draft from assistant");
    prompts = (await lmState(page)).prompts;
    last = prompts[prompts.length - 1]!;
    expect(last.kind).toBe("summarise");
    expect(last.constraint).toBe(null);
    await page.getByTestId("text-draft-discard").click();
    await expect(page.getByTestId("text-draft")).toHaveCount(0);
    await expect(wip).toHaveValue(NOTE);

    // Closing the sheet destroys the session and returns focus to the opener.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await lmState(page)).destroyCalls).toBeGreaterThan(0);
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("diary-assistant");
  });

  test("G24 note to movement — draft validated against the catalogue, Confirm is the only write, Edit fixes negative stock", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.addInitScript(LM_INIT);
    await activateDb(page);
    await waitRegisterSeed(page);
    await setFlag(page, "on-device");
    const { yard, blocks } = await addYardAndBlocks(page);

    const rows = async () =>
      (await readStore(page, "stockMovements"))
        .filter((m) => m.itemId === blocks.id && m.locationId === yard.id)
        .sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));
    const before = (await rows()).length;

    await page.getByTestId("register-assistant").click();
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-l1-ready")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("assistant-mode")).toHaveText("On-device · offline");
    const card = page.getByTestId("confirm-draft");
    await expect(card).toHaveCount(0);

    // Note → model draft (schema-constrained) → confirm card, nothing written.
    await page.getByTestId("assistant-input").fill("received 40 pcs blocks at yard");
    await page.getByTestId("assistant-action-note").click();
    await expect(card).toBeVisible();
    await expect(page.getByTestId("draft-label")).toHaveText("Draft from assistant");
    await expect(page.getByTestId("draft-view-type")).toHaveText("Delivery");
    await expect(page.getByTestId("draft-view-item")).toHaveText("Blocks");
    await expect(page.getByTestId("draft-view-qty")).toHaveText("40 pcs");
    await expect(page.getByTestId("draft-view-location")).toHaveText("Yard");
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "Draft from the on-device model — check it before saving."
    );
    let st = await lmState(page);
    let last = st.prompts[st.prompts.length - 1]!;
    expect(last.kind).toBe("draft");
    expect(last.constraint).toMatchObject({
      required: ["type", "item", "qty", "location"],
      additionalProperties: false,
    });
    expect(last.text).toContain("Blocks (pcs)");
    expect(last.text).toContain("Locations: Yard");
    expect(last.text).not.toMatch(/Sample cement|Sample Site/);
    expect((await rows()).length).toBe(before);

    // Discard leaves no trace.
    await page.getByTestId("draft-discard").click();
    await expect(card).toHaveCount(0);
    expect((await rows()).length).toBe(before);

    // Run again and Confirm: exactly one receipt movement is saved.
    await page.getByTestId("assistant-action-note").click();
    await expect(card).toBeVisible();
    await page.getByTestId("draft-confirm").click();
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "Saved Delivery · 40 pcs at Yard."
    );
    await expect(card).toHaveCount(0);
    await expect.poll(async () => (await rows()).length).toBe(before + 1);
    const saved = (await rows())[(await rows()).length - 1]!;
    expect(saved).toMatchObject({
      type: "receipt",
      qty: 40,
      unit: "pcs",
      note: "From note: received 40 pcs blocks at yard",
    });

    // Issue 80 against 60 on hand: the ledger refuses; the draft stays open.
    await lm(page, {
      responses: {
        tidy: TIDY_TEXT,
        summarise: SUMMARY_TEXT,
        draft: JSON.stringify({
          type: "issue",
          item: "Blocks",
          qty: 80,
          unit: "pcs",
          location: "Yard",
        }),
      },
    });
    await page.getByTestId("assistant-input").fill("issued 80 pcs blocks at yard");
    await page.getByTestId("assistant-action-note").click();
    await expect(card).toBeVisible();
    await expect(page.getByTestId("draft-view-type")).toHaveText("Issue");
    await page.getByTestId("draft-confirm").click();
    await expect(page.getByTestId("draft-error")).toHaveText(
      "Not enough stock on hand for that issue — edit the draft or use the movement sheet."
    );
    expect((await rows()).length).toBe(before + 1);

    // Edit: quantity 80 → 10; Confirm then saves one issue and updates stock.
    await page.getByTestId("draft-edit").click();
    await page.getByTestId("draft-qty").fill("10");
    await page.getByTestId("draft-edit").click();
    await expect(page.getByTestId("draft-view-qty")).toHaveText("10 pcs");
    await page.getByTestId("draft-confirm").click();
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "Saved Issue · 10 pcs at Yard."
    );
    await expect.poll(async () => (await rows()).length).toBe(before + 2);
    const bal = (await readStore(page, "stockBalances")).find(
      (b) => b.itemId === blocks.id && b.locationId === yard.id
    )!;
    expect(bal.onHand).toBe(50);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("G24 bad model output, quantity mismatch, unknown item and timeout — rejected with a reason, rules fallback draft, abort on close", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.addInitScript(LM_INIT);
    await activateDb(page);
    await waitRegisterSeed(page);
    await setFlag(page, "on-device");
    const { yard, blocks } = await addYardAndBlocks(page);
    const rows = async () =>
      (await readStore(page, "stockMovements")).filter(
        (m) => m.itemId === blocks.id && m.locationId === yard.id
      );
    const before = (await rows()).length;

    await page.getByTestId("register-assistant").click();
    const dialog = page.getByRole("dialog", { name: "Assistant" });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-l1-ready")).toBeVisible({ timeout: 20_000 });
    const input = page.getByTestId("assistant-input");
    const card = page.getByTestId("confirm-draft");
    const error = page.getByTestId("assistant-l1-error");

    // 1. Malformed JSON → rejected; fixed-pattern fallback makes a labelled draft.
    await lm(page, { promptMode: "raw", rawResponse: "{ not json at all" });
    await input.fill("received 5 pcs blocks at yard");
    await page.getByTestId("assistant-action-note").click();
    await expect(card).toBeVisible();
    await expect(page.getByTestId("draft-view-qty")).toHaveText("5 pcs");
    await expect(page.getByTestId("draft-view-item")).toHaveText("Blocks");
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "Draft made from a fixed pattern — check it before saving."
    );
    expect((await rows()).length).toBe(before);
    await page.getByTestId("draft-discard").click();

    // 2. Model invents a quantity not in the note → rejected; fallback keeps 5.
    await lm(page, {
      rawResponse: JSON.stringify({
        type: "receipt",
        item: "Blocks",
        qty: 99,
        unit: "pcs",
        location: "Yard",
      }),
    });
    await input.fill("received 5 pcs blocks at yard");
    await page.getByTestId("assistant-action-note").click();
    await expect(card).toBeVisible();
    await expect(page.getByTestId("draft-view-qty")).toHaveText("5 pcs");
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "Draft made from a fixed pattern — check it before saving."
    );
    await page.getByTestId("draft-discard").click();

    // 3. Unknown item → rejected; the rules parser will not guess either.
    await lm(page, {
      rawResponse: JSON.stringify({
        type: "receipt",
        item: "Timber",
        qty: 5,
        unit: "pcs",
        location: "Yard",
      }),
    });
    await input.fill("received 5 timber at yard");
    await page.getByTestId("assistant-action-note").click();
    await expect(error).toHaveText(
      "The model named an item that is not in the stock list. Couldn't read that note — use Add movement in the register."
    );
    await expect(card).toHaveCount(0);
    // L0 still works after a failed draft.
    await page.getByTestId("assistant-action-order").click();
    await expect(page.getByTestId("assistant-answer")).toBeVisible();

    // 4. A number the note does not contain, on a note the rules cannot read.
    await lm(page, {
      rawResponse: JSON.stringify({
        type: "receipt",
        item: "Blocks",
        qty: 77,
        unit: "pcs",
        location: "Yard",
      }),
    });
    await input.fill("telephoned the office about the pour");
    await page.getByTestId("assistant-action-note").click();
    await expect(error).toHaveText(
      "The model's quantity did not match the note. Couldn't read that note — use Add movement in the register."
    );
    await expect(card).toHaveCount(0);

    // 5. Timeout (the real 20 s cap): the adapter aborts the call itself and
    //    falls back to the fixed-pattern draft instead of hanging.
    await lm(page, { promptMode: "hang" });
    await input.fill("received 5 pcs blocks at yard");
    await page.getByTestId("assistant-action-note").click();
    await expect(page.getByTestId("assistant-action-note")).toHaveText("Reading note…");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("assistant-l1-status")).toHaveText(
      "The model took too long — draft made from a fixed pattern instead."
    );
    await expect(page.getByTestId("draft-view-qty")).toHaveText("5 pcs");
    await page.getByTestId("draft-discard").click();
    expect((await rows()).length).toBe(before);

    // 6. Closing the sheet while a model call is running aborts it.
    await input.fill("some note");
    await page.getByTestId("assistant-action-tidy").click();
    await expect(page.getByTestId("assistant-action-tidy")).toHaveText("Tidying…");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await lmState(page)).aborted).toBeGreaterThan(0);

    // Reopening starts clean: no stale draft, error or status.
    await page.getByTestId("register-assistant").click();
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("assistant-l1-ready")).toBeVisible({ timeout: 20_000 });
    await expect(card).toHaveCount(0);
    await expect(page.getByTestId("assistant-l1-error")).toHaveCount(0);
    await expect(page.getByTestId("assistant-l1-status")).toHaveCount(0);
    await expect(page.getByTestId("assistant-input")).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("G24 quality — unit tests, static checks, lazy chunk absent from initial bundle and precache, axe light/dark, keyboard and 56 px targets", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Mock-adapter and rules unit tests run in the same Node runtime as the gate.
    execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/assistant-model.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );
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
    const confirmSrc = read("src/assistant/ConfirmDraft.tsx");

    // Only the adapter touches the Prompt API; no UA/VRAM/version checks.
    const modelApi = /LanguageModel|languageModel|responseConstraint/;
    const owners = walk(srcDir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => modelApi.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(srcDir, f).replace(/\\/g, "/"));
    expect(owners).toEqual(["assistant/model.ts"]);
    for (const f of walk(path.join(srcDir, "assistant"))) {
      const s = fs.readFileSync(f, "utf8");
      expect(
        s,
        `${path.basename(f)} hardcoded capability check`
      ).not.toMatch(
        /navigator\.userAgent|userAgentData|deviceMemory|hardwareConcurrency|getBattery|requestAdapter|VRAM|vram/i
      );
    }

    // Lazy load only: one dynamic import behind the flag check, no static import.
    expect(sheetSrc).toMatch(/if \(!modelEnabled\(assistantMode\(\)\)\) \{/);
    expect((sheetSrc.match(/void import\("\.\/model"\)/g) ?? []).length).toBe(1);
    const staticImporters = walk(srcDir)
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) =>
        /from\s+["'][^"']*\/model(?:\.ts)?["']/.test(fs.readFileSync(f, "utf8"))
      )
      .map((f) => path.relative(srcDir, f));
    expect(staticImporters).toEqual([]);

    // Confirm is the only write path; the adapter and pure modules cannot write.
    expect((sheetSrc.match(/recordMovement\(/g) ?? []).length).toBe(1);
    expect(confirmSrc).toMatch(/onClick=\{onConfirm\}/);
    for (const f of [
      "ConfirmDraft.tsx",
      "validate.ts",
      "draft.ts",
      "context.ts",
      "guard.ts",
      "model.ts",
      "router.ts",
    ]) {
      expect(read(`src/assistant/${f}`), `${f} write import`).not.toMatch(
        /register\/ledger|from "\.\.\/db"|dexie/
      );
    }
    for (const f of walk(path.join(srcDir, "assistant"))) {
      const s = fs.readFileSync(f, "utf8");
      expect(s, `${path.basename(f)} network`).not.toMatch(
        /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/
      );
      expect(s, `${path.basename(f)} writes`).not.toMatch(
        /\.(put|add|bulkPut|bulkAdd|delete|update|clear)\(/
      );
    }

    // No hard-coded colours, gradients, motion or new fonts in the L1 UI.
    for (const [name, src] of [
      ["ConfirmDraft.tsx", confirmSrc],
      ["AssistantSheet.tsx", sheetSrc],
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
      expect(src, `${name} font`).not.toMatch(
        /font-family\s*:|@font-face|fonts\.googleapis/
      );
    }
    expect(sheetSrc).not.toMatch(/fontFamily:\s*"(?!inherit)/);
    expect(confirmSrc).not.toMatch(/fontFamily:/);

    // Bundle: the adapter is its own lazy chunk, absent from the initial
    // bundle, index.html and the service-worker precache manifest.
    const assetsDir = path.resolve(root, "dist", "assets");
    const jsAssets = fs.readdirSync(assetsDir).filter((f) => f.endsWith(".js"));
    const indexAssets = jsAssets.filter((f) => /^index-.*\.js$/.test(f));
    const modelAssets = jsAssets.filter((f) => /^assistant-model-.*\.js$/.test(f));
    expect(indexAssets.length).toBe(1);
    expect(modelAssets.length).toBe(1);
    expect(modelApi.test(read(`dist/assets/${indexAssets[0]}`))).toBe(false);
    expect(modelApi.test(read(`dist/assets/${modelAssets[0]}`))).toBe(true);
    expect(read("dist/index.html")).not.toMatch(/assistant-model/);
    const sw = read("dist/sw.js");
    expect(sw).not.toMatch(/assistant-model/);
    expect(sw).toMatch(/index-.*\.js/);

    // Default flag stays "rules"; entry points gated; diary note wiring.
    const configSrc = read("src/config.ts");
    expect(configSrc).toMatch(/assistant:\s*"rules"\s+as\s+AssistantMode/);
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
    expect(read("src/diary/DiaryScreen.tsx")).toMatch(/noteText=\{r\.wip\}/);
    expect(read("src/diary/DiaryScreen.tsx")).toMatch(/onUseNote=\{useAssistantNote\}/);

    // ---- Runtime: keyboard, targets, axe light + dark ----
    await page.addInitScript(LM_INIT);
    await activateDb(page);
    await waitRegisterSeed(page);
    await setFlag(page, "on-device");
    const { yard, blocks } = await addYardAndBlocks(page);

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
    await expect(page.getByTestId("assistant-l1-ready")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("assistant-mode")).toHaveText("On-device · offline");

    // Keyboard only: Tab order through L0 actions to the L1 input and actions.
    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      order.push(
        await page.evaluate(
          () =>
            document.activeElement?.getAttribute("data-testid") ??
            document.activeElement?.getAttribute("aria-label") ??
            ""
        )
      );
    }
    expect(order).toEqual([
      "assistant-action-briefing",
      "assistant-action-order",
      "assistant-action-variance",
      "assistant-input",
      "assistant-action-tidy",
      "assistant-action-summarise",
    ]);

    // Targets: every visible button in the dialog at least 48 px; the L1
    // actions and Confirm are chips (56 px tall).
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
      "assistant-action-tidy",
      "assistant-action-summarise",
      "assistant-action-note",
    ]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box!.height, `${id} height`).toBeGreaterThanOrEqual(56);
      expect(box!.width, `${id} width`).toBeGreaterThanOrEqual(48);
    }

    await scan(page, "L1 sheet (light)");

    // Note → draft with the keyboard: Tab from the input to the action, Enter.
    await page.getByTestId("assistant-input").focus();
    await page.keyboard.type("received 40 pcs blocks at yard");
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("assistant-action-tidy");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("assistant-action-note");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("confirm-draft")).toBeVisible();
    await expect(page.getByTestId("draft-view-item")).toHaveText("Blocks");
    await expect(page.getByTestId("draft-view-location")).toHaveText("Yard");
    const confirmBox = await page.getByTestId("draft-confirm").boundingBox();
    expect(confirmBox!.height).toBeGreaterThanOrEqual(56);
    await scan(page, "confirm draft (light)");

    // Edit mode: selects and quantity input are labelled and pass axe.
    await page.getByTestId("draft-edit").click();
    await expect(page.getByTestId("draft-qty")).toBeVisible();
    await scan(page, "confirm draft edit (light)");
    await page.getByTestId("draft-edit").click();

    // Dark theme: confirm card, then the text draft card.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "confirm draft (dark)");
    await page.getByTestId("draft-discard").click();
    await expect(page.getByTestId("confirm-draft")).toHaveCount(0);
    await page.getByTestId("assistant-action-tidy").click();
    await expect(page.getByTestId("text-draft")).toBeVisible();
    await expect(page.getByTestId("text-draft-label")).toHaveText("Draft from assistant");
    await scan(page, "text draft (dark)");
    await page.getByTestId("text-draft-discard").click();
    await expect(page.getByTestId("text-draft")).toHaveCount(0);

    // Escape closes and returns focus to the opener.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid"))
      )
      .toBe("overview-assistant");
    // Nothing was saved by any of the drafts above.
    expect(
      (await readStore(page, "stockMovements")).filter(
        (m) => m.itemId === blocks.id && m.locationId === yard.id
      ).length
    ).toBe(1);
    expect(TODAY_ISO).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
