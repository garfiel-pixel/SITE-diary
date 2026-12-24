/* G29 — report ingest: submit a diary + photos to the Worker, signed report
   receipt, team diaries merged on sync, and the diary exception rules shown
   on the cloud screen. The API is mocked at the network boundary (page.route)
   so the gate drives the real editor, Dexie rows and fetch wrapper. */
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createHash } from "node:crypto";
import {
  activateDb,
  getReportForDate,
  openSection,
  setRecordedBy,
  startBlankReport,
  TODAY_ISO,
  waitSaved,
} from "./helpers";

const CLOUD_KEY = "pavecon.cloud";
const PHOTO_BYTES = [0xff, 0xd8, 0xff, 0xe0, 9, 8, 7];
const PHOTO_SHA = createHash("sha256").update(Buffer.from(PHOTO_BYTES)).digest("hex");

type ApiReply = { status: number; body: unknown };
interface ApiCall {
  method: string;
  path: string;
  auth: string | undefined;
  body: any;
}
interface MockState {
  calls: ApiCall[];
  submit?: (body: any) => ApiReply;
  receipt?: (body: any) => ApiReply;
  pull?: () => ApiReply;
  exceptions?: () => ApiReply;
}

function storedResults(body: any): any[] {
  const out: any[] = [];
  for (const i of body.items ?? []) out.push({ kind: "item", clientId: i.id, status: "stored" });
  for (const l of body.locations ?? []) out.push({ kind: "location", clientId: l.id, status: "stored" });
  for (const l of body.levels ?? []) out.push({ kind: "level", clientId: l.id, status: "stored" });
  for (const m of body.movements ?? []) out.push({ kind: "movement", clientId: m.clientId, status: "stored", id: m.id });
  for (const c of body.counts ?? []) out.push({ kind: "count", clientId: c.clientId, status: "stored", id: c.id });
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
    state.calls.push({ method, path: url.pathname + url.search, auth: req.headers().authorization, body });
    const reply = (r: ApiReply) =>
      route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.body) });
    const p = url.pathname;
    if (method === "POST" && p === "/api/reports") {
      return reply(
        state.submit
          ? state.submit(body)
          : {
              status: 201,
              body: {
                ok: true,
                report: {
                  id: body.id,
                  siteId: body.siteId,
                  date: body.date,
                  revision: 1,
                  status: body.status,
                  payload: body.payload,
                  photoCount: (body.photos ?? []).length,
                },
              },
            }
      );
    }
    if (method === "POST" && p === "/api/receipts") {
      return reply(
        state.receipt
          ? state.receipt(body)
          : {
              status: 201,
              body: {
                ok: true,
                receipt: {
                  id: "rc-1",
                  kind: body.kind,
                  sourceId: body.sourceId,
                  revision: body.revision,
                  siteId: body.siteId,
                },
              },
            }
      );
    }
    if (method === "POST" && p === "/api/sync/push") {
      return reply({ status: 200, body: { ok: true, results: storedResults(body), balances: [] } });
    }
    if (method === "GET" && p === "/api/sync/pull") {
      return reply(
        state.pull
          ? state.pull()
          : { status: 200, body: { ok: true, serverTime: 5000, since: 0, items: [], locations: [], levels: [], balances: [], movements: [], counts: [], reports: [] } }
      );
    }
    if (method === "GET" && p === "/api/manager/exceptions" && state.exceptions) return reply(state.exceptions());
    if (method === "GET" && p === "/api/receipts") return reply({ status: 200, body: { ok: true, receipts: [] } });
    return reply({ status: 404, body: { ok: false, error: { code: "not_mocked", message: p } } });
  });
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

async function setSession(page: Page, role: "owner" | "pm" | "supervisor", siteIds: string[]) {
  await page.evaluate(
    ({ k, s }) => localStorage.setItem(k, JSON.stringify(s)),
    {
      k: CLOUD_KEY,
      s: {
        baseUrl: "",
        credential: "cred-e2e",
        user: { id: `u-${role}`, displayName: `${role} user`, role, allSites: role === "owner" || role === "pm", siteIds },
        orgId: "org-1",
        since: 0,
        lastSyncAt: null,
      },
    }
  );
}

