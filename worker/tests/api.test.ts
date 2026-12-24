/* Cloud API handler tests (C1 + C2, gates GR1–GR5).
   Drives the real Worker fetch handler against an in-memory D1 built from
   worker/schema.sql (node:sqlite) and a storage-backed fake Durable Object. */

import test from "node:test";
import assert from "node:assert/strict";
import worker, { RedemptionGate, type Env } from "../src/index.ts";
import { MemoryD1 } from "./helpers/memory-d1.ts";

const BASE = "https://diary.test";
const BOOT = "boot-secret-test";

type TestEnv = Env & { DB: MemoryD1 };

function makeGate() {
  const stores = new Map<string, Map<string, unknown>>();
  return {
    idFromName(name: string) {
      return { toString: () => name };
    },
    get(id: { toString(): string }) {
      const name = id.toString();
      let store = stores.get(name);
      if (!store) {
        store = new Map<string, unknown>();
        stores.set(name, store);
      }
      const s = store;
      return {
        async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
          const state = {
            storage: {
              async get(k: string) {
                return s.get(k);
              },
              async put(k: string, v: unknown) {
                s.set(k, v);
              },
            },
          };
          const gate = new RedemptionGate(state as never, {} as Env);
          return gate.fetch(new Request(input, init));
        },
      };
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}): TestEnv {
  return {
    DB: new MemoryD1(),
    AUTH_GATE: makeGate() as unknown as Env["AUTH_GATE"],
    CODE_PEPPER: "pepper-test",
    AUDIT_KEY: "audit-key-test",
    BOOTSTRAP_SECRET: BOOT,
    ...overrides,
  } as TestEnv;
}

interface CallOpts {
  body?: unknown;
  bearer?: string;
  cookie?: string;
  headers?: Record<string, string>;
}

interface CallResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
}

async function call(env: Env, method: string, path: string, opts: CallOpts = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = `sd_session=${opts.cookie}`;
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await worker.fetch(new Request(BASE + path, init), env);
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text, headers: res.headers };
}

function cookieFrom(res: CallResult): string {
  const sc = res.headers.get("set-cookie") ?? "";
  const m = /sd_session=([^;]+)/.exec(sc);
  return m ? decodeURIComponent(m[1]!) : "";
}

async function bootstrapOwner(env: TestEnv) {
  const boot = await call(env, "POST", "/api/admin/bootstrap", {
    headers: { "x-bootstrap-secret": BOOT },
    body: { orgName: "Pave-Con", ownerName: "Ada Owner" },
  });
  assert.equal(boot.status, 200, JSON.stringify(boot.body));
  const owner = await call(env, "POST", "/api/auth/redeem", {
    body: { code: boot.body.code, deviceLabel: "Owner phone" },
  });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  return {
    orgId: boot.body.orgId as string,
    bootCode: boot.body.code as string,
    inviteId: boot.body.invite.id as string,
    bearer: owner.body.deviceCredential as string,
    cookie: cookieFrom(owner),
    userId: owner.body.user.id as string,
  };
}

async function inviteUser(
  env: TestEnv,
  ownerBearer: string,
  role: string,
  opts: { allSites?: boolean; siteIds?: string[]; displayName?: string; emailHint?: string; reason?: string; expiresInHours?: number } = {}
) {
  const res = await call(env, "POST", "/api/admin/invites", {
    bearer: ownerBearer,
    body: { role, displayName: `User ${role}`, ...opts },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const redeemed = await call(env, "POST", "/api/auth/redeem", {
    body: { code: res.body.code, deviceLabel: `${role} phone` },
  });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  return {
    invite: res.body.invite,
    code: res.body.code as string,
    bearer: redeemed.body.deviceCredential as string,
    cookie: cookieFrom(redeemed),
    userId: redeemed.body.user.id as string,
    user: redeemed.body.user,
  };
}

const CATALOGUE = {
  items: [
    { id: "cement", name: "Cement", unit: "bags", category: "binders", active: true, createdAt: 1000 },
    { id: "blocks", name: "Blocks", unit: "pcs", category: "masonry", active: true, createdAt: 1000 },
  ],
  locations: [
    { id: "sitex", name: "Site X", kind: "site", active: true, createdAt: 1000 },
    { id: "sitey", name: "Site Y", kind: "site", active: true, createdAt: 1000 },
  ],
  levels: [
    { id: "lvl-1", itemId: "cement", locationId: "sitex", reorderLevel: 20, targetQty: 100, supplier: "BuildCo", active: true, updatedAt: 1000 },
  ],
};

function mv(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    itemId: "cement",
    locationId: "sitex",
    date: "2026-12-23",
    unit: "bags",
    reference: "",
    party: "",
    note: "",
    ...partial,
  };
}

function balMap(res: CallResult): Record<string, [number, number]> {
  return Object.fromEntries((res.body.balances as any[]).map((b) => [`${b.itemId}@${b.locationId}`, [b.onHand, b.movementSeq]]));
}

test("GR2/GR3 API — health, bootstrap, one-time redeem and credential checks", async () => {
  const env = makeEnv();
  const h = await call(env, "GET", "/api/health");
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  assert.equal(h.body.service, "site-diary-api");
  assert.equal(h.body.database, "up");
  assert.equal(h.body.orgs, 0);
  assert.equal(typeof h.body.time, "number");

  // Bootstrap needs the secret, a body, and an empty database.
  assert.equal((await call(env, "POST", "/api/admin/bootstrap", { body: { orgName: "Pave-Con", ownerName: "Ada" } })).status, 403);
  const wrong = await call(env, "POST", "/api/admin/bootstrap", { headers: { "x-bootstrap-secret": "wrong" }, body: { orgName: "Pave-Con", ownerName: "Ada" } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, "forbidden");
  const bad = await call(env, "POST", "/api/admin/bootstrap", { headers: { "x-bootstrap-secret": BOOT }, body: { orgName: "", ownerName: "Ada" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid_shape");
  const boot = await call(env, "POST", "/api/admin/bootstrap", {
    headers: { "x-bootstrap-secret": BOOT },
    body: { orgName: "Pave-Con", ownerName: "Ada Owner", emailHint: "owner@pavecon" },
  });
  assert.equal(boot.status, 200);
  assert.match(boot.body.code, /^SD-/);
  assert.equal(boot.body.invite.role, "owner");
  assert.equal(boot.body.invite.allSites, true);
  const again = await call(env, "POST", "/api/admin/bootstrap", { headers: { "x-bootstrap-secret": BOOT }, body: { orgName: "Second", ownerName: "X" } });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "already_bootstrapped");

  // The plaintext code is never stored — only a peppered hash and the last-4 hint.
  const inv = env.DB.raw("SELECT * FROM invites")[0]!;
  assert.notEqual(inv.code_hash, boot.body.code);
  assert.equal(String(inv.code_hash).length, 64);
  assert.equal(inv.code_hint, String(boot.body.code).slice(-4));
  assert.equal(inv.display_name, "Ada Owner");
  assert.equal(inv.email_hint, "owner@pavecon");
  assert.equal(inv.reason, "bootstrap");
  assert.equal(inv.created_by, "bootstrap");

  // Redeem: unknown code, then the real one (case/space-insensitive), then a replay.
  const nope = await call(env, "POST", "/api/auth/redeem", { body: { code: "SD-AAAA-BBBB-CCCC" } });
  assert.equal(nope.status, 404);
  assert.equal(nope.body.error.code, "invite_invalid");
  const owner = await call(env, "POST", "/api/auth/redeem", {
    body: { code: `  ${String(boot.body.code).toLowerCase()} `, deviceLabel: "Owner phone" },
  });
  assert.equal(owner.status, 200);
  assert.equal(owner.body.orgId, boot.body.orgId);
  assert.equal(owner.body.user.role, "owner");
  assert.equal(owner.body.user.allSites, true);
  assert.deepEqual(owner.body.user.siteIds, []);
  assert.equal(owner.body.user.displayName, "Ada Owner");
  assert.match(owner.body.deviceCredential, /^[0-9a-f]{64}$/);
  assert.equal(typeof owner.body.sessionExpiresAt, "number");
  const setCookie = owner.headers.get("set-cookie")!;
  assert.match(setCookie, /^sd_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+/);
  assert.equal(setCookie.endsWith("; Secure"), true); // https origin gets the Secure flag
  const cookie = cookieFrom(owner);
  assert.equal(cookie.length, 64);
  const bearer = owner.body.deviceCredential as string;
  const userId = owner.body.user.id as string;

  // Raw credentials are never stored — only hashes.
  const dev = env.DB.raw("SELECT * FROM devices")[0]!;
  assert.notEqual(dev.credential_hash, bearer);
  assert.equal(String(dev.credential_hash).length, 64);
  assert.equal(dev.label, "Owner phone");
  assert.equal(dev.user_id, userId);
  const ses = env.DB.raw("SELECT * FROM sessions")[0]!;
  assert.notEqual(ses.token_hash, cookie);
  assert.equal(Number(ses.absolute_expires_at) - Number(ses.created_at), 90 * 24 * 60 * 60 * 1000);

  // Replaying a used code is refused and creates no extra user.
  const replay = await call(env, "POST", "/api/auth/redeem", { body: { code: boot.body.code } });
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, "invite_used");
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM users")[0]!.n, 1);

  // me: bearer, cookie, nothing, garbage.
  const meBearer = await call(env, "GET", "/api/me", { bearer });
  assert.equal(meBearer.status, 200);
  assert.deepEqual(meBearer.body.user, { id: userId, displayName: "Ada Owner", role: "owner", allSites: true, siteIds: [] });
  assert.deepEqual(meBearer.body.org, { id: boot.body.orgId, name: "Pave-Con" });
  assert.equal((await call(env, "GET", "/api/me", { cookie })).status, 200);
  const anon = await call(env, "GET", "/api/me");
  assert.equal(anon.status, 401);
  assert.equal(anon.body.error.code, "unauthenticated");
  const badBearer = await call(env, "GET", "/api/me", { bearer: "f".repeat(64) });
  assert.equal(badBearer.status, 401);
  assert.equal(badBearer.body.error.code, "invalid_credential");
  const badCookie = await call(env, "GET", "/api/me", { cookie: "f".repeat(64) });
  assert.equal(badCookie.status, 401);
  assert.equal(badCookie.body.error.code, "invalid_session");

  // A cookie request slides the idle expiry forward (capped by the absolute ceiling).
  const before = env.DB.raw("SELECT last_seen_at FROM sessions")[0]!;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await call(env, "GET", "/api/me", { cookie })).status, 200);
  const after = env.DB.raw("SELECT last_seen_at, idle_expires_at, absolute_expires_at FROM sessions")[0]!;
  assert.ok(Number(after.last_seen_at) > Number(before.last_seen_at));
  assert.ok(Number(after.idle_expires_at) <= Number(after.absolute_expires_at));

  // Logout revokes the session (cookie dead) but leaves the device credential working.
  const out = await call(env, "POST", "/api/auth/logout", { cookie });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie")!, /^sd_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/);
  assert.equal((await call(env, "GET", "/api/me", { cookie })).body.error.code, "session_revoked");
  assert.equal((await call(env, "GET", "/api/me", { bearer })).status, 200);
  const logoutAudit = env.DB.raw("SELECT * FROM audit_log WHERE action = 'session.revoke'");
  assert.equal(logoutAudit.length, 1);
  assert.equal(logoutAudit[0]!.actor_user_id, userId);

  // A second sign-in: fresh invite → redeem → expired session is refused.
  const second = await call(env, "POST", "/api/admin/invites", { bearer, body: { role: "owner", displayName: "Second owner" } });
  assert.equal(second.status, 200);
  const secondOwner = await call(env, "POST", "/api/auth/redeem", { body: { code: second.body.code } });
  assert.equal(secondOwner.status, 200);
  const cookie2 = cookieFrom(secondOwner);
  env.DB.raw("UPDATE sessions SET idle_expires_at = 0 WHERE id = (SELECT id FROM sessions WHERE revoked_at IS NULL LIMIT 1)");
  const expired = await call(env, "GET", "/api/me", { cookie: cookie2 });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error.code, "session_expired");

  // The Durable Object gate is the atomic arbiter: a claimed invite cannot be redeemed.
  const gated = await call(env, "POST", "/api/admin/invites", { bearer, body: { role: "auditor", allSites: true, displayName: "Gated" } });
  const stub = env.AUTH_GATE.get(env.AUTH_GATE.idFromName("global"));
  const claim = await stub.fetch("https://gate/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inviteId: gated.body.invite.id, ip: "10.0.0.1" }),
  });
  assert.equal(claim.status, 200);
  const gatedRedeem = await call(env, "POST", "/api/auth/redeem", { body: { code: gated.body.code } });
  assert.equal(gatedRedeem.status, 409);
  assert.equal(gatedRedeem.body.error.code, "invite_used");
  assert.equal(env.DB.raw("SELECT redeemed_at FROM invites WHERE id = ?", gated.body.invite.id)[0]!.redeemed_at, null);

  // Missing secrets are reported, never guessed.
  const bare = makeEnv({ CODE_PEPPER: undefined });
  const noPepper = await call(bare, "GET", "/api/me", { bearer: "x" });
  assert.equal(noPepper.status, 500);
  assert.equal(noPepper.body.error.code, "not_configured");
  assert.equal((await call(bare, "GET", "/api/health")).status, 200);
  const noBoot = makeEnv({ BOOTSTRAP_SECRET: undefined });
  const noBootRes = await call(noBoot, "POST", "/api/admin/bootstrap", { body: { orgName: "x", ownerName: "y" } });
  assert.equal(noBootRes.status, 500);
  assert.equal(noBootRes.body.error.code, "not_configured");
  const noPepperBoot = makeEnv({ CODE_PEPPER: undefined });
  const noPepperBootRes = await call(noPepperBoot, "POST", "/api/admin/bootstrap", { headers: { "x-bootstrap-secret": BOOT }, body: { orgName: "x", ownerName: "y" } });
  assert.equal(noPepperBootRes.status, 500);
  assert.equal(noPepperBootRes.body.error.code, "not_configured");
});

