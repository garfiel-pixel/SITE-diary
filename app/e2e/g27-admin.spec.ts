/* G27 — owner "Team & admin" page (#/admin): invite generation with role and
   site scope, one-time code card, invite + people revocation, audit log and
   balance rebuild. The Worker API is mocked at the network boundary; the
   server contract itself is covered by the worker tests (api.test.ts). */
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { activateDb } from "./helpers";

const CLOUD_KEY = "pavecon.cloud";

type ApiReply = { status: number; body: unknown };
interface ApiCall {
  method: string;
  path: string;
  auth: string | undefined;
  body: any;
}
interface Invite {
  id: string;
  role: string;
  allSites: boolean;
  siteIds: string[];
  displayName: string | null;
  emailHint: string | null;
  expiresAt: number;
  redeemedAt: number | null;
  redeemedUserId: string | null;
  revokedAt: number | null;
  codeHint: string;
  createdBy: string;
  createdAt: number;
  reason: string;
}
interface Member {
  id: string;
  userId: string;
  displayName: string;
  emailHint: string | null;
  role: string;
  allSites: boolean;
  siteIds: string[];
  status: "active" | "revoked";
  createdAt: number;
  revokedAt: number | null;
  devices: number;
  lastSeenAt: number | null;
}

interface AdminMock {
  calls: ApiCall[];
  invites: Invite[];
  members: Member[];
  audit: { id: string; action: string; actorKind: string; entityType: string; entityId: string; createdAt: number; detail: Record<string, unknown> }[];
  redeem: (body: any) => ApiReply;
  codeCounter: number;
}

function baseMock(over: Partial<AdminMock> = {}): AdminMock {
  const now = Date.now();
  return {
    calls: [],
    invites: [],
    members: [
      {
        id: "mem-owner",
        userId: "u-owner",
        displayName: "Ada Owner",
        emailHint: null,
        role: "owner",
        allSites: true,
        siteIds: [],
        status: "active",
        createdAt: now - 86_400_000,
        revokedAt: null,
        devices: 1,
        lastSeenAt: now,
      },
      {
        id: "mem-sam",
        userId: "u-sam",
        displayName: "Sam — Site X",
        emailHint: "sam@pavecon",
        role: "supervisor",
        allSites: false,
        siteIds: ["site-x"],
        status: "active",
        createdAt: now - 3600_000,
        revokedAt: null,
        devices: 1,
        lastSeenAt: now - 60_000,
      },
    ],
    audit: [
      {
        id: "aud-1",
        action: "invite.redeem",
        actorKind: "user",
        entityType: "invite",
        entityId: "inv-0",
        createdAt: now - 3600_000,
        detail: { role: "supervisor" },
      },
    ],
    redeem: () => ({
      status: 200,
      body: {
        ok: true,
        deviceCredential: "cred-ada",
        deviceId: "dev-ada",
        orgId: "org-1",
        user: { id: "u-owner", displayName: "Ada Owner", role: "owner", allSites: true, siteIds: [] },
      },
    }),
    codeCounter: 0,
    ...over,
  };
}

