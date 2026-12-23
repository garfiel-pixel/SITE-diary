import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  activateDb,
  TODAY_ISO,
  fillNewReportSheet,
  getPhotos,
  getReports,
  iso,
  openSection,
  startBlankReport,
  waitSaved,
} from "./helpers";
import type { Page } from "@playwright/test";

const ARTIFACTS = path.resolve(process.cwd(), "..", "artifacts");

function reportIdFromUrl(page: Page): string {
  const id = page.url().split("#/report/")[1];
  if (!id) throw new Error(`not on a report route: ${page.url()}`);
  return id;
}

async function openLanding(page: Page, date: string) {
  await page.goto(`#/date/${date}`);
  await expect(page.getByTestId("date-landing-heading")).toBeVisible({ timeout: 10_000 });
}

async function openReport(page: Page, id: string) {
  await page.goto(`#/report/${id}`);
  await expect(page.locator("#sec-project")).toBeVisible({ timeout: 10_000 });
}

async function addPerson(page: Page, name: string, role: string) {
  await openSection(page, "sec-workforce");
  const wf = page.locator("#sec-workforce");
  await wf.getByRole("tab", { name: /Own crew/ }).click();
  await page.getByTestId("add-person").click();
  const sheet = page.getByRole("dialog", { name: "Add person" });
  await expect(sheet).toBeVisible();
  await sheet.getByTestId("person-name").fill(name);
  await sheet.getByTestId("person-role").fill(role);
  await sheet.getByTestId("save-person").click();
  await expect(wf).toContainText(name);
}

function tomorrowOf(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return iso(new Date(y!, m! - 1, d! + 1));
}