test("GR2 API — invite lifecycle, role × site scope and revocation", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);

  // Validation.
  const badRole = await call(env, "POST", "/api/admin/invites", { bearer: owner.bearer, body: { role: "admin", allSites: true } });
  assert.equal(badRole.status, 400);
  assert.equal(badRole.body.error.code, "invalid_role");
  const noSites = await call(env, "POST", "/api/admin/invites", { bearer: owner.bearer, body: { role: "supervisor" } });
  assert.equal(noSites.status, 400);
  assert.equal(noSites.body.error.code, "sites_required");

  // Owner invites always cover all sites; hours are capped at 720.
  const ownerInv = await call(env, "POST", "/api/admin/invites", {
    bearer: owner.bearer,
    body: { role: "owner", allSites: false, siteIds: ["sitex"], displayName: "Second owner", emailHint: "two@pavecon", reason: "cover", expiresInHours: 9999 },
  });
  assert.equal(ownerInv.status, 200);
  assert.equal(ownerInv.body.invite.allSites, true);
  assert.deepEqual(ownerInv.body.invite.siteIds, []);
  const invRow = env.DB.raw("SELECT * FROM invites WHERE id = ?", ownerInv.body.invite.id)[0]!;
  assert.equal(Number(invRow.expires_at) - Number(invRow.created_at), 720 * 3600 * 1000);
  assert.equal(invRow.reason, "cover");
  assert.equal(invRow.created_by, owner.userId);
  assert.equal(invRow.email_hint, "two@pavecon");
  // Default expiry is 72 h.
  const def = await call(env, "POST", "/api/admin/invites", { bearer: owner.bearer, body: { role: "auditor", allSites: true, displayName: "Default" } });
  const defRow = env.DB.raw("SELECT * FROM invites WHERE id = ?", def.body.invite.id)[0]!;
  assert.equal(Number(defRow.expires_at) - Number(defRow.created_at), 72 * 3600 * 1000);

  // The list never exposes the code or its hash.
  const list = await call(env, "GET", "/api/admin/invites", { bearer: owner.bearer });
  assert.equal(list.status, 200);
  assert.equal(list.body.invites.length, 3);
  const listJson = JSON.stringify(list.body);
  assert.equal(listJson.includes(ownerInv.body.code), false);
  assert.equal(listJson.includes("code_hash"), false);
  assert.equal(list.body.invites[0].codeHint, def.body.code.slice(-4));
  assert.deepEqual(list.body.invites[0].siteIds, []);

  // Revoking an unredeemed invite kills it; revoking twice is a 404.
  const toRevoke = await call(env, "POST", "/api/admin/invites", { bearer: owner.bearer, body: { role: "auditor", allSites: true, displayName: "Temp" } });
  const rev = await call(env, "POST", `/api/admin/invites/${toRevoke.body.invite.id}/revoke`, { bearer: owner.bearer });
  assert.equal(rev.status, 200);
  const dead = await call(env, "POST", "/api/auth/redeem", { body: { code: toRevoke.body.code } });
  assert.equal(dead.status, 410);
  assert.equal(dead.body.error.code, "invite_revoked");
  assert.equal((await call(env, "POST", `/api/admin/invites/${toRevoke.body.invite.id}/revoke`, { bearer: owner.bearer })).status, 404);

  // Expired invite.
  const expired = await call(env, "POST", "/api/admin/invites", { bearer: owner.bearer, body: { role: "auditor", allSites: true, displayName: "Late" } });
  env.DB.raw("UPDATE invites SET expires_at = ? WHERE id = ?", Date.now() - 1000, expired.body.invite.id);
  const late = await call(env, "POST", "/api/auth/redeem", { body: { code: expired.body.code } });
  assert.equal(late.status, 410);
  assert.equal(late.body.error.code, "invite_expired");

  // People: supervisor (sitex), pm (all sites), auditor (sitex).
  const sup = await inviteUser(env, owner.bearer, "supervisor", { siteIds: ["sitex"], displayName: "Sam Supervisor" });
  const pm = await inviteUser(env, owner.bearer, "pm", { allSites: true, displayName: "Pat PM" });
  const aud = await inviteUser(env, owner.bearer, "auditor", { siteIds: ["sitex"], displayName: "Ari Auditor" });

  // A redeemed invite cannot be revoked; the invite is bound to the subject id, not an email.
  assert.equal((await call(env, "POST", `/api/admin/invites/${sup.invite.id}/revoke`, { bearer: owner.bearer })).status, 404);
  const supInvite = env.DB.raw("SELECT * FROM invites WHERE id = ?", sup.invite.id)[0]!;
  assert.equal(supInvite.redeemed_user_id, sup.userId);
  const supUser = env.DB.raw("SELECT * FROM users WHERE id = ?", sup.userId)[0]!;
  assert.equal(supUser.email_hint, null);
  assert.equal(supUser.display_name, "Sam Supervisor");
  const supSites = env.DB.raw("SELECT site_id FROM membership_sites WHERE membership_id = (SELECT id FROM memberships WHERE user_id = ?)", sup.userId);
  assert.deepEqual(supSites.map((s) => s.site_id), ["sitex"]);

  // The scoped grant comes back from /api/me.
  const supMe = await call(env, "GET", "/api/me", { bearer: sup.bearer });
  assert.deepEqual(supMe.body.user, { id: sup.userId, displayName: "Sam Supervisor", role: "supervisor", allSites: false, siteIds: ["sitex"] });
  const pmMe = await call(env, "GET", "/api/me", { bearer: pm.bearer });
  assert.equal(pmMe.body.user.allSites, true);
  assert.deepEqual(pmMe.body.user.siteIds, []);

  // Role matrix through the API: forbidden actions are 403 forbidden_action.
  const expectForbidden = async (res: CallResult, code = "forbidden_action") => {
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error.code, code);
  };
  await expectForbidden(await call(env, "POST", "/api/admin/invites", { bearer: sup.bearer, body: { role: "auditor", allSites: true } }));
  await expectForbidden(await call(env, "POST", "/api/admin/invites", { bearer: pm.bearer, body: { role: "auditor", allSites: true } }));
  await expectForbidden(await call(env, "POST", "/api/admin/invites", { bearer: aud.bearer, body: { role: "auditor", allSites: true } }));
  await expectForbidden(await call(env, "GET", "/api/admin/invites", { bearer: pm.bearer }));
  await expectForbidden(await call(env, "POST", "/api/sync/push", { bearer: pm.bearer, body: {} }));
  await expectForbidden(await call(env, "POST", "/api/sync/push", { bearer: aud.bearer, body: {} }));
  await expectForbidden(await call(env, "GET", "/api/manager/exceptions", { bearer: sup.bearer }));
  await expectForbidden(await call(env, "GET", "/api/manager/export", { bearer: sup.bearer }));
  await expectForbidden(await call(env, "POST", "/api/receipts", { bearer: pm.bearer, body: { kind: "report", sourceId: "r", payload: { siteId: "sitex" } } }));
  await expectForbidden(await call(env, "POST", "/api/receipts", { bearer: aud.bearer, body: { kind: "report", sourceId: "r", payload: { siteId: "sitex" } } }));
  await expectForbidden(await call(env, "GET", "/api/admin/audit", { bearer: pm.bearer }));
  await expectForbidden(await call(env, "GET", "/api/admin/audit", { bearer: aud.bearer }));
  await expectForbidden(await call(env, "POST", "/api/admin/rebuild", { bearer: pm.bearer }));
  await expectForbidden(await call(env, "POST", "/api/admin/rebuild", { bearer: sup.bearer }));

  // Revocation: cannot revoke yourself; revoking kills the device and the session at once.
  const ownerMembership = env.DB.raw("SELECT id FROM memberships WHERE user_id = ?", owner.userId)[0]!.id;
  const selfRevoke = await call(env, "POST", `/api/admin/memberships/${ownerMembership}/revoke`, { bearer: owner.bearer });
  assert.equal(selfRevoke.status, 409);
  assert.equal(selfRevoke.body.error.code, "cannot_revoke_self");
  const supMembership = env.DB.raw("SELECT id FROM memberships WHERE user_id = ?", sup.userId)[0]!.id;
  const revoked = await call(env, "POST", `/api/admin/memberships/${supMembership}/revoke`, { bearer: owner.bearer });
  assert.equal(revoked.status, 200);
  const deadBearer = await call(env, "GET", "/api/me", { bearer: sup.bearer });
  assert.equal(deadBearer.status, 401);
  assert.equal(deadBearer.body.error.code, "invalid_credential"); // the device row is revoked too
  const deadCookie = await call(env, "GET", "/api/me", { cookie: sup.cookie });
  assert.equal(deadCookie.status, 401);
  assert.equal(deadCookie.body.error.code, "session_revoked");
  // Idempotent second revoke; unknown membership is 404.
  assert.equal((await call(env, "POST", `/api/admin/memberships/${supMembership}/revoke`, { bearer: owner.bearer })).status, 200);
  assert.equal((await call(env, "POST", "/api/admin/memberships/mem-nope/revoke", { bearer: owner.bearer })).status, 404);
  // Even if a device row were un-revoked, the dead membership still blocks the request.
  env.DB.raw("UPDATE devices SET revoked_at = NULL WHERE user_id = ?", sup.userId);
  const memberDead = await call(env, "GET", "/api/me", { bearer: sup.bearer });
  assert.equal(memberDead.status, 401);
  assert.equal(memberDead.body.error.code, "membership_revoked");

  // Audit trail: grants, revocations and session events are recorded.
  const audit = await call(env, "GET", "/api/admin/audit?limit=200", { bearer: owner.bearer });
  assert.equal(audit.status, 200);
  const actions = audit.body.audit.map((a: any) => a.action);
  for (const expected of ["org.bootstrap", "invite.create", "invite.redeem", "invite.revoke", "membership.revoke"]) {
    assert.ok(actions.includes(expected), `audit is missing ${expected}`);
  }
  const revokeRow = audit.body.audit.find((a: any) => a.action === "membership.revoke");
  assert.equal(revokeRow.entityId, supMembership);
  assert.equal(revokeRow.entityType, "membership");
  assert.equal(revokeRow.actorUserId, owner.userId);
  assert.equal(revokeRow.actorKind, "device");
  assert.equal(revokeRow.detail.role, "supervisor");
  assert.equal(revokeRow.detail.targetUserId, sup.userId);
  assert.ok(revokeRow.requestId);
  assert.equal((await call(env, "GET", "/api/admin/audit?limit=2", { bearer: owner.bearer })).body.audit.length, 2);
});