async function mockApi(page: Page, state: AdminMock) {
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
      route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.body) });
    const ok = (b: unknown) => reply({ status: 200, body: { ok: true, ...(b as object) } });
    const p = url.pathname;
    const now = Date.now();

    if (method === "POST" && p === "/api/auth/redeem") return reply(state.redeem(body));
    if (method === "POST" && p === "/api/auth/logout") return ok({});

    if (method === "GET" && p === "/api/admin/invites") return ok({ invites: state.invites });
    if (method === "POST" && p === "/api/admin/invites") {
      state.codeCounter += 1;
      const n = state.codeCounter;
      const code = `SD-AAA${n}-BBBB-CCC${n}`;
      const invite: Invite = {
        id: `inv-${n}`,
        role: body.role,
        allSites: !!body.allSites,
        siteIds: Array.isArray(body.siteIds) ? body.siteIds : [],
        displayName: body.displayName ?? null,
        emailHint: body.emailHint ?? null,
        expiresAt: now + (body.expiresInHours ?? 72) * 3600_000,
        redeemedAt: null,
        redeemedUserId: null,
        revokedAt: null,
        codeHint: code.slice(-4),
        createdBy: "u-owner",
        createdAt: now,
        reason: body.reason ?? "",
      };
      state.invites.unshift(invite);
      state.audit.unshift({
        id: `aud-new-${n}`,
        action: "invite.create",
        actorKind: "device",
        entityType: "invite",
        entityId: invite.id,
        createdAt: now,
        detail: { role: invite.role, allSites: invite.allSites, siteIds: invite.siteIds },
      });
      return ok({ invite, code });
    }
    const revInv = p.match(/^\/api\/admin\/invites\/([^/]+)\/revoke$/);
    if (method === "POST" && revInv) {
      const id = decodeURIComponent(revInv[1]!);
      const inv = state.invites.find((i) => i.id === id);
      if (!inv) return reply({ status: 404, body: { ok: false, error: { code: "not_found", message: "Invite not found." } } });
      inv.revokedAt = now;
      state.audit.unshift({
        id: `aud-rev-${id}`,
        action: "invite.revoke",
        actorKind: "device",
        entityType: "invite",
        entityId: id,
        createdAt: now,
        detail: {},
      });
      return ok({ id, revokedAt: now });
    }
    if (method === "GET" && p === "/api/admin/memberships") return ok({ members: state.members });
    const revMem = p.match(/^\/api\/admin\/memberships\/([^/]+)\/revoke$/);
    if (method === "POST" && revMem) {
      const id = decodeURIComponent(revMem[1]!);
      const m = state.members.find((x) => x.id === id);
      if (!m) return reply({ status: 404, body: { ok: false, error: { code: "not_found", message: "Membership not found." } } });
      if (m.userId === "u-owner") {
        return reply({ status: 409, body: { ok: false, error: { code: "cannot_revoke_self", message: "You cannot revoke your own access." } } });
      }
      m.status = "revoked";
      m.revokedAt = now;
      m.devices = 0;
      state.audit.unshift({
        id: `aud-mem-${id}`,
        action: "membership.revoke",
        actorKind: "device",
        entityType: "membership",
        entityId: id,
        createdAt: now,
        detail: { role: m.role },
      });
      return ok({ id, revokedAt: now });
    }
    if (method === "GET" && p === "/api/admin/sites") {
      return ok({
        sites: [
          { id: "site-x", name: "Site X", kind: "site", active: true },
          { id: "yard", name: "Yard", kind: "yard", active: true },
        ],
      });
    }
    if (method === "GET" && p === "/api/admin/audit") return ok({ audit: state.audit });
    if (method === "POST" && p === "/api/admin/rebuild") {
      state.audit.unshift({
        id: "aud-rebuild",
        action: "balances.rebuild",
        actorKind: "device",
        entityType: "org",
        entityId: "org-1",
        createdAt: now,
        detail: { rows: 2, mismatches: 1 },
      });
      return ok({
        rows: [
          { itemId: "cement", locationId: "site-x", onHand: 10, movementSeq: 1 },
          { itemId: "blocks", locationId: "yard", onHand: 20, movementSeq: 1 },
        ],
        mismatches: [{ itemId: "cement", locationId: "site-x", live: 9, rebuilt: 10 }],
      });
    }
    return reply({ status: 404, body: { ok: false, error: { code: "not_mocked", message: p } } });
  });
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
  if (serious.length) console.log(`G27 ${label} FAIL:`, JSON.stringify(serious, null, 2));
  expect(
    serious.map((v) => `${v.id} (${v.impact})`),
    `${label}: serious/critical axe violations`
  ).toEqual([]);
  console.log(`G27 ${label}: 0 serious/critical (${results.violations.length} total)`);
}