/** Stores a photo the same way the camera sheet does. */
async function addPhoto(page: Page, reportId: string, bytes: number[], description: string) {
  await page.evaluate(
    async ({ reportId, bytes, description }) => {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("pavecon-site-diary");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("photos", "readwrite");
          tx.objectStore("photos").put({
            id: "ph-e2e-1",
            reportId,
            groupId: null,
            blob: new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
            w: 640,
            h: 480,
            description,
            takenAt: 1700000000000,
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      });
    },
    { reportId, bytes, description }
  );
}

async function addRegisterSite(page: Page, name: string): Promise<Record<string, any>> {
  await page.goto("/#/register");
  await page.getByTestId("register-add-location").click();
  const sheet = page.getByRole("dialog", { name: "Add location" });
  await expect(sheet).toBeVisible();
  await page.getByTestId("add-location-name").fill(name);
  await page.getByTestId("add-location-kind-site").click();
  await page.getByTestId("add-location-save").click();
  await expect(sheet).toBeHidden();
  await expect
    .poll(async () => (await readStore(page, "stockLocations")).some((l) => l.name === name && !l.isSample))
    .toBe(true);
  return (await readStore(page, "stockLocations")).find((l) => l.name === name && !l.isSample)!;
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
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
}

async function scan(page: Page, label: string) {
  await settle(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  if (serious.length) console.log(`G29 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  expect(serious.map((v) => `${v.id} (${v.impact})`), `${label}: serious/critical axe violations`).toEqual([]);
  console.log(`G29 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

test.describe("G29 — report ingest and diary exceptions", () => {
  test("G29 submit — diary + photo reach the office with a signed receipt, and team diaries merge on sync", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);
    // Signed out: no submit button.
    await expect(page.getByTestId("diary-submit")).toHaveCount(0);

    const site = await addRegisterSite(page, "Site Q");

    // A fresh diary for Site Q.
    await page.goto(`/#/report/${TODAY_ISO}`);
    await startBlankReport(page, "Site Q");
    await openSection(page, "sec-wip");
    await page.locator("#sec-wip textarea").fill("Slab poured on grid B.");
    await setRecordedBy(page, "Sam Field");
    await waitSaved(page);
    const report = (await getReportForDate(page, TODAY_ISO))!;
    const reportId = report.id as string;
    expect(report.isSample).toBe(false);
    await expect(page.getByTestId("diary-submit")).toHaveCount(0);

    // A photo on the diary (stored like the camera sheet stores it).
    await addPhoto(page, reportId, PHOTO_BYTES, "Slab on grid B");

    // Signed in as the owner on this device → reload the editor so it sees the session.
    const state: MockState = { calls: [] };
    await mockApi(page, state);
    await setSession(page, "owner", []);
    await page.reload();
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });
    const submit = page.getByTestId("diary-submit");
    await expect(submit).toBeVisible();
    await expect(submit).toHaveText("Submit to office");
    const box = await submit.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(48);

    await submit.click();
    const note = page.getByTestId("diary-submit-note");
    await expect(note).toHaveAttribute("data-state", "ok");
    await expect(note).toContainText("Submitted to Site Q · revision 1 · 1 photo · receipt signed");
    await expect(page.getByTestId("sync-state")).toHaveAttribute("data-state", "uploaded");
    await expect(page.getByTestId("sync-state")).toContainText("Uploaded");
    await expect(page.getByTestId("diary-submit")).toHaveText("Submit to office");

    // What reached the server: the diary payload (no local flags) and the photo bytes.
    const reportCall = state.calls.find((c) => c.path === "/api/reports")!;
    expect(reportCall.method).toBe("POST");
    expect(reportCall.auth).toBe("Bearer cred-e2e");
    expect(reportCall.body.id).toBe(reportId);
    expect(reportCall.body.siteId).toBe(site.id);
    expect(reportCall.body.date).toBe(TODAY_ISO);
    expect(reportCall.body.status).toBe("submitted");
    expect(reportCall.body.recordedBy).toBe("Sam Field");
    expect(reportCall.body.payload.wip).toContain("Slab poured on grid B.");
    expect(reportCall.body.payload.recordedBy).toBe("Sam Field");
    expect(Array.isArray(reportCall.body.payload.materials)).toBe(true);
    expect(reportCall.body.payload).not.toHaveProperty("syncState");
    expect(reportCall.body.payload).not.toHaveProperty("isSample");
    expect(reportCall.body.photos).toHaveLength(1);
    const photo = reportCall.body.photos[0];
    expect(photo.id).toBe("ph-e2e-1");
    expect(photo.mime).toBe("image/jpeg");
    expect(photo.description).toBe("Slab on grid B");
    expect(photo.width).toBe(640);
    expect(photo.height).toBe(480);
    expect(photo.takenAt).toBe(1700000000000);
    expect(Buffer.from(photo.dataBase64, "base64")).toEqual(Buffer.from(PHOTO_BYTES));

    // Then the signed report receipt, with the photo hash attached.
    const receiptCall = state.calls.find((c) => c.path === "/api/receipts")!;
    expect(receiptCall.method).toBe("POST");
    expect(receiptCall.auth).toBe("Bearer cred-e2e");
    expect(receiptCall.body.kind).toBe("report");
    expect(receiptCall.body.sourceId).toBe(reportId);
    expect(receiptCall.body.revision).toBe(1);
    expect(receiptCall.body.siteId).toBe(site.id);
    expect(receiptCall.body.payload.photos).toHaveLength(1);
    expect(receiptCall.body.payload.photos[0].id).toBe("ph-e2e-1");
    expect(receiptCall.body.attachmentHashes).toEqual([PHOTO_SHA]);

    // The local report is marked uploaded.
    const stored = (await readStore(page, "reports")).find((r) => r.id === reportId)!;
    expect(stored.syncState).toBe("uploaded");

    await page.emulateMedia({ colorScheme: "light" });
    await scan(page, "editor submitted (light)");

    // Sync on the cloud screen: a team diary comes back and merges; the diary rules show in the queue.
    const teamReport = {
      id: "rep-team",
      siteId: site.id,
      date: TODAY_ISO,
      shift: "day",
      project: "Riverside",
      site: "Site X",
      status: "submitted",
      revision: 1,
      recordedBy: "Pat",
      recordedAt: 100,
      updatedAt: 600,
      submittedBy: "u-pm",
      receivedAt: 700,
      payload: {
        project: "Riverside",
        site: "Site X",
        shift: "day",
        wip: "Team diary from Site X",
        equipment: [],
        materials: [],
        workforce: { groups: ["Own crew", "Subcontractors"], a: [], b: [] },
        weather: { am: null, pm: null },
        timeLost: { reason: null, hours: 0 },
        visitors: "",
        instructions: "",
        toolbox: null,
        recordedBy: "Pat",
        recordedAt: 100,
      },
      payloadHash: "h",
      photoCount: 2,
    };
    state.pull = () => ({
      status: 200,
      body: {
        ok: true,
        serverTime: 9000,
        since: 0,
        items: [],
        locations: [],
        levels: [],
        balances: [],
        movements: [],
        counts: [],
        reports: [teamReport],
      },
    });
    state.exceptions = () => ({
      status: 200,
      body: {
        ok: true,
        count: 2,
        rules: { varianceThreshold: 0, backdateDays: 7, unreceivedHours: 24, missingDiaryDays: 7, draftHours: 48 },
        exceptions: [
          {
            id: `missing_diary:${site.id}`,
            rule: "missing_diary",
            siteId: site.id,
            entityType: "site",
            entityId: site.id,
            message: "Site Q — no diary submitted in the last 7 days.",
            href: "#/report",
          },
          {
            id: "stuck_draft:rep-draft",
            rule: "stuck_draft",
            siteId: site.id,
            entityType: "report",
            entityId: "rep-draft",
            message: "Draft diary for Site Q on 2026-12-22 has not been submitted for 60 h.",
            href: "#/date/2026-12-22",
          },
        ],
      },
    });

    await page.goto("/#/cloud");
    await expect(page.getByTestId("cloud-screen")).toBeVisible();
    await page.getByTestId("cloud-sync-now").click();
    await expect(page.getByTestId("cloud-message")).toContainText("Synced —");
    await expect(page.getByTestId("cloud-message")).toContainText("1 team diary merged");
    const pulledTeam = (await readStore(page, "reports")).find((r) => r.id === "rep-team")!;
    expect(pulledTeam).toBeTruthy();
    expect(pulledTeam.syncState).toBe("uploaded");
    expect(pulledTeam.isSample).toBe(false);
    expect(pulledTeam.wip).toBe("Team diary from Site X");

    await page.getByTestId("cloud-team-refresh").click();
    await expect(page.getByTestId("cloud-exception-missing_diary")).toContainText("Missing diary");
    await expect(page.getByTestId("cloud-exception-missing_diary")).toContainText(
      "Site Q — no diary submitted in the last 7 days."
    );
    await expect(page.getByTestId("cloud-exception-stuck_draft")).toContainText("Stuck draft");
    await expect(page.getByTestId("cloud-exception-stuck_draft")).toContainText(
      "Draft diary for Site Q on 2026-12-22 has not been submitted for 60 h."
    );

    await scan(page, "cloud team with diary rules (light)");
    await page.emulateMedia({ colorScheme: "dark" });
    await scan(page, "cloud team with diary rules (dark)");
  });

  test("G29 submit — refuses without a matching site, surfaces server errors, retries, and hides for read-only roles", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await activateDb(page);
    await startBlankReport(page, "Nowhere");
    await openSection(page, "sec-wip");
    await page.locator("#sec-wip textarea").fill("No register site yet.");
    await setRecordedBy(page, "Sam Field");
    await waitSaved(page);
    const reportId = (await getReportForDate(page, TODAY_ISO))!.id as string;

    const state: MockState = { calls: [] };
    await mockApi(page, state);
    await setSession(page, "owner", []);
    await page.reload();
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });
    const submit = page.getByTestId("diary-submit");
    await expect(submit).toBeVisible();

    // No register location matches "Nowhere": refused locally, nothing sent.
    await submit.click();
    const note = page.getByTestId("diary-submit-note");
    await expect(note).toHaveAttribute("data-state", "error");
    await expect(note).toContainText("No matching site in the register");
    expect(state.calls.length).toBe(0);
    await expect(page.getByTestId("sync-state")).not.toHaveAttribute("data-state", "uploaded");

    // Add the matching register site, then a server refusal surfaces and leaves the diary saved.
    const site = await addRegisterSite(page, "Nowhere");
    state.submit = () => ({
      status: 403,
      body: { ok: false, error: { code: "forbidden_site", message: "That site is outside your scope." } },
    });
    await page.goto(`/#/report/${reportId}`);
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("diary-submit")).toBeVisible();
    await page.getByTestId("diary-submit").click();
    await expect(page.getByTestId("diary-submit-note")).toHaveAttribute("data-state", "error");
    await expect(page.getByTestId("diary-submit-note")).toContainText("forbidden_site: That site is outside your scope.");
    const failedCall = state.calls.find((c) => c.path === "/api/reports")!;
    expect(failedCall.body.siteId).toBe(site.id);
    expect(state.calls.filter((c) => c.path === "/api/receipts")).toHaveLength(0);
    expect((await readStore(page, "reports")).find((r) => r.id === reportId)!.syncState).not.toBe("uploaded");

    // Retry succeeds: no photos, revision 1, receipt signed.
    state.submit = undefined;
    await page.getByTestId("diary-submit").click();
    await expect(page.getByTestId("diary-submit-note")).toHaveAttribute("data-state", "ok");
    await expect(page.getByTestId("diary-submit-note")).toContainText("Submitted to Nowhere · revision 1 · 0 photos · receipt signed");
    expect(state.calls.filter((c) => c.path === "/api/reports")).toHaveLength(2);
    expect(state.calls.filter((c) => c.path === "/api/receipts")).toHaveLength(1);
    expect((await readStore(page, "reports")).find((r) => r.id === reportId)!.syncState).toBe("uploaded");

    // Read-only roles (PM) do not get the submit button.
    await setSession(page, "pm", []);
    await page.reload();
    await expect(page.locator("#sec-project")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("diary-submit")).toHaveCount(0);
  });
});