test("GR1 API — push is idempotent, recomputes balances and rejects bad rows", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);

  const cat = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: CATALOGUE });
  assert.equal(cat.status, 200);
  assert.deepEqual(
    cat.body.results.map((r: any) => [r.kind, r.clientId, r.status]),
    [
      ["item", "cement", "stored"],
      ["item", "blocks", "stored"],
      ["location", "sitex", "stored"],
      ["location", "sitey", "stored"],
      ["level", "lvl-1", "stored"],
    ]
  );
  assert.deepEqual(cat.body.balances, []);

  // Opening.
  const opening = mv({ clientId: "m-open", id: "mov-open", type: "opening", qty: 100, createdAt: 2000 });
  const p1 = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { movements: [opening] } });
  assert.equal(p1.status, 200);
  assert.deepEqual(p1.body.results, [{ kind: "movement", clientId: "m-open", status: "stored", id: "mov-open" }]);
  assert.deepEqual(p1.body.balances, [{ itemId: "cement", locationId: "sitex", onHand: 100, movementSeq: 1, lastMovementAt: 2000 }]);

  // Replay: duplicate, same server id, no second row, no second audit row.
  const p1again = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { movements: [opening] } });
  assert.equal(p1again.status, 200);
  assert.deepEqual(p1again.body.results, [{ kind: "movement", clientId: "m-open", status: "duplicate", id: "mov-open" }]);
  assert.deepEqual(p1again.body.balances, []);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, 1);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'movement.create'")[0]!.n, 1);

  // A batch of ordinary movements in one push.
  const batch = [
    mv({ clientId: "m-recv", type: "receipt", qty: 40, party: "BuildCo", createdAt: 2001 }),
    mv({ clientId: "m-issue", type: "issue", qty: 35, reference: "Diary 23 Dec", createdAt: 2002 }),
    mv({ clientId: "m-ret", type: "return", qty: 5, note: "wrong grit", createdAt: 2003 }),
    mv({ clientId: "m-adj1", type: "adjustment", qty: 2, direction: "out", reason: "damaged bags", createdAt: 2004 }),
    mv({ clientId: "m-adj2", type: "adjustment", qty: 3, direction: "in", reason: "found on site", createdAt: 2005 }),
  ];
  const p2 = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { movements: batch } });
  assert.equal(p2.status, 200);
  assert.equal(p2.body.results.every((r: any) => r.status === "stored"), true);
  assert.equal(p2.body.balances.length, 1);
  assert.equal(p2.body.balances[0].onHand, 111);
  assert.equal(p2.body.balances[0].movementSeq, 6);
  assert.equal(p2.body.balances[0].lastMovementAt, 2005);
  const issueId = p2.body.results[1].id as string;

  // Rejections: each row is refused with a named reason and none of them moves a balance.
  const rejected = [
    mv({ clientId: "r-open", type: "opening", qty: 5 }),
    mv({ clientId: "r-neg", type: "issue", qty: 5000 }),
    mv({ clientId: "r-unit", type: "receipt", qty: 5, unit: "pcs" }),
    mv({ clientId: "r-ret", type: "return", qty: 1 }),
    mv({ clientId: "r-adj", type: "adjustment", qty: 1, direction: "in" }),
    mv({ clientId: "r-item", type: "receipt", qty: 1, itemId: "timber", unit: "m" }),
    mv({ clientId: "r-date", type: "receipt", qty: 1, date: "23/12/2026" }),
    mv({ clientId: "", type: "receipt", qty: 1 }),
    mv({ clientId: "r-qty", type: "receipt", qty: 0 }),
    mv({ clientId: "r-type", type: "gift", qty: 1 }),
    mv({ clientId: "r-xfer", type: "transfer_out", qty: 1 }),
  ];
  const p3 = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { movements: rejected } });
  assert.equal(p3.status, 200);
  assert.deepEqual(
    p3.body.results.map((r: any) => [r.clientId, r.status, r.reason]),
    [
      // Transfer legs are processed before plain movements, so r-xfer is reported first.
      ["r-xfer", "rejected", "transfer_pair_required"],
      ["r-open", "rejected", "opening_exists"],
      ["r-neg", "rejected", "negative_stock"],
      ["r-unit", "rejected", "unit_mismatch"],
      ["r-ret", "rejected", "note_required"],
      ["r-adj", "rejected", "reason_required"],
      ["r-item", "rejected", "unknown_item"],
      ["r-date", "rejected", "invalid_shape"],
      ["", "rejected", "missing_client_id"],
      ["r-qty", "rejected", "invalid_qty"],
      ["r-type", "rejected", "invalid_type"],
    ]
  );
  assert.deepEqual(p3.body.balances, []);
  assert.equal(env.DB.raw("SELECT on_hand FROM stock_balances WHERE item_id='cement' AND location_id='sitex'")[0]!.on_hand, 111);

  // Reversal: needs a reason, exact opposite, once only.
  const reversal = mv({ clientId: "m-rev", type: "reversal", qty: 35, reversesId: issueId, reason: "posted to the wrong site", createdAt: 2006 });
  const rev = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { movements: [reversal] } });
  assert.equal(rev.status, 200);
  assert.equal(rev.body.results[0].status, "stored");
  assert.equal(rev.body.balances[0].onHand, 146);
  assert.equal(rev.body.balances[0].movementSeq, 7);
  const revId = rev.body.results[0].id as string;
  const recvId = p2.body.results[0].id as string;
  const badRev = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: {
      movements: [
        mv({ clientId: "m-rev2", type: "reversal", qty: 35, reversesId: issueId, reason: "again" }),
        mv({ clientId: "m-rev3", type: "reversal", qty: 35, reversesId: revId, reason: "undo the undo" }),
        mv({ clientId: "m-rev4", type: "reversal", qty: 35, reversesId: "missing", reason: "x" }),
        mv({ clientId: "m-rev5", type: "reversal", qty: 35, reversesId: issueId }),
        mv({ clientId: "m-rev6", type: "reversal", qty: 30, reversesId: recvId, reason: "wrong qty" }),
        mv({ clientId: "m-rev7", type: "reversal", qty: 40, reversesId: recvId, locationId: "sitey", reason: "wrong site" }),
      ],
    },
  });
  assert.equal(badRev.status, 200);
  assert.deepEqual(
    badRev.body.results.map((r: any) => r.reason),
    ["already_reversed", "reversal_of_reversal", "reversal_target_missing", "reason_required", "reversal_qty_mismatch", "reversal_pair_mismatch"]
  );
  assert.deepEqual(badRev.body.balances, []);

  // Read models.
  const bal = await call(env, "GET", "/api/register/balances?siteId=sitex", { bearer: owner.bearer });
  assert.deepEqual(bal.body.balances, [{ itemId: "cement", locationId: "sitex", onHand: 146, movementSeq: 7, lastMovementAt: 2006 }]);
  const movs = await call(env, "GET", "/api/register/movements?siteId=sitex", { bearer: owner.bearer });
  assert.equal(movs.body.movements.length, 7);
  const revRow = movs.body.movements.find((m: any) => m.id === revId);
  assert.equal(revRow.type, "reversal");
  assert.equal(revRow.reversesId, issueId);
  assert.equal(revRow.reason, "posted to the wrong site");
  const adjRow = movs.body.movements.find((m: any) => m.clientId === "m-adj1");
  assert.equal(adjRow.direction, "out");
  assert.equal(adjRow.reason, "damaged bags");

  // Audit: six creations, one reversal.
  const auditCounts = env.DB.raw("SELECT action, COUNT(*) AS n FROM audit_log WHERE action LIKE 'movement.%' GROUP BY action ORDER BY action");
  assert.deepEqual(auditCounts.map((r) => [r.action, r.n]), [["movement.create", 6], ["movement.reverse", 1]]);

  // Batch limits and malformed bodies.
  const huge = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { items: Array.from({ length: 1001 }, (_, i) => ({ id: `i${i}`, name: "n", unit: "u" })) },
  });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error.code, "batch_too_large");
  const noBody = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer });
  assert.equal(noBody.status, 400);
  assert.equal(noBody.body.error.code, "invalid_shape");
  const empty = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { movements: [] } });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { ok: true, results: [], balances: [] });
});