async function signInOwner(page: Page) {
  await page.goto("/#/cloud");
  await expect(page.getByTestId("cloud-screen")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("cloud-code").fill("SD-OWNER-0000-0001");
  await page.getByTestId("cloud-redeem").click();
  await expect(page.getByTestId("cloud-user")).toContainText("Ada Owner");
  await expect(page.getByTestId("cloud-screen")).toBeVisible();
}

test.describe("G27 — owner team & admin page", () => {
  test("G27 admin — generate a scoped code, see it once, revoke an invite and a person, audit, rebuild", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await activateDb(page);

    const state = baseMock();
    await mockApi(page, state);
    await signInOwner(page);

    // The owner sees the admin chip; nobody else gets it (checked in test 2).
    await expect(page.getByTestId("cloud-admin")).toBeVisible();
    await page.getByTestId("cloud-admin").click();
    await expect(page.getByTestId("admin-screen")).toBeVisible();
    await expect(page).toHaveURL(/#\/admin$/);
    await expect(page).toHaveTitle("Team & admin — Pave-Con");

    // Lists load on mount: people (no revoke on yourself), invites empty, sites as chips.
    await expect(page.getByTestId("admin-members")).toBeVisible();
    await expect(page.getByTestId("admin-member-mem-owner")).toContainText("Ada Owner · Owner (you)");
    await expect(page.getByTestId("admin-member-revoke-mem-owner")).toHaveCount(0);
    await expect(page.getByTestId("admin-member-mem-sam")).toContainText("Sam — Site X · Supervisor");
    await expect(page.getByTestId("admin-member-mem-sam")).toContainText("1 device");
    await expect(page.getByTestId("admin-invites-empty")).toBeVisible();
    await expect(page.getByTestId("admin-site-site-x")).toBeVisible();
    await expect(page.getByTestId("admin-site-yard")).toBeVisible();
    await expect(page.getByTestId("admin-audit-row")).toHaveCount(1);
    await expect(page.getByTestId("admin-audit-row").first()).toContainText("invite.redeem");

    // Scoped invite: no site chosen → refused locally, nothing sent.
    const callsBefore = state.calls.length;
    await page.getByTestId("admin-generate").click();
    await expect(page.getByTestId("admin-error")).toContainText("Pick at least one site");
    expect(state.calls.length).toBe(callsBefore);

    await page.getByTestId("admin-site-site-x").click();
    await expect(page.getByTestId("admin-site-site-x")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("admin-name").fill("Sam — Site X");
    await page.getByTestId("admin-expiry").fill("72");
    await page.getByTestId("admin-reason").fill("new storekeeper");
    await page.getByTestId("admin-generate").click();

    // The code card appears once with the code and a plain summary.
    await expect(page.getByTestId("admin-code-card")).toBeVisible();
    await expect(page.getByTestId("admin-code")).toHaveText("SD-AAA1-BBBB-CCC1");
    await expect(page.getByTestId("admin-code-summary")).toContainText("Supervisor · site-x · expires");
    await expect(page.getByTestId("admin-message")).toContainText("shown once");
    await page.getByTestId("admin-code-copy").click();
    await expect(page.getByTestId("admin-code-copy")).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("SD-AAA1-BBBB-CCC1");
    const createCall = state.calls.find((c) => c.method === "POST" && c.path === "/api/admin/invites")!;
    expect(createCall.auth).toBe("Bearer cred-ada");
    expect(createCall.body).toEqual({
      role: "supervisor",
      allSites: false,
      siteIds: ["site-x"],
      displayName: "Sam — Site X",
      expiresInHours: 72,
      reason: "new storekeeper",
    });
    await page.getByTestId("admin-code-dismiss").click();
    await expect(page.getByTestId("admin-code-card")).toHaveCount(0);

    // The new invite is listed as active and can be revoked before use.
    const row = page.getByTestId("admin-invite-inv-1");
    await expect(row).toHaveAttribute("data-state", "active");
    await expect(row).toContainText("Sam — Site X · Supervisor");
    await expect(row).toContainText("site-x");
    await expect(row).toContainText("••••-CCC1");
    await expect(row).toContainText("Reason: new storekeeper");
    await page.getByTestId("admin-invite-revoke-inv-1").click();
    await expect(row).toHaveAttribute("data-state", "revoked");
    await expect(page.getByTestId("admin-invite-revoke-inv-1")).toHaveCount(0);
    await expect(page.getByTestId("admin-message")).toContainText("Invite revoked");

    // All sites needs the second confirmation before the button unlocks.
    await page.getByTestId("admin-scope-all").click();
    await expect(page.getByTestId("admin-allsites-confirm")).toBeVisible();
    await expect(page.getByTestId("admin-generate")).toBeDisabled();
    await page.getByTestId("admin-allsites-confirm").check();
    await expect(page.getByTestId("admin-generate")).toBeEnabled();
    await page.getByTestId("admin-role").selectOption("pm");
    // The all-sites confirmation resets after each code, so it is needed again.
    await expect(page.getByTestId("admin-generate")).toBeDisabled();
    await page.getByTestId("admin-allsites-confirm").check();
    await page.getByTestId("admin-generate").click();
    await expect(page.getByTestId("admin-code")).toHaveText("SD-AAA2-BBBB-CCC2");
    const createAll = state.calls.filter((c) => c.method === "POST" && c.path === "/api/admin/invites")[1]!;
    expect(createAll.body.allSites).toBe(true);
    expect(createAll.body.siteIds).toEqual([]);
    expect(createAll.body.role).toBe("pm");
    // Picking "owner" forces all sites and disables the scope toggle.
    await page.getByTestId("admin-role").selectOption("owner");
    await expect(page.getByTestId("admin-scope-all")).toBeDisabled();
    await expect(page.getByTestId("admin-scope-sites")).toBeDisabled();

    // People: revoke Sam's access; his row flips to revoked and loses the button.
    const sam = page.getByTestId("admin-member-mem-sam");
    await expect(sam).toHaveAttribute("data-state", "active");
    await page.getByTestId("admin-member-revoke-mem-sam").click();
    await expect(sam).toHaveAttribute("data-state", "revoked");
    await expect(sam).toContainText("0 devices");
    await expect(page.getByTestId("admin-member-revoke-mem-sam")).toHaveCount(0);
    await expect(page.getByTestId("admin-message")).toContainText("Sam — Site X's access was revoked");
    const revCall = state.calls.find((c) => c.path === "/api/admin/memberships/mem-sam/revoke")!;
    expect(revCall.method).toBe("POST");
    expect(revCall.auth).toBe("Bearer cred-ada");

    // Rebuild balances: two-step confirm, then the result line.
    await page.getByTestId("admin-rebuild").click();
    await expect(page.getByTestId("admin-rebuild-confirm")).toBeVisible();
    await page.getByTestId("admin-rebuild-confirm").click();
    await expect(page.getByTestId("admin-rebuild-result")).toHaveText(
      "Checked 2 balance rows · 1 drifted row repaired."
    );
    expect(state.calls.some((c) => c.method === "POST" && c.path === "/api/admin/rebuild")).toBe(true);

    // Refresh reloads the audit log: the actions taken above are listed.
    await page.getByTestId("admin-refresh").click();
    await expect(page.getByTestId("admin-audit")).toContainText("balances.rebuild");
    await expect(page.getByTestId("admin-audit")).toContainText("membership.revoke");

    // Axe: loaded admin page, light then dark.
    await scan(page, "admin loaded (light)");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "admin loaded (dark)");
  });

  test("G27 admin — signed-out and non-owner gates, targets, keyboard, static checks and unit tests", async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // Unit tests for the client admin API live in scripts/cloud.test.ts.
    const unit = execFileSync(
      process.execPath,
      ["--test", "--experimental-strip-types", "scripts/cloud.test.ts"],
      { encoding: "utf8", timeout: 120_000 }
    );
    expect(unit).toMatch(/pass [1-9][0-9]*/);
    expect(unit).toMatch(/fail 0/);

    const root = process.cwd();
    const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
    const adminSrc = read("src/cloud/AdminScreen.tsx");
    const apiSrc = read("src/cloud/api.ts");
    const routeSrc = read("src/lib/route.ts");
    const appSrc = read("src/App.tsx");
    const cloudSrc = read("src/cloud/CloudScreen.tsx");

    // Tokens only: no hard-coded colours, gradients, blur, motion or fonts.
    for (const [name, src] of [
      ["AdminScreen.tsx", adminSrc],
      ["api.ts", apiSrc],
    ] as const) {
      expect(src, `${name} hard-coded colour`).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
      expect(src, `${name} gradient/glass`).not.toMatch(/gradient\(|backdrop-filter|backdropFilter|\bblur\(/);
      expect(src, `${name} motion`).not.toMatch(/\banimation\s*:|\btransition\s*:|@keyframes/);
      expect(src, `${name} font`).not.toMatch(/font-family\s*:|@font-face|fonts\.googleapis/);
    }
    // One network module: AdminScreen never calls fetch or hard-codes /api/.
    expect(adminSrc).not.toMatch(/\bfetch\s*\(/);
    expect(adminSrc).not.toMatch(/["'`]\/api\//);
    expect(adminSrc).not.toMatch(/localStorage/);
    expect(adminSrc).toMatch(/from "\.\/api"/);

    // Routing + entry points.
    expect(routeSrc).toMatch(/const RE_ADMIN = \/\^\\\/admin\$\//);
    expect(routeSrc).toMatch(/export function openAdmin\(\)/);
    // AdminScreen is code-split (route-level lazy chunk), still wired to the route.
    expect(appSrc).toMatch(/import\("\.\/cloud\/AdminScreen"\)/);
    expect(appSrc).toMatch(/route\.screen === "admin" \?/);
    expect(appSrc).toMatch(/Team & admin — Pave-Con/);
    expect(cloudSrc).toMatch(/data-testid="cloud-admin"/);
    expect(cloudSrc).toMatch(/roleCan\(session\.user\.role, "invite"\)/);

    await activateDb(page);
    const state = baseMock();
    await mockApi(page, state);

    // Signed out: the page asks the owner to sign in first and sends nothing.
    await page.goto("/#/admin");
    await expect(page.getByTestId("admin-screen")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("admin-needs-owner")).toBeVisible();
    await expect(page.getByTestId("admin-generate")).toHaveCount(0);
    expect(state.calls.filter((c) => c.path.startsWith("/api/admin/"))).toEqual([]);
    await page.getByTestId("admin-go-cloud").click();
    await expect(page).toHaveURL(/#\/cloud$/);

    // A project manager signed in on this device: no admin chip, owners-only card.
    state.redeem = () => ({
      status: 200,
      body: {
        ok: true,
        deviceCredential: "cred-pat",
        deviceId: "dev-pat",
        orgId: "org-1",
        user: { id: "u-pm", displayName: "Pat PM", role: "pm", allSites: true, siteIds: [] },
      },
    });
    await page.getByTestId("cloud-code").fill("SD-PM-0000-0000-0002");
    await page.getByTestId("cloud-redeem").click();
    await expect(page.getByTestId("cloud-user")).toContainText("Pat PM");
    await expect(page.getByTestId("cloud-admin")).toHaveCount(0);
    await page.goto("/#/admin");
    await expect(page.getByTestId("admin-denied")).toBeVisible();
    await expect(page.getByTestId("admin-denied")).toContainText("Owners only");
    await expect(page.getByTestId("admin-denied")).toContainText("Pat PM · Project manager");
    await expect(page.getByTestId("admin-generate")).toHaveCount(0);
    expect(state.calls.filter((c) => c.path.startsWith("/api/admin/"))).toEqual([]);
    await page.getByTestId("admin-denied-back").click();
    await expect(page).toHaveURL(/#\/cloud$/);
    await page.getByTestId("cloud-sign-out").click();
    await expect(page.getByTestId("cloud-status-pill")).toHaveText("Not signed in");

    // Back as the owner: keyboard order, targets, axe light + dark.
    state.redeem = baseMock().redeem;
    await signInOwner(page);
    await page.getByTestId("cloud-admin").click();
    await expect(page.getByTestId("admin-invite-form")).toBeVisible();
    await expect(page.getByTestId("admin-members")).toBeVisible();

    await page.getByTestId("admin-back").focus();
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("admin-name");
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("admin-role");
    await page.keyboard.press("Tab");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("admin-scope-sites");

    const small = await page.evaluate(() => {
      const out: { id: string; h: number; w: number }[] = [];
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="admin-screen"] button, [data-testid="admin-screen"] input, [data-testid="admin-screen"] select, [data-testid="admin-screen"] a'
        )
      )) {
        if (el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 48 || r.width < 48) {
          out.push({ id: el.getAttribute("data-testid") ?? el.textContent ?? "", h: r.height, w: r.width });
        }
      }
      return out;
    });
    expect(small).toEqual([]);
    const genBox = await page.getByTestId("admin-generate").boundingBox();
    expect(genBox!.height).toBeGreaterThanOrEqual(56);

    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");
    await scan(page, "admin (light)");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
    await scan(page, "admin (dark)");
  });
});