test.describe("G18 — multi-site diary", () => {
  test("two sites on the same date each keep their own URL and content", async ({ page }) => {
    test.setTimeout(120_000);
    await activateDb(page);

    await startBlankReport(page, "Site X");
    const idX = reportIdFromUrl(page);
    await openSection(page, "sec-wip");
    await page.locator("#sec-wip textarea").fill("Site X work");
    await waitSaved(page);

    await openLanding(page, TODAY_ISO);
    await page.getByTestId("new-report-date").click();
    await fillNewReportSheet(page, { site: "Site Y" });
    const idY = reportIdFromUrl(page);
    expect(idY).not.toBe(idX);
    await openSection(page, "sec-wip");
    await page.locator("#sec-wip textarea").fill("Site Y work");
    await waitSaved(page);

    const today = (await getReports(page)).filter((r) => r.date === TODAY_ISO);
    expect(today.map((r) => r.site).sort()).toEqual(["Site X", "Site Y"]);
    for (const r of today) {
      expect(r.shift).toBe("day");
      expect(r.siteKeyVersion).toBe(1);
      expect(r.siteKey).toBe(
        `hatfield road rehabilitation::${String(r.site).toLowerCase()}`
      );
    }

    // Home groups both under the same date.
    await page.goto("#/");
    await expect(page.getByTestId(`home-date-${TODAY_ISO}`)).toContainText("2 reports");
    const rows = page.locator(`[data-testid="home-row-${TODAY_ISO}"]`);
    await expect(rows).toHaveCount(2);
    const rowX = rows.filter({ hasText: "Site X" });
    await expect(rowX).toHaveCount(1);
    await expect(rowX).toContainText("Hatfield Road Rehabilitation · Day shift");
    await expect(rows.filter({ hasText: "Site Y" })).toHaveCount(1);

    // Day landing lists both.
    await openLanding(page, TODAY_ISO);
    await expect(page.getByTestId("date-landing-heading")).not.toHaveText(
      "No report for this date yet"
    );
    await expect(page.getByTestId(`landing-report-${idX}`)).toContainText("Site X");
    await expect(page.getByTestId(`landing-report-${idY}`)).toContainText("Site Y");

    // Each opens by its own URL and reload keeps it.
    await page.getByTestId(`landing-report-${idX}`).click();
    await expect(page).toHaveURL(new RegExp(`#/report/${idX}$`));
    await openSection(page, "sec-wip");
    await expect(page.locator("#sec-wip textarea")).toHaveValue("Site X work");
    await page.reload();
    await expect(page.locator("#sec-project")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/report/${idX}$`));
    await openSection(page, "sec-wip");
    await expect(page.locator("#sec-wip textarea")).toHaveValue("Site X work");

    await page.goto(`#/report/${idY}`);
    await expect(page.locator("#sec-project")).toBeVisible();
    await openSection(page, "sec-wip");
    await expect(page.locator("#sec-wip textarea")).toHaveValue("Site Y work");
    await page.reload();
    await expect(page).toHaveURL(new RegExp(`#/report/${idY}$`));
    await openSection(page, "sec-wip");
    await expect(page.locator("#sec-wip textarea")).toHaveValue("Site Y work");
  });

  test("duplicate day slot is blocked with Open existing; night shift is allowed", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await activateDb(page);

    await startBlankReport(page, "Site X");
    const dayId = reportIdFromUrl(page);

    // Same site, date and shift is blocked.
    await openLanding(page, TODAY_ISO);
    await page.getByTestId("new-report-date").click();
    await expect(page.getByTestId("new-report-site")).toBeVisible();
    await page.getByTestId("new-report-site").fill("Site X");
    await page.getByTestId("new-report-start").click();
    await expect(page.getByTestId("new-report-clash")).toBeVisible();
    await expect(page.getByTestId("new-report-clash")).toContainText(
      "Site X already has a day report"
    );
    await page.getByTestId("clash-open-existing").click();
    await expect(page).toHaveURL(new RegExp(`#/report/${dayId}$`));
    await expect(page.locator("#sec-project")).toBeVisible();
    expect((await getReports(page)).filter((r) => r.date === TODAY_ISO)).toHaveLength(1);

    // The clash offers a night shift, which is a different slot.
    await openLanding(page, TODAY_ISO);
    await page.getByTestId("new-report-date").click();
    await page.getByTestId("new-report-site").fill("Site X");
    await page.getByTestId("new-report-start").click();
    await expect(page.getByTestId("new-report-clash")).toBeVisible();
    await page.getByTestId("clash-use-night").click();
    await expect(page.locator("#sec-project")).toBeVisible();
    const nightId = reportIdFromUrl(page);
    expect(nightId).not.toBe(dayId);
    await expect(page.getByTestId("report-shift-night")).toHaveAttribute(
      "aria-checked",
      "true"
    );
    await waitSaved(page);

    // A duplicate night slot is blocked and does not offer night again.
    await openLanding(page, TODAY_ISO);
    await page.getByTestId("new-report-date").click();
    await page.getByTestId("new-report-site").fill("Site X");
    await page.getByTestId("new-report-shift-night").click();
    await page.getByTestId("new-report-start").click();
    await expect(page.getByTestId("new-report-clash")).toContainText(
      "already has a night report"
    );
    await expect(page.getByTestId("clash-use-night")).toHaveCount(0);
    await page.getByTestId("clash-cancel").click();
    await page.keyboard.press("Escape");
    await expect(page.locator('.k-sheet[data-open="true"]')).toBeHidden({
      timeout: 5_000,
    });

    // Day first, then night.
    const ordered = page.locator(
      `[data-testid="landing-report-${dayId}"], [data-testid="landing-report-${nightId}"]`
    );
    await expect(ordered).toHaveCount(2);
    await expect(ordered.nth(0)).toContainText("Day shift");
    await expect(ordered.nth(1)).toContainText("Night shift");

    const today = (await getReports(page)).filter((r) => r.date === TODAY_ISO);
    expect(today).toHaveLength(2);
    expect(today.find((r) => r.id === nightId)?.shift).toBe("night");
    expect(today.find((r) => r.id === dayId)?.shift).toBe("day");
  });

  test("copy carries only the same site and never weather, wip or toolbox", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await activateDb(page);

    // Site X today: one person, one machine, weather and wip.
    await startBlankReport(page, "Site X");
    const xId = reportIdFromUrl(page);
    await addPerson(page, "Xavier Site", "Raker");
    await openSection(page, "sec-equipment");
    await page.getByRole("button", { name: "Add Paver", exact: true }).click();
    await expect(page.locator("#sec-equipment")).toContainText("Paver");
    await openSection(page, "sec-weather");
    await page.getByRole("radio", { name: "A.M. Clear", exact: true }).click();
    await openSection(page, "sec-wip");
    await page.locator("#sec-wip textarea").fill("WIP Site X");
    await waitSaved(page);

    // Site Y today: a different person.
    await openLanding(page, TODAY_ISO);
    await page.getByTestId("new-report-date").click();
    await fillNewReportSheet(page, { site: "Site Y" });
    await addPerson(page, "Yara Site", "Steel fixer");
    await waitSaved(page);

    // New report for Site X tomorrow, "Copy last at this site".
    const tomorrow = tomorrowOf(TODAY_ISO);
    await openLanding(page, tomorrow);
    await page.getByTestId("new-report-date").click();
    await page.getByTestId("new-report-site").fill("Site X");
    await page.getByTestId("new-report-copy").click();
    await page.getByTestId("new-report-start").click();
    await expect(page.locator("#sec-project")).toBeVisible();
    const copyId = reportIdFromUrl(page);
    await waitSaved(page);

    const today = await getReports(page);
    const srcX = today.find((r) => r.id === xId) as Record<string, any>;
    const copy = today.find((r) => r.id === copyId) as Record<string, any>;
    expect(copy.date).toBe(tomorrow);
    expect(copy.site).toBe("Site X");
    expect(copy.siteKey).toBe(srcX.siteKey);
    expect(copy.workforce.a.map((p: { name: string }) => p.name)).toEqual(["Xavier Site"]);
    expect(copy.workforce.b).toEqual([]);
    expect(copy.equipment.map((e: { name: string }) => e.name)).toEqual(["Paver"]);
    expect(copy.workforce.a[0].id).not.toBe(srcX.workforce.a[0].id);
    expect(copy.equipment[0].id).not.toBe(srcX.equipment[0].id);
    expect(copy.weather).toEqual({ am: null, pm: null });
    expect(copy.wip).toBe("");
    expect(copy.materials).toEqual([]);
    expect(copy.toolbox).toBeNull();

    // The day landing copy button offers exactly one site and copies that site.
    await openLanding(page, tomorrow);
    const copyBtn = page.getByTestId("copy-from-yesterday");
    await expect(copyBtn).toBeVisible();
    const label = await copyBtn.innerText();
    const offered = ["Site X", "Site Y"].filter((s) => label.includes(s));
    expect(offered, `copy button label: ${label}`).toHaveLength(1);
    await copyBtn.click();
    await expect(page.locator("#sec-project")).toBeVisible();
    const openedId = reportIdFromUrl(page);
    await waitSaved(page);

    const after = (await getReports(page)).filter((r) => r.date === tomorrow);
    const opened = after.find((r) => r.id === openedId) as Record<string, any>;
    expect(opened.site).toBe(offered[0]);
    const expectedPerson = offered[0] === "Site X" ? "Xavier Site" : "Yara Site";
    expect(opened.workforce.a.map((p: { name: string }) => p.name)).toEqual([
      expectedPerson,
    ]);
    expect(opened.wip).toBe("");
    expect(opened.weather).toEqual({ am: null, pm: null });
    const otherSite = offered[0] === "Site X" ? "Site Y" : "Site X";
    expect(after.filter((r) => r.site === otherSite && r.id !== copyId)).toHaveLength(0);
  });

  test("legacy date links resolve for 0, 1 and 2 reports", async ({ page }) => {
    test.setTimeout(120_000);
    await activateDb(page);
    const D = "2026-09-09";

    // Zero reports → day landing.
    await page.goto(`#/report/${D}`);
    await expect(page).toHaveURL(new RegExp(`#/date/${D}$`));
    await expect(
      page.getByRole("heading", { name: "No report for this date yet", level: 2 })
    ).toBeVisible();

    // One report → its id route.
    await page.getByTestId("new-report-date").click();
    await fillNewReportSheet(page, { site: "Site X", date: D });
    const id1 = reportIdFromUrl(page);
    await page.goto(`#/report/${D}`);
    await expect(page).toHaveURL(new RegExp(`#/report/${id1}$`));
    await expect(page.locator("#sec-project")).toBeVisible();

    // Two reports → day landing listing both.
    await openLanding(page, D);
    await page.getByTestId("new-report-date").click();
    await fillNewReportSheet(page, { site: "Site Y", date: D });
    await page.goto(`#/report/${D}`);
    await expect(page).toHaveURL(new RegExp(`#/date/${D}$`));
    const reports = (await getReports(page)).filter((r) => r.date === D);
    expect(reports).toHaveLength(2);
    await expect(page.locator('[data-testid^="landing-report-"]')).toHaveCount(2);
    for (const r of reports) {
      await expect(page.getByTestId(`landing-report-${r.id}`)).toBeVisible();
    }
  });

  test("rename clash aborts and keeps the old name, key and row", async ({ page }) => {
    test.setTimeout(120_000);
    await activateDb(page);

    await startBlankReport(page, "Site X");
    const xId = reportIdFromUrl(page);
    await openLanding(page, TODAY_ISO);
    await page.getByTestId("new-report-date").click();
    await fillNewReportSheet(page, { site: "Site Y" });
    const yId = reportIdFromUrl(page);

    await openReport(page, xId);
    const before = (await getReports(page)).find((r) => r.id === xId)!;
    expect(before.site).toBe("Site X");
    expect(before.siteKey).toBe("hatfield road rehabilitation::site x");

    // "site-y" normalises to the same key as Site Y → clash, revert.
    const siteInput = page.locator('input[aria-label="Site"]');
    await expect(siteInput).toHaveValue("Site X");
    await siteInput.fill("site-y");
    await siteInput.blur();
    const clash = page.getByTestId("slot-clash");
    await expect(clash).toBeVisible({ timeout: 10_000 });
    await expect(clash).toContainText("already has a day report");
    await expect(siteInput).toHaveValue("Site X");
    const afterClash = (await getReports(page)).find((r) => r.id === xId)!;
    expect(afterClash.site).toBe("Site X");
    expect(afterClash.siteKey).toBe(before.siteKey);
    expect(afterClash.siteKeyVersion).toBe(1);

    // Open existing navigates to the report holding the slot.
    await page.getByTestId("slot-clash-open").click();
    await expect(page).toHaveURL(new RegExp(`#/report/${yId}$`));
    await expect(page.locator("#sec-project")).toBeVisible();

    // Keep old name closes the sheet; the row stays as it was.
    await openReport(page, xId);
    const input2 = page.locator('input[aria-label="Site"]');
    await input2.fill("Site Y");
    await input2.blur();
    await expect(page.getByTestId("slot-clash")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("slot-clash-keep").click();
    await expect(page.getByTestId("slot-clash")).toBeHidden();
    await waitSaved(page);
    const afterKeep = (await getReports(page)).find((r) => r.id === xId)!;
    expect(afterKeep.site).toBe("Site X");
    expect(afterKeep.siteKey).toBe(before.siteKey);

    // Clearing the site is refused with a visible note; previous site kept.
    await input2.fill("");
    await input2.blur();
    await expect(page.getByTestId("slot-note")).toBeVisible({ timeout: 10_000 });
    await expect(input2).toHaveValue("Site X");
    const afterBlank = (await getReports(page)).find((r) => r.id === xId)!;
    expect(afterBlank.site).toBe("Site X");
    expect(afterBlank.siteKey).toBe(before.siteKey);
  });

  test("a stale tab's content autosave never writes slot fields", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await activateDb(page);
    await startBlankReport(page, "Site X");
    const idX = reportIdFromUrl(page);

    // Second tab loads the same report while it is still "Site X".
    const stale = await context.newPage();
    await openReport(stale, idX);
    await expect(stale.locator('input[aria-label="Site"]')).toHaveValue("Site X");

    // First tab renames the site.
    const siteInput = page.locator('input[aria-label="Site"]');
    await siteInput.fill("Site X Renamed");
    await siteInput.blur();
    await waitSaved(page);
    await expect
      .poll(async () => (await getReports(page)).find((r) => r.id === idX)?.site)
      .toBe("Site X Renamed");

    // Stale tab edits content only (no slot edit by the user).
    await openSection(stale, "sec-wip");
    await stale.locator("#sec-wip textarea").fill("stale tab content");
    await stale.waitForTimeout(1_200);

    const row = (await getReports(page)).find((r) => r.id === idX)!;
    expect(row.site).toBe("Site X Renamed");
    expect(row.siteKey).toBe("hatfield road rehabilitation::site x renamed");
    expect(row.shift).toBe("day");
    expect(row.date).toBe(TODAY_ISO);
    expect(row.siteKeyVersion).toBe(1);
    expect(row.wip).toBe("stale tab content");
    await stale.close();
  });

  test("updateReportSlot() is the only writer of slot fields and shares one transaction", async () => {
    const dbSrc = fs.readFileSync(path.resolve(process.cwd(), "src/db.ts"), "utf8");
    const diarySrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/diary/DiaryScreen.tsx"),
      "utf8"
    );

    // Ordinary autosave writes content fields only.
    const contentBlock = dbSrc.slice(
      dbSrc.indexOf("const CONTENT_FIELDS"),
      dbSrc.indexOf("export function todayISO")
    );
    for (const key of ["project", "site", "siteKey", "siteKeyVersion", "date", "shift"]) {
      expect(contentBlock, `saveReportContent must not write ${key}`).not.toMatch(
        new RegExp(`["']${key}["']`)
      );
    }
    expect(contentBlock).toContain("db.reports.update(r.id, patch");
    expect(contentBlock).toContain('patch[key] = r[key]');

    // updateReportSlot: clash check and write inside one read-write transaction.
    const slotBlock = dbSrc.slice(
      dbSrc.indexOf("export async function updateReportSlot"),
      dbSrc.indexOf("const CONTENT_FIELDS")
    );
    const txAt = slotBlock.indexOf('db.transaction("rw", db.reports');
    const checkAt = slotBlock.indexOf('.where("[siteKey+date+shift]")');
    const putAt = slotBlock.indexOf("await db.reports.put(next)");
    expect(txAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(txAt);
    expect(putAt).toBeGreaterThan(checkAt);
    expect(slotBlock).toContain("siteKey,");
    expect(slotBlock).toContain("siteKeyVersion: SITE_KEY_VERSION");

    // The editor never writes a whole report except restoring a deleted sample,
    // and never patches slot fields directly.
    const puts = diarySrc.match(/db\.reports\.put\([^)]*\)/g) ?? [];
    expect(puts).toEqual(["db.reports.put(deleted)"]);
    expect(diarySrc).not.toMatch(/db\.reports\.update\(/);
    expect(diarySrc).not.toMatch(/db\.reports\.put\(next/);
    expect(diarySrc).toContain("updateReportSlot(next.id");
    expect(diarySrc).toContain("saveReportContent(");

    // Slot fields are only assigned in db.ts (migration, create, slot update).
    const otherSrcFiles = ["src/diary/DiaryScreen.tsx", "src/Home.tsx", "src/diary/DateLanding.tsx", "src/diary/NewReportSheet.tsx"];
    for (const rel of otherSrcFiles) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(src, `${rel} must not call db.reports.put(next)`).not.toMatch(
        /db\.reports\.put\(\s*next\b/
      );
      expect(src, `${rel} must not call db.reports.add`).not.toMatch(/db\.reports\.add\(/);
    }
  });

  test("v2→v3 migration keeps reports and photos, writes the backup and dry-run matches", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    const D1 = "2026-03-01";
    const D2 = "2026-03-02";
    const fixtureReports = [
      {
        id: "r-old-1",
        date: D1,
        project: "Old Project",
        site: "Old Site",
        weather: { am: null, pm: null },
        timeLost: { reason: null, hours: 0 },
        equipment: [],
        materials: [],
        workforce: {
          groups: ["Own crew", "Subcontractors"],
          a: [{ id: "p1", name: "Old Hand", role: "Raker" }],
          b: [],
        },
        wip: "old wip",
        visitors: "",
        instructions: "",
        toolbox: null,
        recordedBy: "Old",
        recordedAt: null,
        isSample: false,
        syncState: "draft",
        updatedAt: 1_700_000_000_000,
      },
      {
        id: "r-old-2",
        date: D2,
        project: "",
        site: "",
        weather: { am: null, pm: null },
        timeLost: { reason: null, hours: 0 },
        equipment: [],
        materials: [],
        workforce: { groups: ["Own crew", "Subcontractors"], a: [], b: [] },
        wip: "",
        visitors: "",
        instructions: "",
        toolbox: null,
        recordedBy: "",
        recordedAt: null,
        isSample: false,
        syncState: "saved",
        updatedAt: 1_700_000_000_001,
      },
    ];

    // Build a real v2 database (IndexedDB version 20) before the app boots.
    await page.goto("/manifest.webmanifest");
    await page.evaluate(async (reports) => {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("pavecon-site-diary", 20);
        req.onupgradeneeded = () => {
          const db = req.result;
          const reportsStore = db.createObjectStore("reports", { keyPath: "id" });
          for (const idx of ["date", "syncState", "updatedAt"]) {
            reportsStore.createIndex(idx, idx);
          }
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
          for (const r of reports) tx.objectStore("reports").put(r);
          tx.objectStore("photos").put({
            id: "ph-old-1",
            reportId: "r-old-1",
            groupId: null,
            blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" }),
            w: 10,
            h: 10,
            description: "old photo",
            takenAt: 1_700_000_000_000,
          });
          tx.objectStore("memo").put({
            kind: "site",
            value: "Old Site",
            uses: 3,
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
    }, fixtureReports);

    // Boot the new build: backup first, then the v2→v3 upgrade.
    await page.goto("/");
    await expect(page.getByTestId("app-header")).toBeVisible({ timeout: 30_000 });

    const reports = await getReports(page);
    expect(reports).toHaveLength(2);
    const a = reports.find((r) => r.id === "r-old-1") as Record<string, any>;
    const b = reports.find((r) => r.id === "r-old-2") as Record<string, any>;
    expect(a.date).toBe(D1);
    expect(a.shift).toBe("day");
    expect(a.siteKey).toBe("old project::old site");
    expect(a.siteKeyVersion).toBe(1);
    expect(a.workforce.a[0].name).toBe("Old Hand");
    expect(a.wip).toBe("old wip");
    expect(b.date).toBe(D2);
    expect(b.shift).toBe("day");
    expect(b.siteKey).toBe("__unassigned__");
    expect(b.siteKeyVersion).toBe(1);

    const photos = await getPhotos(page);
    expect(photos).toHaveLength(1);
    expect(photos[0]!.reportId).toBe("r-old-1");
    expect(photos[0]!.bytes).toBe(4);

    // Home renders both migrated rows (one shows "No site").
    await expect(page.getByTestId(`home-date-${D1}`)).toBeVisible();
    await expect(page.getByTestId(`home-date-${D2}`)).toBeVisible();
    await expect(page.getByTestId(`home-row-${D1}`)).toContainText("Old Site");
    await expect(page.getByTestId(`home-row-${D2}`)).toContainText("No site");

    // Pre-upgrade backup database holds the v2 rows.
    const backup = await page.evaluate(async () => {
      return new Promise<Record<string, any> | null>((resolve) => {
        const req = indexedDB.open("pavecon-site-diary-backup");
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("backups", "readonly");
          const get = tx.objectStore("backups").get("pre-v3");
          get.onsuccess = () => resolve((get.result as Record<string, any>) ?? null);
          get.onerror = () => resolve(null);
        };
      });
    });
    expect(backup).not.toBeNull();
    expect(backup!.fromVersion).toBe(20);
    expect(backup!.data.reports).toHaveLength(2);
    expect(backup!.data.reports.map((r: { id: string }) => r.id).sort()).toEqual([
      "r-old-1",
      "r-old-2",
    ]);
    expect(backup!.data.reports[0].shift).toBeUndefined();
    expect(backup!.data.memo).toHaveLength(1);
    expect(
      backup!.data.settings.some(
        (s: { key: string; value: unknown }) => s.key === "activation" && s.value === "on"
      )
    ).toBe(true);

    // Settings offers the backup as a JSON download.
    await page.getByTestId("open-settings").click();
    const sheet = page.locator('.k-sheet[data-open="true"]');
    await expect(sheet).toBeVisible();
    const downloadBtn = page.getByTestId("download-backup");
    await expect(downloadBtn).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      downloadBtn.click(),
    ]);
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const backupPath = path.join(ARTIFACTS, "g18-pre-v3-backup.json");
    await download.saveAs(backupPath);
    const saved = JSON.parse(fs.readFileSync(backupPath, "utf8"));
    expect(saved.key).toBe("pre-v3");
    expect(saved.fromVersion).toBe(20);
    expect(saved.data.reports).toHaveLength(2);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden({ timeout: 5_000 });

    // The unassigned row can be assigned through updateReportSlot().
    await openReport(page, "r-old-2");
    const siteInput = page.locator('input[aria-label="Site"]');
    await siteInput.fill("Assigned Site");
    await siteInput.blur();
    await waitSaved(page);
    const assigned = (await getReports(page)).find((r) => r.id === "r-old-2")!;
    expect(assigned.site).toBe("Assigned Site");
    expect(assigned.siteKey).toBe("::assigned site");
    expect(assigned.siteKeyVersion).toBe(1);

    // Dry run on the same fixture matches the upgrade and flags no collisions.
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const fixturePath = path.join(ARTIFACTS, "g18-v2-fixture.json");
    fs.writeFileSync(
      fixturePath,
      JSON.stringify({ reports: fixtureReports.map((r) => ({ ...r, date: r.id === "r-old-2" ? D2 : D1 })) }, null, 2)
    );
    const out = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/dry-run-v3.mjs", fixturePath],
      { encoding: "utf8" }
    );
    expect(out).toContain("2 report(s)");
    expect(out).toContain("r-old-1");
    expect(out).toContain("old project::old site");
    expect(out).toContain("__unassigned__");
    expect(out).toContain("no slot collisions");

    // Two rows in the same slot are flagged before upgrading.
    const collisionPath = path.join(ARTIFACTS, "g18-v2-collision.json");
    fs.writeFileSync(
      collisionPath,
      JSON.stringify({
        reports: [
          { ...fixtureReports[0], id: "dup-1" },
          { ...fixtureReports[0], id: "dup-2" },
        ],
      })
    );
    let collisionOut = "";
    try {
      execFileSync(
        process.execPath,
        ["--experimental-strip-types", "scripts/dry-run-v3.mjs", collisionPath],
        { encoding: "utf8" }
      );
    } catch (err) {
      collisionOut = String((err as { stdout?: string }).stdout ?? "");
    }
    expect(collisionOut).toContain("COLLISIONS (1)");
    expect(collisionOut).toContain("dup-1, dup-2");
  });
});