test("GR1 API — transfer pairs are atomic; count posting is cursor-guarded (409)", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);
  await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: CATALOGUE });
  const seed = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: {
      movements: [
        mv({ clientId: "s-open-c", type: "opening", qty: 50, createdAt: 3000 }),
        mv({ clientId: "s-open-b", type: "opening", qty: 10, unit: "pcs", itemId: "blocks", createdAt: 3001 }),
      ],
    },
  });
  assert.equal(seed.status, 200);
  // Site X cursor is now 1 (cement) + 1 (blocks) = 2.

  const outLeg = (clientId: string, qty: number, extra: Record<string, unknown> = {}) =>
    mv({ clientId, type: "transfer_out", qty, locationId: "sitex", transferId: "t-1", party: "Site Y", ...extra });
  const inLeg = (clientId: string, qty: number, extra: Record<string, unknown> = {}) =>
    mv({ clientId, type: "transfer_in", qty, locationId: "sitey", transferId: "t-1", party: "Site X", ...extra });

  // Both legs in one push → stored together.
  const pair = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [outLeg("xfer-out-1", 20), inLeg("xfer-in-1", 20)] },
  });
  assert.equal(pair.status, 200);
  assert.deepEqual(pair.body.results.map((r: any) => [r.clientId, r.status]), [["xfer-out-1", "stored"], ["xfer-in-1", "stored"]]);
  assert.deepEqual(balMap(pair), { "cement@sitex": [30, 2], "cement@sitey": [20, 1] });

  // Replay → both duplicate, nothing moves.
  const pairAgain = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [outLeg("xfer-out-1", 20), inLeg("xfer-in-1", 20)] },
  });
  assert.deepEqual(pairAgain.body.results.map((r: any) => r.status), ["duplicate", "duplicate"]);
  assert.deepEqual(pairAgain.body.balances, []);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, 4);

  // Lone leg → rejected, nothing written.
  const lone = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [outLeg("xfer-lone", 5, { transferId: "t-lone" })] },
  });
  assert.equal(lone.status, 200);
  assert.deepEqual(lone.body.results.map((r: any) => [r.clientId, r.status, r.reason]), [["xfer-lone", "rejected", "transfer_pair_required"]]);

  // Mismatched pair (different quantities) → both rejected.
  const mism = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [outLeg("xfer-m1", 5, { transferId: "t-m" }), inLeg("xfer-m2", 6, { transferId: "t-m" })] },
  });
  assert.deepEqual(
    mism.body.results.map((r: any) => [r.clientId, r.status, r.reason]),
    [
      ["xfer-m1", "rejected", "transfer_pair_invalid"],
      ["xfer-m2", "rejected", "transfer_pair_invalid"],
    ]
  );

  // Out leg larger than stock → the whole pair is rejected (never a half transfer).
  const tooMuch = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [outLeg("xfer-big1", 500, { transferId: "t-big" }), inLeg("xfer-big2", 500, { transferId: "t-big" })] },
  });
  assert.deepEqual(
    tooMuch.body.results.map((r: any) => [r.clientId, r.status, r.reason]),
    [
      ["xfer-big1", "rejected", "negative_stock"],
      ["xfer-big2", "rejected", "negative_stock"],
    ]
  );

  // Both legs at the same location → invalid pair.
  const samePlace = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [outLeg("xfer-s1", 5, { transferId: "t-s" }), inLeg("xfer-s2", 5, { transferId: "t-s", locationId: "sitex" })] },
  });
  assert.deepEqual(samePlace.body.results.map((r: any) => r.reason), ["transfer_pair_invalid", "transfer_pair_invalid"]);

  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, 4);
  assert.equal(env.DB.raw("SELECT on_hand FROM stock_balances WHERE item_id='cement' AND location_id='sitex'")[0]!.on_hand, 30);
  assert.equal(env.DB.raw("SELECT on_hand FROM stock_balances WHERE item_id='cement' AND location_id='sitey'")[0]!.on_hand, 20);

  // A count with a stale cursor: 409 count_stale with the current cursor, nothing written.
  // Site X cursor is 2 (cement) + 1 (blocks) = 3; the count still thinks it is 2.
  const staleCount = {
    id: "cnt-stale",
    clientId: "cnt-stale",
    locationId: "sitex",
    date: "2026-12-23",
    countedBy: "Sam",
    baseMovementSeq: 2,
    status: "posted",
    postedAt: 4000,
    createdAt: 3900,
    lines: [{ itemId: "cement", expected: 30, counted: 27, variance: -3, reason: "wastage" }],
  };
  const stale = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { counts: [staleCount] } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.error.code, "count_stale");
  assert.deepEqual(stale.body.error.conflicts, [{ clientId: "cnt-stale", itemId: "cement", currentSeq: 3 }]);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_counts")[0]!.n, 0);
  assert.equal(env.DB.raw("SELECT on_hand FROM stock_balances WHERE item_id='cement' AND location_id='sitex'")[0]!.on_hand, 30);

  // Mixed push: the valid count posts; the stale one is reported as a conflict in the same response.
  const goodCount = {
    ...staleCount,
    id: "cnt-good",
    clientId: "cnt-good",
    baseMovementSeq: 3,
    postedAt: 4100,
    lines: [
      { itemId: "cement", expected: 30, counted: 27, variance: -3, reason: "wastage" },
      { itemId: "blocks", expected: 10, counted: 10, variance: 0, reason: null },
    ],
  };
  const mixed = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { counts: [goodCount, staleCount] } });
  assert.equal(mixed.status, 409);
  assert.equal(mixed.body.error.code, "count_stale");
  assert.deepEqual(mixed.body.results.map((r: any) => [r.clientId, r.status]), [["cnt-good", "stored"]]);
  // After the good count posted, the site cursor is 4 (cement 3 + blocks 1).
  assert.deepEqual(mixed.body.error.conflicts, [{ clientId: "cnt-stale", itemId: "cement", currentSeq: 4 }]);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_counts")[0]!.n, 1);
  const cementBal = env.DB.raw("SELECT on_hand, movement_seq FROM stock_balances WHERE item_id='cement' AND location_id='sitex'")[0]!;
  assert.equal(cementBal.on_hand, 27);
  assert.equal(cementBal.movement_seq, 3);
  const adj = env.DB.raw("SELECT * FROM stock_movements WHERE count_id = 'cnt-good'");
  assert.equal(adj.length, 1);
  assert.equal(adj[0]!.type, "adjustment");
  assert.equal(adj[0]!.direction, "out");
  assert.equal(adj[0]!.qty, 3);
  assert.equal(adj[0]!.client_id, "cnt-good:cement");
  assert.equal(adj[0]!.reason, "wastage");
  assert.equal(adj[0]!.note, "Count 2026-12-23");
  const countLines = env.DB.raw("SELECT * FROM stock_count_lines WHERE count_id = 'cnt-good' ORDER BY item_id");
  assert.deepEqual(
    countLines.map((l) => [l.item_id, l.expected, l.counted, l.variance, l.reason]),
    [
      ["blocks", 10, 10, 0, ""],
      ["cement", 30, 27, -3, "wastage"],
    ]
  );
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM audit_log WHERE action='count.post'")[0]!.n, 1);

  // Replay of the posted count → duplicate, no second adjustment.
  const replay = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: { counts: [goodCount] } });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.results, [{ kind: "count", clientId: "cnt-good", status: "duplicate", id: "cnt-good" }]);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements WHERE count_id='cnt-good'")[0]!.n, 1);

  // Count rules: draft, variance without a reason, unknown item, empty lines.
  const base = { locationId: "sitex", date: "2026-12-23", baseMovementSeq: 4, status: "posted", postedAt: 5000 };
  const badCounts = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: {
      counts: [
        { ...base, id: "c-draft", clientId: "c-draft", status: "draft", lines: [{ itemId: "cement", expected: 27, counted: 27, reason: null }] },
        { ...base, id: "c-noreason", clientId: "c-noreason", lines: [{ itemId: "cement", expected: 27, counted: 25, reason: null }] },
        { ...base, id: "c-item", clientId: "c-item", lines: [{ itemId: "timber", expected: 0, counted: 1, reason: "other" }] },
        { ...base, id: "c-empty", clientId: "c-empty", lines: [] },
      ],
    },
  });
  assert.equal(badCounts.status, 200);
  assert.deepEqual(
    badCounts.body.results.map((r: any) => [r.clientId, r.status, r.reason]),
    [
      ["c-draft", "rejected", "count_not_posted"],
      ["c-noreason", "rejected", "reason_required"],
      ["c-item", "rejected", "unknown_item"],
      ["c-empty", "rejected", "invalid_shape"],
    ]
  );

  // A count adjustment is corrected by a new count, never reversed.
  const adjId = adj[0]!.id as string;
  const revAdj = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { movements: [mv({ clientId: "rev-adj", type: "reversal", qty: 3, reversesId: adjId, reason: "undo count" })] },
  });
  assert.deepEqual(revAdj.body.results.map((r: any) => r.reason), ["count_adjustment_not_reversible"]);

  // Pull returns the posted count with its lines, and only rows newer than `since`.
  const pull = await call(env, "GET", "/api/sync/pull?since=0", { bearer: owner.bearer });
  assert.equal(pull.status, 200);
  assert.equal(pull.body.counts.length, 1);
  assert.equal(pull.body.counts[0].id, "cnt-good");
  assert.equal(pull.body.counts[0].status, "posted");
  assert.deepEqual(
    pull.body.counts[0].lines.map((l: any) => [l.itemId, l.variance, l.reason]),
    [
      ["blocks", 0, null],
      ["cement", -3, "wastage"],
    ]
  );
  assert.equal(pull.body.movements.length, 5); // 2 openings + 2 transfer legs + 1 count adjustment
  const future = await call(env, "GET", `/api/sync/pull?since=${Date.now() + 60_000}`, { bearer: owner.bearer });
  assert.equal(future.body.movements.length, 0);
  assert.equal(future.body.counts.length, 0);
  assert.equal(future.body.locations.length, 2); // catalogue always comes back
  assert.equal(future.body.items.length, 2);
  assert.equal(future.body.balances.length, 3); // cement@sitex, blocks@sitex, cement@sitey
});

test("GR2/GR3 API — every read is scoped by role × site; export is audited", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);
  const sup = await inviteUser(env, owner.bearer, "supervisor", { siteIds: ["sitex"], displayName: "Sam" });
  const aud = await inviteUser(env, owner.bearer, "auditor", { siteIds: ["sitex"], displayName: "Ari" });
  const pm = await inviteUser(env, owner.bearer, "pm", { allSites: true, displayName: "Pat" });

  // Owner seeds both sites: sitex cement 30, blocks 5; sitey cement 40.
  const seed = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: {
      ...CATALOGUE,
      levels: [
        { id: "lvl-cx", itemId: "cement", locationId: "sitex", reorderLevel: 35, targetQty: 100, supplier: "BuildCo", active: true, updatedAt: 1000 },
        { id: "lvl-bx", itemId: "blocks", locationId: "sitex", reorderLevel: 10, targetQty: 60, supplier: "", active: true, updatedAt: 1000 },
        { id: "lvl-cy", itemId: "cement", locationId: "sitey", reorderLevel: 10, targetQty: 100, supplier: "", active: true, updatedAt: 1000 },
      ],
      movements: [
        mv({ clientId: "o-cx", type: "opening", qty: 30, createdAt: 6000 }),
        mv({ clientId: "o-bx", type: "opening", qty: 5, itemId: "blocks", unit: "pcs", createdAt: 6001 }),
        mv({ clientId: "o-cy", type: "opening", qty: 40, locationId: "sitey", createdAt: 6002 }),
      ],
    },
  });
  assert.equal(seed.status, 200);
  // Site X cursor = cement 1 + blocks 1 = 2. Post a count with a variance at sitex.
  const countRes = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: {
      counts: [
        {
          id: "cnt-x",
          clientId: "cnt-x",
          locationId: "sitex",
          date: "2026-12-23",
          countedBy: "Owner",
          baseMovementSeq: 2,
          status: "posted",
          postedAt: 6100,
          createdAt: 6050,
          lines: [{ itemId: "cement", expected: 30, counted: 28, variance: -2, reason: "wastage" }],
        },
      ],
    },
  });
  assert.equal(countRes.status, 200);

  // Supervisor (sitex) cannot push to sitey — the whole push is refused, nothing written.
  const before = env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n;
  const cross = await call(env, "POST", "/api/sync/push", { bearer: sup.bearer, body: { movements: [mv({ clientId: "sup-y", type: "receipt", qty: 1, locationId: "sitey" })] } });
  assert.equal(cross.status, 403);
  assert.equal(cross.body.error.code, "forbidden_site");
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, before);
  // Refused even when the out-of-scope row hides among valid ones (no partial push).
  const cross2 = await call(env, "POST", "/api/sync/push", {
    bearer: sup.bearer,
    body: { movements: [mv({ clientId: "sup-x", type: "receipt", qty: 1 }), mv({ clientId: "sup-y2", type: "receipt", qty: 1, locationId: "sitey" })] },
  });
  assert.equal(cross2.status, 403);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, before);
  // A location or level outside scope is refused too, and nothing is overwritten.
  assert.equal((await call(env, "POST", "/api/sync/push", { bearer: sup.bearer, body: { locations: [{ id: "sitey", name: "Hijack" }] } })).body.error.code, "forbidden_site");
  assert.equal((await call(env, "POST", "/api/sync/push", { bearer: sup.bearer, body: { levels: [{ id: "lvl-x", itemId: "cement", locationId: "sitey", reorderLevel: 1, targetQty: 1 }] } })).body.error.code, "forbidden_site");
  assert.equal(env.DB.raw("SELECT name FROM stock_locations WHERE id='sitey'")[0]!.name, "Site Y");

  // Supervisor CAN push to sitex.
  const okPush = await call(env, "POST", "/api/sync/push", { bearer: sup.bearer, body: { movements: [mv({ clientId: "sup-x", type: "receipt", qty: 2, createdAt: 6200 })] } });
  assert.equal(okPush.status, 200);
  assert.equal(okPush.body.results[0].status, "stored");

  // Pulls are scoped: supervisor and auditor only ever see sitex.
  for (const who of [sup, aud]) {
    const pull = await call(env, "GET", "/api/sync/pull?since=0", { bearer: who.bearer });
    assert.equal(pull.status, 200);
    assert.deepEqual(pull.body.locations.map((l: any) => l.id), ["sitex"]);
    assert.equal(pull.body.movements.every((m: any) => m.locationId === "sitex"), true);
    assert.equal(pull.body.movements.length, 4); // 2 openings + 1 receipt + 1 count adjustment
    assert.equal(pull.body.balances.every((b: any) => b.locationId === "sitex"), true);
    assert.equal(pull.body.levels.every((l: any) => l.locationId === "sitex"), true);
    assert.equal(pull.body.counts.every((c: any) => c.locationId === "sitex"), true);
    assert.equal(pull.body.items.length, 2); // catalogue items are org-wide
    const other = await call(env, "GET", "/api/sync/pull?siteId=sitey", { bearer: who.bearer });
    assert.equal(other.status, 403);
    assert.equal(other.body.error.code, "forbidden_site");
  }
  // PM and owner see both sites.
  const pmPull = await call(env, "GET", "/api/sync/pull?since=0", { bearer: pm.bearer });
  assert.deepEqual(pmPull.body.locations.map((l: any) => l.id).sort(), ["sitex", "sitey"]);
  assert.equal(pmPull.body.movements.some((m: any) => m.locationId === "sitey"), true);
  assert.equal(pmPull.body.counts.length, 1);
  // Named site outside scope is refused on every read.
  assert.equal((await call(env, "GET", "/api/register/balances?siteId=sitey", { bearer: aud.bearer })).body.error.code, "forbidden_site");
  assert.equal((await call(env, "GET", "/api/register/movements?siteId=sitey", { bearer: sup.bearer })).body.error.code, "forbidden_site");
  // Without a siteId, scoped roles get only their allowed site.
  const audBal = await call(env, "GET", "/api/register/balances", { bearer: aud.bearer });
  assert.deepEqual(audBal.body.balances.map((b: any) => `${b.itemId}@${b.locationId}`), ["blocks@sitex", "cement@sitex"]);
  const pmBal = await call(env, "GET", "/api/register/balances", { bearer: pm.bearer });
  assert.deepEqual(pmBal.body.balances.map((b: any) => `${b.itemId}@${b.locationId}`).sort(), ["blocks@sitex", "cement@sitex", "cement@sitey"]);
  const audMov = await call(env, "GET", "/api/register/movements", { bearer: aud.bearer });
  assert.equal(audMov.body.movements.length, 4);
  assert.equal(audMov.body.movements.every((m: any) => m.locationId === "sitex"), true);

  // Both sites filed a diary today, so the diary rules stay quiet in this test.
  const todayIso = new Date().toISOString().slice(0, 10);
  for (const [rid, sid] of [["rep-x", "sitex"], ["rep-y", "sitey"]]) {
    const sub = await call(env, "POST", "/api/reports", {
      bearer: owner.bearer,
      body: { id: rid, siteId: sid, date: todayIso, status: "submitted", payload: { siteId: sid } },
    });
    assert.equal(sub.status, 201, JSON.stringify(sub.body));
  }

  // Exceptions: sitex has cement 28 ≤ reorder 35 (low), blocks 5 ≤ 10 (low), count variance −2.
  // sitey has cement 40 > reorder 10, so nothing there.
  const ownerEx = await call(env, "GET", "/api/manager/exceptions", { bearer: owner.bearer });
  assert.equal(ownerEx.status, 200);
  assert.deepEqual(ownerEx.body.exceptions.map((e: any) => e.id), ["low:blocks:sitex", "low:cement:sitex", "variance:cnt-x:cement"]);
  assert.equal(ownerEx.body.count, 3);
  assert.deepEqual(ownerEx.body.rules, { varianceThreshold: 0, backdateDays: 7, unreceivedHours: 24, missingDiaryDays: 7, draftHours: 48 });
  const lowRow = ownerEx.body.exceptions[1];
  assert.equal(lowRow.rule, "low");
  assert.equal(lowRow.siteId, "sitex");
  assert.equal(lowRow.entityType, "balance");
  assert.equal(lowRow.entityId, "cement:sitex");
  // 30 = 28 after the count adjustment, + 2 received by the supervisor.
  assert.match(lowRow.message, /Cement · Site X — 30 bags left, below reorder level 35\./);
  assert.equal(lowRow.href, "#/register/item/cement/sitex");
  const varRow = ownerEx.body.exceptions[2];
  assert.equal(varRow.rule, "variance");
  assert.equal(varRow.entityId, "cnt-x");
  assert.match(varRow.message, /Cement found 2 bags short \(wastage\)/);
  // PM sees the same; auditor sees the same; auditor naming sitey is refused.
  assert.equal((await call(env, "GET", "/api/manager/exceptions", { bearer: pm.bearer })).body.count, 3);
  assert.equal((await call(env, "GET", "/api/manager/exceptions", { bearer: aud.bearer })).body.count, 3);
  assert.equal((await call(env, "GET", "/api/manager/exceptions?siteId=sitey", { bearer: aud.bearer })).status, 403);
  // Threshold query params change the queue (|variance| > 2 hides the −2 line).
  const strictEx = await call(env, "GET", "/api/manager/exceptions?varianceThreshold=2", { bearer: pm.bearer });
  assert.deepEqual(strictEx.body.exceptions.map((e: any) => e.rule), ["low", "low"]);
  assert.deepEqual(strictEx.body.rules, { varianceThreshold: 2, backdateDays: 7, unreceivedHours: 24, missingDiaryDays: 7, draftHours: 48 });
  // Garbage thresholds fall back to defaults.
  const garbageEx = await call(env, "GET", "/api/manager/exceptions?varianceThreshold=-5&backdateDays=abc", { bearer: pm.bearer });
  assert.deepEqual(garbageEx.body.rules, { varianceThreshold: 0, backdateDays: 7, unreceivedHours: 24, missingDiaryDays: 7, draftHours: 48 });

  // Export: CSV, scoped rows, audited.
  const exp = await call(env, "GET", "/api/manager/export", { bearer: aud.bearer });
  assert.equal(exp.status, 200);
  assert.equal(exp.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.match(exp.headers.get("content-disposition")!, /^attachment; filename="stock-movements-\d{4}-\d{2}-\d{2}\.csv"$/);
  const csvLines = exp.text.split("\n");
  assert.equal(csvLines[0], "id,clientId,itemId,locationId,date,type,qty,unit,direction,reference,party,note,reason,createdAt");
  assert.equal(csvLines.length, 5); // header + 4 sitex rows
  assert.equal(csvLines.slice(1).every((l) => l.includes(",sitex,")), true);
  assert.equal(exp.text.includes("sitey"), false);
  const pmExp = await call(env, "GET", "/api/manager/export", { bearer: pm.bearer });
  assert.equal(pmExp.text.split("\n").length, 6); // header + 5 rows (both sites)
  assert.equal(pmExp.text.includes(",sitey,"), true);
  assert.equal((await call(env, "GET", "/api/manager/export?siteId=sitey", { bearer: aud.bearer })).status, 403);
  const expAudit = env.DB.raw("SELECT * FROM audit_log WHERE action = 'export.csv' ORDER BY created_at");
  assert.equal(expAudit.length, 2);
  assert.equal(expAudit[0]!.actor_user_id, aud.userId);
  assert.equal(JSON.parse(String(expAudit[0]!.detail)).rows, 4);
  assert.equal(JSON.parse(String(expAudit[1]!.detail)).rows, 5);
});

test("GR5 API — receipts: signed count/report snapshots, duplicate-safe, verify, tamper → 422", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);
  const sup = await inviteUser(env, owner.bearer, "supervisor", { siteIds: ["sitex"], displayName: "Sam" });
  const supY = await inviteUser(env, owner.bearer, "supervisor", { siteIds: ["sitey"], displayName: "Sue" });
  const pm = await inviteUser(env, owner.bearer, "pm", { allSites: true, displayName: "Pat" });
  const aud = await inviteUser(env, owner.bearer, "auditor", { siteIds: ["sitex"], displayName: "Ari" });
  const audY = await inviteUser(env, owner.bearer, "auditor", { siteIds: ["sitey"], displayName: "Ari Y" });

  // Seed catalogue + stock + a posted count at sitex (via the owner).
  await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { ...CATALOGUE, movements: [mv({ clientId: "o1", type: "opening", qty: 20, createdAt: 7000 })] },
  });
  const posted = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: {
      counts: [
        {
          id: "cnt-1",
          clientId: "cnt-1",
          locationId: "sitex",
          date: "2026-12-23",
          countedBy: "Sam",
          baseMovementSeq: 1,
          status: "posted",
          postedAt: 7100,
          createdAt: 7050,
          lines: [
            { itemId: "cement", expected: 20, counted: 18, variance: -2, reason: "wastage" },
            { itemId: "blocks", expected: 0, counted: 0, variance: 0, reason: null },
          ],
        },
      ],
    },
  });
  assert.equal(posted.status, 200);

  // Supervisor creates a count receipt: the payload is read from the stored count, not the client.
  const r1 = await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "count", sourceId: "cnt-1" } });
  assert.equal(r1.status, 201);
  const rc = r1.body.receipt;
  assert.match(rc.id, /^rcpt-/);
  assert.equal(rc.kind, "count");
  assert.equal(rc.sourceId, "cnt-1");
  assert.equal(rc.revision, 1);
  assert.equal(rc.siteId, "sitex");
  assert.equal(rc.actorUserId, sup.userId);
  assert.equal(rc.payload.id, "cnt-1");
  assert.equal(rc.payload.locationId, "sitex");
  assert.equal(rc.payload.status, "posted");
  assert.deepEqual(rc.payload.lines, [
    { itemId: "blocks", expected: 0, counted: 0, variance: 0, reason: null },
    { itemId: "cement", expected: 20, counted: 18, variance: -2, reason: "wastage" },
  ]);
  assert.deepEqual(rc.totals, { lines: 2, varianceLines: 1, expected: 20, counted: 18, variance: -2, absVariance: 2 });
  assert.match(rc.payloadHash, /^[0-9a-f]{64}$/);
  assert.match(rc.signature, /^[0-9a-f]{64}$/);
  assert.deepEqual(rc.attachmentHashes, []);
  assert.equal(rc.createdAt > 0, true);

  // Same source + revision is idempotent; a new revision is a new signed snapshot.
  const r1again = await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "count", sourceId: "cnt-1" } });
  assert.equal(r1again.status, 200);
  assert.equal(r1again.body.duplicate, true);
  assert.equal(r1again.body.receipt.id, rc.id);
  assert.equal("orgId" in r1again.body.receipt, false);
  const r2 = await call(env, "POST", "/api/receipts", {
    bearer: sup.bearer,
    body: { kind: "count", sourceId: "cnt-1", revision: 2, attachmentHashes: ["b".repeat(64), "a".repeat(64), 7] },
  });
  assert.equal(r2.status, 201);
  assert.notEqual(r2.body.receipt.id, rc.id);
  assert.equal(r2.body.receipt.revision, 2);
  assert.deepEqual(r2.body.receipt.attachmentHashes, ["a".repeat(64), "b".repeat(64)]);
  assert.notEqual(r2.body.receipt.signature, rc.signature);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM receipts")[0]!.n, 2);

  // Validation and scope on create.
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "diary", sourceId: "x" } })).body.error.code, "invalid_kind");
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "count" } })).body.error.code, "invalid_shape");
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "count", sourceId: "cnt-missing" } })).status, 404);
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: supY.bearer, body: { kind: "count", sourceId: "cnt-1" } })).body.error.code, "forbidden_site");
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "report", sourceId: "rep-1" } })).body.error.code, "invalid_shape");
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "report", sourceId: "rep-1", payload: { date: "2026-12-23" } } })).body.error.code, "site_required");
  assert.equal((await call(env, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "report", sourceId: "rep-1", payload: { siteId: "sitey" } } })).body.error.code, "forbidden_site");

  // Report receipt (a submitted diary snapshot) with server-recomputed totals.
  const reportPayload = {
    siteId: "sitex",
    date: "2026-12-23",
    diaryId: "d-1",
    workforce: { a: [{ name: "A", hours: 8 }, { name: "B", hours: 7.5 }], b: [{ name: "C", hours: 4 }] },
    materials: [{ item: "cement", qty: 20 }, { item: "blocks", qty: 0 }],
    photos: [{ id: "p1", sha256: "a".repeat(64) }],
  };
  const rep = await call(env, "POST", "/api/receipts", {
    bearer: sup.bearer,
    body: { kind: "report", sourceId: "diary-1", payload: reportPayload, attachmentHashes: ["a".repeat(64)] },
  });
  assert.equal(rep.status, 201);
  assert.equal(rep.body.receipt.siteId, "sitex");
  assert.deepEqual(rep.body.receipt.totals, { workforce: 3, hours: 19.5, materials: 2, photos: 1 });
  assert.deepEqual(rep.body.receipt.attachmentHashes, ["a".repeat(64)]);

  // Listing and reading are scoped.
  const supList = await call(env, "GET", "/api/receipts", { bearer: sup.bearer });
  assert.equal(supList.body.receipts.length, 3);
  assert.equal(supList.body.receipts.every((r: any) => r.siteId === "sitex"), true);
  assert.equal("signature" in supList.body.receipts[0], false); // list is a summary; the full payload needs GET /:id
  assert.equal(supList.body.receipts.some((r: any) => r.id === rc.id), true);
  const supYList = await call(env, "GET", "/api/receipts", { bearer: supY.bearer });
  assert.deepEqual(supYList.body.receipts, []);
  const audGet = await call(env, "GET", `/api/receipts/${rc.id}`, { bearer: aud.bearer });
  assert.equal(audGet.status, 200);
  assert.equal(audGet.body.receipt.payloadHash, rc.payloadHash);
  assert.equal("orgId" in audGet.body.receipt, false);
  assert.equal((await call(env, "GET", `/api/receipts/${rc.id}`, { bearer: supY.bearer })).status, 403);
  assert.equal((await call(env, "GET", "/api/receipts/rcpt-nope", { bearer: aud.bearer })).status, 404);

  // Verify: PM and auditor can verify; the supervisor who created it cannot.
  const v1 = await call(env, "POST", `/api/receipts/${rc.id}/verify`, { bearer: pm.bearer });
  assert.equal(v1.status, 200);
  assert.deepEqual(v1.body, { ok: true, verified: true, payloadHash: rc.payloadHash, receiptId: rc.id });
  assert.equal((await call(env, "POST", `/api/receipts/${rc.id}/verify`, { bearer: aud.bearer })).status, 200);
  assert.equal((await call(env, "POST", `/api/receipts/${rc.id}/verify`, { bearer: sup.bearer })).body.error.code, "forbidden_action");
  assert.equal((await call(env, "POST", `/api/receipts/${rc.id}/verify`, { bearer: supY.bearer })).body.error.code, "forbidden_action");
  assert.equal((await call(env, "POST", `/api/receipts/${rc.id}/verify`, { bearer: audY.bearer })).body.error.code, "forbidden_site");
  assert.equal((await call(env, "POST", "/api/receipts/rcpt-nope/verify", { bearer: pm.bearer })).status, 404);

  // Tamper 1: stored payload edited → payload_tampered (422) and an audit row.
  env.DB.raw("UPDATE receipts SET payload = REPLACE(payload, '\"counted\":18', '\"counted\":20') WHERE id = ?", rc.id);
  const t1 = await call(env, "POST", `/api/receipts/${rc.id}/verify`, { bearer: aud.bearer });
  assert.equal(t1.status, 422);
  assert.equal(t1.body.ok, false);
  assert.equal(t1.body.verified, false);
  assert.equal(t1.body.error.code, "payload_tampered");
  const failedAudit = env.DB.raw("SELECT * FROM audit_log WHERE action = 'receipt.verify_failed'");
  assert.equal(failedAudit.length, 1);
  assert.equal(failedAudit[0]!.entity_id, rc.id);
  assert.equal(JSON.parse(String(failedAudit[0]!.detail)).reason, "payload_tampered");

  // Tamper 2: signature edited → signature_invalid.
  env.DB.raw("UPDATE receipts SET signature = ? WHERE id = ?", "0".repeat(64), r2.body.receipt.id);
  const t2 = await call(env, "POST", `/api/receipts/${r2.body.receipt.id}/verify`, { bearer: pm.bearer });
  assert.equal(t2.status, 422);
  assert.equal(t2.body.error.code, "signature_invalid");

  // Tamper 3: totals edited → signature_invalid (totals are inside the signed core).
  env.DB.raw(
    "UPDATE receipts SET totals = ? WHERE id = ?",
    JSON.stringify({ lines: 2, varianceLines: 0, expected: 20, counted: 20, variance: 0, absVariance: 0 }),
    rep.body.receipt.id
  );
  const t3 = await call(env, "POST", `/api/receipts/${rep.body.receipt.id}/verify`, { bearer: pm.bearer });
  assert.equal(t3.status, 422);
  assert.equal(t3.body.error.code, "signature_invalid");

  // A different AUDIT_KEY cannot verify receipts signed with the real one.
  const wrongKey = { ...env, AUDIT_KEY: "another-key" } as TestEnv;
  const t4 = await call(wrongKey, "POST", `/api/receipts/${rep.body.receipt.id}/verify`, { bearer: pm.bearer });
  assert.equal(t4.status, 422);
  assert.equal(t4.body.error.code, "signature_invalid");

  // Missing AUDIT_KEY cannot create receipts.
  const noKey = { ...env, AUDIT_KEY: undefined } as TestEnv;
  const noKeyRes = await call(noKey, "POST", "/api/receipts", { bearer: sup.bearer, body: { kind: "report", sourceId: "rep-2", payload: { siteId: "sitex" } } });
  assert.equal(noKeyRes.status, 500);
  assert.equal(noKeyRes.body.error.code, "not_configured");

  // Creation and failed verifications are in the audit log.
  const actions = env.DB.raw("SELECT action FROM audit_log").map((r) => r.action);
  assert.equal(actions.filter((a) => a === "receipt.create").length, 3); // r1, r2, rep (duplicates are not re-logged)
  assert.equal(actions.filter((a) => a === "receipt.verify_failed").length, 4);
});

test("GR3 API — balance rebuild repairs drift; cookie writes need same origin", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);
  await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: { ...CATALOGUE, movements: [mv({ clientId: "o1", type: "opening", qty: 100, createdAt: 8000 })] },
  });

  // A clean rebuild reports no mismatch.
  const clean = await call(env, "POST", "/api/admin/rebuild", { bearer: owner.bearer });
  assert.equal(clean.status, 200);
  assert.deepEqual(clean.body.mismatches, []);
  assert.deepEqual(clean.body.rows, [{ itemId: "cement", locationId: "sitex", onHand: 100, movementSeq: 1, lastMovementAt: 8000 }]);

  // Drift the stored balance, then rebuild from the append-only movements.
  env.DB.raw("UPDATE stock_balances SET on_hand = 999, movement_seq = 5 WHERE item_id = 'cement' AND location_id = 'sitex'");
  const drift = await call(env, "POST", "/api/admin/rebuild", { bearer: owner.bearer });
  assert.equal(drift.status, 200);
  assert.deepEqual(drift.body.mismatches, [{ itemId: "cement", locationId: "sitex", live: 999, rebuilt: 100 }]);
  const repaired = env.DB.raw("SELECT on_hand, movement_seq FROM stock_balances WHERE item_id='cement' AND location_id='sitex'")[0]!;
  assert.equal(repaired.on_hand, 100);
  assert.equal(repaired.movement_seq, 1);
  // The rebuild is audited; ledger rows were never touched.
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM audit_log WHERE action='balances.rebuild'")[0]!.n, 2);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, 1);

  // Origin check: a cookie-authenticated write from another origin is refused.
  const evil = await call(env, "POST", "/api/sync/push", {
    cookie: owner.cookie,
    headers: { origin: "https://evil.example" },
    body: { movements: [mv({ clientId: "evil-1", type: "receipt", qty: 1 })] },
  });
  assert.equal(evil.status, 403);
  assert.equal(evil.body.error.code, "bad_origin");
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM stock_movements")[0]!.n, 1);
  // Same-origin cookie write works.
  const same = await call(env, "POST", "/api/sync/push", {
    cookie: owner.cookie,
    headers: { origin: BASE },
    body: { movements: [mv({ clientId: "web-1", type: "receipt", qty: 1, createdAt: 8100 })] },
  });
  assert.equal(same.status, 200);
  assert.equal(same.body.results[0].status, "stored");
  // A bearer device credential is not ambient: cross-origin is irrelevant.
  const bearerEvil = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    headers: { origin: "https://evil.example" },
    body: { movements: [mv({ clientId: "dev-1", type: "receipt", qty: 1, createdAt: 8200 })] },
  });
  assert.equal(bearerEvil.status, 200);
  // Same rules for redeem (an unauthenticated cookie-setting endpoint) and admin writes.
  const evilRedeem = await call(env, "POST", "/api/auth/redeem", { headers: { origin: "https://evil.example" }, body: { code: "SD-AAAA-BBBB-CCCC" } });
  assert.equal(evilRedeem.status, 403);
  assert.equal(evilRedeem.body.error.code, "bad_origin");
  const evilInvite = await call(env, "POST", "/api/admin/invites", { cookie: owner.cookie, headers: { origin: "https://evil.example" }, body: { role: "owner" } });
  assert.equal(evilInvite.status, 403);
  assert.equal(evilInvite.body.error.code, "bad_origin");
  const evilRebuild = await call(env, "POST", "/api/admin/rebuild", { cookie: owner.cookie, headers: { origin: "https://evil.example" } });
  assert.equal(evilRebuild.status, 403);
  assert.equal(evilRebuild.body.error.code, "bad_origin");

  // Unknown routes and wrong methods.
  const unknown = await call(env, "GET", "/api/nope", { bearer: owner.bearer });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "not_found");
  assert.equal((await call(env, "GET", "/not-api")).status, 404);
  assert.equal((await call(env, "GET", "/not-api")).body.error.code, "not_found");
  assert.equal((await call(env, "GET", "/api/sync/push", { bearer: owner.bearer })).status, 404);
  assert.equal((await call(env, "DELETE", "/api/me", { bearer: owner.bearer })).status, 404);
  assert.equal((await call(env, "GET", "/api/me")).status, 401); // auth runs before the 404
});

test("GR2 API — RedemptionGate: one-time claim per invite and per-IP rate limit", async () => {
  const store = new Map<string, unknown>();
  const state = {
    storage: {
      async get(k: string) {
        return store.get(k);
      },
      async put(k: string, v: unknown) {
        store.set(k, v);
      },
    },
  };
  const gate = new RedemptionGate(state as never, {} as Env);
  const claim = (body: unknown, method = "POST", path = "/claim") =>
    gate.fetch(
      new Request("https://gate" + path, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify(body) : undefined,
      })
    );

  assert.equal((await claim({}, "GET", "/claim")).status, 404);
  assert.equal((await claim({}, "POST", "/other")).status, 404);
  const bad = await claim({ ip: "1.1.1.1" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, "bad_request");

  // First claim wins; the same invite can never be claimed again, from any IP.
  const first = await claim({ inviteId: "inv-1", ip: "1.1.1.1" });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true });
  const second = await claim({ inviteId: "inv-1", ip: "2.2.2.2" });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error.code, "invite_used");

  // 30 attempts per minute per IP; the 31st is rate limited even for a fresh invite.
  for (let i = 0; i < 30; i++) {
    const res = await claim({ inviteId: `inv-rl-${i}`, ip: "9.9.9.9" });
    assert.equal(res.status, 200, `attempt ${i + 1}`);
  }
  const limited = await claim({ inviteId: "inv-rl-final", ip: "9.9.9.9" });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, "rate_limited");
  // Another IP is unaffected.
  assert.equal((await claim({ inviteId: "inv-other", ip: "8.8.8.8" })).status, 200);
});

test("GR2 API — owner admin lists: members and sites are owner-only", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);

  // Two sites and one scoped supervisor come from the normal flows.
  const pushed = await call(env, "POST", "/api/sync/push", {
    bearer: owner.bearer,
    body: CATALOGUE,
  });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  const sup = await inviteUser(env, owner.bearer, "supervisor", {
    siteIds: ["sitex"],
    displayName: "Sam Supervisor",
    emailHint: "sam@pavecon",
  });

  // Members: the owner + the supervisor, with scope, device count and last seen.
  const mem = await call(env, "GET", "/api/admin/memberships", { bearer: owner.bearer });
  assert.equal(mem.status, 200, JSON.stringify(mem.body));
  assert.equal(mem.body.members.length, 2);
  const json = JSON.stringify(mem.body);
  assert.equal(json.includes("credential"), false);
  assert.equal(json.includes("code_hash"), false);
  const supRow = mem.body.members.find((m: any) => m.userId === sup.userId);
  assert.equal(supRow.displayName, "Sam Supervisor");
  assert.equal(supRow.emailHint, "sam@pavecon");
  assert.equal(supRow.role, "supervisor");
  assert.equal(supRow.allSites, false);
  assert.deepEqual(supRow.siteIds, ["sitex"]);
  assert.equal(supRow.status, "active");
  assert.equal(supRow.devices, 1);
  assert.ok(supRow.lastSeenAt > 0);
  const ownerRow = mem.body.members.find((m: any) => m.userId === owner.userId);
  assert.equal(ownerRow.role, "owner");
  assert.equal(ownerRow.allSites, true);
  assert.deepEqual(ownerRow.siteIds, []);
  assert.equal(ownerRow.devices, 1);

  // Sites: the locations synced for the org.
  const sites = await call(env, "GET", "/api/admin/sites", { bearer: owner.bearer });
  assert.equal(sites.status, 200, JSON.stringify(sites.body));
  assert.deepEqual(
    sites.body.sites.map((s: any) => [s.id, s.name, s.kind, s.active]),
    [
      ["sitex", "Site X", "site", true],
      ["sitey", "Site Y", "site", true],
    ]
  );

  // Every other role is refused both lists; no credential is 401.
  const pm = await inviteUser(env, owner.bearer, "pm", { allSites: true, displayName: "Pat PM" });
  const aud = await inviteUser(env, owner.bearer, "auditor", { siteIds: ["sitex"], displayName: "Ari Auditor" });
  for (const who of [sup, pm, aud]) {
    for (const path of ["/api/admin/memberships", "/api/admin/sites"]) {
      const r = await call(env, "GET", path, { bearer: who.bearer });
      assert.equal(r.status, 403, `${path} as ${who.user.role}`);
      assert.equal(r.body.error.code, "forbidden_action");
    }
  }
  assert.equal((await call(env, "GET", "/api/admin/memberships")).status, 401);
  assert.equal((await call(env, "GET", "/api/admin/sites")).status, 401);

  // Revoking a membership shows in the list and clears its active devices.
  const supMember = mem.body.members.find((m: any) => m.userId === sup.userId);
  const revoked = await call(env, "POST", `/api/admin/memberships/${supMember.id}/revoke`, {
    bearer: owner.bearer,
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  const after = await call(env, "GET", "/api/admin/memberships", { bearer: owner.bearer });
  const supAfter = after.body.members.find((m: any) => m.userId === sup.userId);
  assert.equal(supAfter.status, "revoked");
  assert.ok(supAfter.revokedAt > 0);
  assert.equal(supAfter.devices, 0);
  // The revoked supervisor's next call is a 401.
  assert.equal((await call(env, "GET", "/api/me", { bearer: sup.bearer })).status, 401);
});

test("G29 API — report ingest: scoped submit, revisions, photos, pull merge and diary exceptions", async () => {
  const env = makeEnv();
  const owner = await bootstrapOwner(env);
  const pushed = await call(env, "POST", "/api/sync/push", { bearer: owner.bearer, body: CATALOGUE });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  const sup = await inviteUser(env, owner.bearer, "supervisor", { siteIds: ["sitex"], displayName: "Sam Supervisor" });
  const pm = await inviteUser(env, owner.bearer, "pm", { allSites: true, displayName: "Pat PM" });
  const aud = await inviteUser(env, owner.bearer, "auditor", { siteIds: ["sitex"], displayName: "Ari Auditor" });

  const todayIso = new Date().toISOString().slice(0, 10);
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const photoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
  const photoB64 = Buffer.from(photoBytes).toString("base64");
  const payload = {
    siteId: "sitex",
    site: "Site X",
    wip: "Slab poured",
    workforce: { a: [{ hours: 8 }], b: [] },
    materials: [],
    photos: [{ id: "ph-1" }],
  };
  const body = {
    id: "rep-1",
    siteId: "sitex",
    date: todayIso,
    shift: "day",
    project: "Riverside",
    site: "Site X",
    status: "submitted",
    recordedBy: "Sam",
    recordedAt: 1000,
    updatedAt: 2000,
    payload,
    photos: [
      { id: "ph-1", mime: "image/jpeg", dataBase64: photoB64, width: 640, height: 480, description: "Slab", takenAt: 1500 },
    ],
  };

  // Supervisor files a diary for their own site; the photo bytes are never echoed back.
  const sub = await call(env, "POST", "/api/reports", { bearer: sup.bearer, body });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
  assert.equal(sub.body.report.id, "rep-1");
  assert.equal(sub.body.report.revision, 1);
  assert.equal(sub.body.report.photoCount, 1);
  assert.equal(sub.body.report.status, "submitted");
  assert.equal(sub.body.report.submittedBy, sup.userId);
  assert.equal(sub.body.report.payload.wip, "Slab poured");
  assert.match(sub.body.report.payloadHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(sub.body).includes(photoB64), false);
  assert.equal(JSON.stringify(sub.body).includes("dataBase64"), false);

  // The same submission again is a duplicate (no revision bump); a changed payload bumps it.
  const dup = await call(env, "POST", "/api/reports", { bearer: sup.bearer, body });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.report.revision, 1);
  const rev2 = await call(env, "POST", "/api/reports", {
    bearer: sup.bearer,
    body: { ...body, payload: { ...payload, wip: "Slab cured" }, updatedAt: 3000 },
  });
  assert.equal(rev2.status, 201);
  assert.equal(rev2.body.report.revision, 2);
  assert.equal(rev2.body.report.payload.wip, "Slab cured");
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM reports WHERE id = 'rep-1'")[0]!.n, 1);
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM report_photos WHERE report_id = 'rep-1'")[0]!.n, 1);
  const auditRows = env.DB.raw("SELECT action, entity_id, site_id FROM audit_log WHERE action = 'report.submit' ORDER BY created_at");
  assert.equal(auditRows.length, 2);
  assert.equal(auditRows[0]!.entity_id, "rep-1");
  assert.equal(auditRows[0]!.site_id, "sitex");

  // Role + scope + validation checks.
  const crossSite = await call(env, "POST", "/api/reports", {
    bearer: sup.bearer,
    body: { ...body, id: "rep-y", siteId: "sitey" },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.body.error.code, "forbidden_site");
  for (const who of [pm, aud]) {
    const r = await call(env, "POST", "/api/reports", { bearer: who.bearer, body: { ...body, id: "rep-pm" } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "forbidden_action");
  }
  assert.equal((await call(env, "POST", "/api/reports", { body })).status, 401);
  assert.equal(
    (await call(env, "POST", "/api/reports", { cookie: owner.cookie, headers: { origin: "https://evil.test" }, body }))
      .body.error.code,
    "bad_origin"
  );
  const badCases: [Record<string, unknown>, string][] = [
    [{ ...body, id: "" }, "invalid_shape"],
    [{ ...body, id: "rep-nosite", siteId: "" }, "site_required"],
    [{ ...body, id: "rep-bad-site", siteId: "nope" }, "unknown_site"],
    [{ ...body, id: "rep-bad-date", date: "23-12-2026" }, "invalid_date"],
    [{ ...body, id: "rep-bad-payload", payload: "text" }, "invalid_shape"],
    [{ ...body, id: "rep-bad-photo", photos: [{ id: "p", mime: "image/gif", dataBase64: photoB64 }] }, "invalid_photo"],
    [{ ...body, id: "rep-bad-b64", photos: [{ id: "p", mime: "image/jpeg", dataBase64: "not base64!" }] }, "invalid_photo"],
    [{ ...body, id: "rep-nophoto-id", photos: [{ mime: "image/jpeg", dataBase64: photoB64 }] }, "invalid_photo"],
    [{ ...body, id: "rep-1", siteId: "sitey" }, "site_mismatch"],
  ];
  for (const [badBody, code] of badCases) {
    const r = await call(env, "POST", "/api/reports", { bearer: owner.bearer, body: badBody });
    assert.equal(r.body.error.code, code, JSON.stringify(badBody));
  }
  // A payload over the cap is refused.
  const huge = await call(env, "POST", "/api/reports", {
    bearer: owner.bearer,
    body: { ...body, id: "rep-huge", payload: { blob: "x".repeat(600_001) } },
  });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error.code, "payload_too_large");
  assert.equal(env.DB.raw("SELECT COUNT(*) AS n FROM reports WHERE id = 'rep-huge'")[0]!.n, 0);

  // A draft diary for sitex, last touched 60 h ago, and an older sitey diary (3 days ago).
  const draft = await call(env, "POST", "/api/reports", {
    bearer: sup.bearer,
    body: {
      id: "rep-draft",
      siteId: "sitex",
      date: todayIso,
      status: "draft",
      updatedAt: Date.now() - 60 * 60 * 60 * 1000,
      payload: { wip: "Draft" },
    },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.report.status, "draft");
  const oldY = await call(env, "POST", "/api/reports", {
    bearer: owner.bearer,
    body: {
      id: "rep-y-old",
      siteId: "sitey",
      date: threeDaysAgo,
      payload: { siteId: "sitey" },
      photos: [{ id: "ph-y", mime: "image/png", dataBase64: photoB64 }],
    },
  });
  assert.equal(oldY.status, 201, JSON.stringify(oldY.body));

  // Lists are scoped by role; siteId outside scope is refused; since filters by received_at.
  const supList = await call(env, "GET", "/api/reports", { bearer: sup.bearer });
  assert.equal(supList.status, 200);
  assert.deepEqual(supList.body.reports.map((r: any) => r.id).sort(), ["rep-1", "rep-draft"]);
  const audList = await call(env, "GET", "/api/reports", { bearer: aud.bearer });
  assert.deepEqual(audList.body.reports.map((r: any) => r.id).sort(), ["rep-1", "rep-draft"]);
  const pmList = await call(env, "GET", "/api/reports", { bearer: pm.bearer });
  assert.deepEqual(pmList.body.reports.map((r: any) => r.id).sort(), ["rep-1", "rep-draft", "rep-y-old"]);
  assert.equal((await call(env, "GET", "/api/reports?siteId=sitey", { bearer: aud.bearer })).status, 403);
  assert.equal((await call(env, "GET", "/api/reports?siteId=sitey", { bearer: aud.bearer })).body.error.code, "forbidden_site");
  const afterAll = await call(env, "GET", `/api/reports?since=${pmList.body.serverTime + 1}`, { bearer: pm.bearer });
  assert.deepEqual(afterAll.body.reports, []);
  assert.equal((await call(env, "GET", "/api/reports")).status, 401);

  // One report with its photo metadata; the photo endpoint streams the stored bytes.
  const one = await call(env, "GET", "/api/reports/rep-1", { bearer: aud.bearer });
  assert.equal(one.status, 200);
  assert.equal(one.body.report.revision, 2);
  assert.equal(one.body.report.photoCount, 1);
  assert.deepEqual(one.body.photos.map((p: any) => [p.id, p.mime, p.bytes, p.description, p.width, p.height]), [
    ["ph-1", "image/jpeg", photoBytes.length, "Slab", 640, 480],
  ]);
  assert.equal(JSON.stringify(one.body).includes("dataBase64"), false);
  assert.equal("data" in one.body.photos[0], false);
  assert.equal((await call(env, "GET", "/api/reports/nope", { bearer: aud.bearer })).status, 404);
  assert.equal((await call(env, "GET", "/api/reports/rep-y-old", { bearer: aud.bearer })).status, 403);

  const photoRes = await worker.fetch(
    new Request(BASE + "/api/reports/rep-1/photos/ph-1", { headers: { authorization: `Bearer ${aud.bearer}` } }),
    env
  );
  assert.equal(photoRes.status, 200);
  assert.equal(photoRes.headers.get("content-type"), "image/jpeg");
  assert.equal(photoRes.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await photoRes.arrayBuffer()), photoBytes);
  assert.equal((await call(env, "GET", "/api/reports/rep-1/photos/nope", { bearer: aud.bearer })).status, 404);
  assert.equal((await call(env, "GET", "/api/reports/rep-y-old/photos/ph-y", { bearer: aud.bearer })).status, 403);
  assert.equal((await call(env, "GET", "/api/reports/rep-1/photos/ph-1")).status, 401);

  // Pull carries reports (payload + photoCount, no photo bytes), scoped like the ledger.
  const audPull = await call(env, "GET", "/api/sync/pull?since=0", { bearer: aud.bearer });
  assert.deepEqual(audPull.body.reports.map((r: any) => r.id).sort(), ["rep-1", "rep-draft"]);
  const pulled1 = audPull.body.reports.find((r: any) => r.id === "rep-1");
  assert.equal(pulled1.payload.wip, "Slab cured");
  assert.equal(pulled1.photoCount, 1);
  assert.equal(JSON.stringify(audPull.body).includes(photoB64), false);
  const pmPull = await call(env, "GET", "/api/sync/pull?since=0", { bearer: pm.bearer });
  assert.equal(pmPull.body.reports.some((r: any) => r.id === "rep-y-old"), true);

  // Diary rules: sitex's draft is stuck (60 h > 48 h); sitey's last diary is 3 days old (inside 7 days).
  const ownerEx = await call(env, "GET", "/api/manager/exceptions", { bearer: owner.bearer });
  assert.deepEqual(ownerEx.body.exceptions.map((e: any) => e.id), ["out:cement:sitex", "stuck_draft:rep-draft"]);
  const stuckRow = ownerEx.body.exceptions[1];
  assert.equal(stuckRow.rule, "stuck_draft");
  assert.equal(stuckRow.siteId, "sitex");
  assert.equal(stuckRow.entityType, "report");
  assert.equal(stuckRow.href, `#/date/${todayIso}`);
  assert.match(stuckRow.message, /^Draft diary for Site X on \d{4}-\d{2}-\d{2} has not been submitted for 6[01] h\.$/);
  assert.deepEqual(ownerEx.body.rules, {
    varianceThreshold: 0,
    backdateDays: 7,
    unreceivedHours: 24,
    missingDiaryDays: 7,
    draftHours: 48,
  });
  // Stricter params bring the missing diary back and silence the draft.
  const strictEx = await call(env, "GET", "/api/manager/exceptions?missingDiaryDays=2&draftHours=100", { bearer: owner.bearer });
  assert.deepEqual(strictEx.body.exceptions.map((e: any) => e.id), ["out:cement:sitex", "missing_diary:sitey"]);
  const missRow = strictEx.body.exceptions[1];
  assert.equal(missRow.entityType, "site");
  assert.equal(missRow.href, "#/report");
  assert.match(missRow.message, /^Site Y — no diary submitted in the last 2 days \(last: \d{4}-\d{2}-\d{2}\)\.$/);
  assert.deepEqual(strictEx.body.rules, {
    varianceThreshold: 0,
    backdateDays: 7,
    unreceivedHours: 24,
    missingDiaryDays: 2,
    draftHours: 100,
  });
  // Scoped auditor (sitex only) never sees sitey's missing diary; supervisor cannot read the queue at all.
  const audEx = await call(env, "GET", "/api/manager/exceptions?missingDiaryDays=2", { bearer: aud.bearer });
  assert.deepEqual(audEx.body.exceptions.map((e: any) => e.id), ["out:cement:sitex", "stuck_draft:rep-draft"]);
  assert.equal((await call(env, "GET", "/api/manager/exceptions", { bearer: sup.bearer })).status, 403);
});
