/* Cloud client tests (gate G26): api.ts fetch/session/role helpers and the
   outbox → push/pull mapping in outbox.ts. Runs in Node against
   fake-indexeddb with a stub fetch; no network, no browser. */
import "fake-indexeddb/auto";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { blankReport, db } from "../src/db.ts";
import { normalizeSiteKey } from "../src/lib/siteKey.ts";
import { submitLocation } from "../src/diary/stockLink.ts";
import {
  CLOUD_PAUSED_KEY,
  CLOUD_STORE_KEY,
  cloudAdminAudit,
  cloudAdminInvites,
  cloudAdminMembers,
  cloudAdminSites,
  cloudCreateInvite,
  cloudExceptions,
  cloudFetch,
  cloudRebuild,
  cloudRevokeInvite,
  cloudRevokeMembership,
  inviteStatus,
  isPaused,
  loadSession,
  redeemInvite,
  roleCan,
  saveSession,
  setPaused,
  type CloudSession,
} from "../src/cloud/api.ts";
import { applyPull, pushOutbox, submitReportToCloud, summariseResults, syncNow, toPushBody } from "../src/cloud/outbox.ts";
import type { StockCount, StockItem, StockLevel, StockLocation, StockMovement } from "../src/register/types.ts";

/* ---- memory localStorage (Node has no storage without a flag) --------- */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => {
      m.set(k, String(v));
    },
    removeItem: (k: string) => {
      m.delete(k);
    },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() {
      return m.size;
    },
  };
}
const storage = memoryStorage();
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });

const SESSION: CloudSession = {
  baseUrl: "",
  credential: "dev-cred-1",
  user: { id: "u1", displayName: "Sam Field", role: "supervisor", allSites: false, siteIds: ["site-x"] },
  orgId: "org-1",
  since: 0,
  lastSyncAt: null,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fakeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>
): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/* ---- fixtures ---------------------------------------------------------- */
const item: StockItem = {
  id: "cement",
  name: "Cement",
  unit: "bags",
  category: "Masonry",
  active: true,
  isSample: false,
  createdAt: 1,
};
const site: StockLocation = {
  id: "site-x",
  name: "Site X",
  kind: "site",
  siteKey: "site-x",
  active: true,
  isSample: false,
  createdAt: 1,
};
const level: StockLevel = {
  id: "lvl-cement-site-x",
  itemId: "cement",
  locationId: "site-x",
  reorderLevel: 20,
  targetQty: 100,
  supplier: "Hardware",
  active: true,
  updatedAt: 2,
};
const movement: StockMovement = {
  id: "mv-1",
  clientId: "cl-1",
  itemId: "cement",
  locationId: "site-x",
  date: "2026-12-23",
  type: "receipt",
  qty: 10,
  unit: "bags",
  reference: "DN-1",
  party: "Hardware",
  note: "",
  createdAt: 10,
  recordedBy: "Sam",
  syncState: "pending",
};
const count: StockCount = {
  id: "ct-1",
  clientId: "cl-count-1",
  locationId: "site-x",
  date: "2026-12-23",
  countedBy: "Sam",
  baseMovementSeq: 1,
  lines: [{ itemId: "cement", expected: 10, counted: 9, variance: -1, reason: "wastage" }],
  status: "posted",
  postedAt: 20,
  createdAt: 19,
  syncState: "pending",
};

async function resetDb() {
  await db.transaction(
    "rw",
    [db.stockItems, db.stockLocations, db.stockLevels, db.stockMovements, db.stockCounts, db.stockBalances, db.reports, db.photos],
    async () => {
      await db.stockItems.clear();
      await db.stockLocations.clear();
      await db.stockLevels.clear();
      await db.stockMovements.clear();
      await db.stockCounts.clear();
      await db.stockBalances.clear();
      await db.reports.clear();
      await db.photos.clear();
    }
  );
}

beforeEach(async () => {
  storage.clear();
  await resetDb();
});

after(() => {
  db.close();
});

/* ---- api.ts ------------------------------------------------------------ */
test("G26 api — session store round trip, corrupt values rejected, pause flag", () => {
  assert.equal(loadSession(), null);
  const s: CloudSession = { ...SESSION, since: 1234, lastSyncAt: 5678 };
  saveSession(s);
  assert.deepEqual(loadSession(), s);
  assert.ok(storage.getItem(CLOUD_STORE_KEY));

  storage.setItem(CLOUD_STORE_KEY, "{not json");
  assert.equal(loadSession(), null);
  storage.setItem(CLOUD_STORE_KEY, JSON.stringify({ credential: "", user: SESSION.user }));
  assert.equal(loadSession(), null);
  storage.setItem(CLOUD_STORE_KEY, JSON.stringify({ credential: "x", user: { role: "owner" } }));
  assert.equal(loadSession(), null);
  /* Unknown siteIds entries are dropped, missing baseUrl defaults to "". */
  storage.setItem(
    CLOUD_STORE_KEY,
    JSON.stringify({ credential: "x", user: { id: "u", displayName: "D", role: "pm", allSites: true, siteIds: ["a", 3] }, since: -5 })
  );
  const loaded = loadSession()!;
  assert.equal(loaded.baseUrl, "");
  assert.deepEqual(loaded.user.siteIds, ["a"]);
  assert.equal(loaded.since, 0);
  assert.equal(loaded.lastSyncAt, null);

  assert.equal(isPaused(), false);
  setPaused(true);
  assert.equal(storage.getItem(CLOUD_PAUSED_KEY), "1");
  assert.equal(isPaused(), true);
  setPaused(false);
  assert.equal(isPaused(), false);

  saveSession(null);
  assert.equal(loadSession(), null);
});

test("G26 api — roleCan mirrors the server matrix", () => {
  const actions = ["push", "exceptions", "export", "receipt_create", "receipt_verify", "audit"] as const;
  const expected: Record<string, Record<string, boolean>> = {
    owner: { push: true, exceptions: true, export: true, receipt_create: true, receipt_verify: true, audit: true },
    pm: { push: false, exceptions: true, export: true, receipt_create: false, receipt_verify: true, audit: false },
    supervisor: { push: true, exceptions: false, export: false, receipt_create: true, receipt_verify: false, audit: false },
    auditor: { push: false, exceptions: true, export: true, receipt_create: false, receipt_verify: true, audit: false },
  };
  for (const role of Object.keys(expected) as (keyof typeof expected)[]) {
    for (const a of actions) {
      assert.equal(roleCan(role, a), expected[role]![a], `${role} ${a}`);
    }
  }
});

test("G26 api — cloudFetch sends the bearer, parses envelopes, pauses on 401 and recovers", async () => {
  let reply: () => Response | Promise<Response> = () =>
    jsonResponse(200, { ok: true, serverTime: 42, balances: [] });
  const { fetchImpl, calls } = fakeFetch((_url, init) => {
    return reply();
  });

  const okRes = await cloudFetch<{ ok: true; serverTime: number }>("POST", "/api/sync/push", {
    session: SESSION,
    body: { items: [] },
    fetchImpl,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 200);
  if (okRes.ok) assert.equal(okRes.data.serverTime, 42);
  assert.equal(calls[0]!.url, "/api/sync/push");
  assert.equal(calls[0]!.init.method, "POST");
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer dev-cred-1");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(calls[0]!.init.body, JSON.stringify({ items: [] }));
  assert.equal(calls[0]!.init.credentials, "same-origin");

  /* 401 error envelope → paused, conflicts/results passed through */
  reply = () =>
    jsonResponse(401, { ok: false, error: { code: "credential_revoked", message: "Device access was revoked." } });
  const denied = await cloudFetch("POST", "/api/sync/push", { session: SESSION, body: {}, fetchImpl });
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.status, 401);
    assert.equal(denied.code, "credential_revoked");
    assert.equal(denied.message, "Device access was revoked.");
  }
  assert.equal(isPaused(), true);

  /* 409 count_stale keeps conflicts + results */
  reply = () =>
    jsonResponse(409, {
      ok: false,
      error: { code: "count_stale", message: "Count is stale.", conflicts: [{ clientId: "cl-count-1", itemId: "cement", currentSeq: 3 }] },
      results: [{ kind: "movement", clientId: "cl-1", status: "stored", id: "mv-1" }],
    });
  const stale = await cloudFetch("POST", "/api/sync/push", { session: SESSION, body: {}, fetchImpl });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.code, "count_stale");
    assert.deepEqual(stale.conflicts, [{ clientId: "cl-count-1", itemId: "cement", currentSeq: 3 }]);
    assert.equal(stale.results?.length, 1);
  }
  assert.equal(isPaused(), true, "409 does not clear the pause flag");

  /* next 2xx clears the pause flag */
  reply = () => jsonResponse(200, { ok: true, serverTime: 43, balances: [] });
  await cloudFetch("GET", "/api/me", { session: SESSION, fetchImpl });
  assert.equal(isPaused(), false);

  /* network failure → offline, no throw */
  const offline = await cloudFetch("GET", "/api/me", {
    session: SESSION,
    fetchImpl: (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch,
  });
  assert.equal(offline.ok, false);
  if (!offline.ok) {
    assert.equal(offline.status, 0);
    assert.equal(offline.code, "offline");
  }

  /* non-JSON error page still yields an error envelope */
  reply = () => new Response("<html>bad gateway</html>", { status: 502 });
  const bad = await cloudFetch("GET", "/api/me", { session: SESSION, fetchImpl });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.status, 502);
    assert.equal(bad.code, "http_502");
  }
});

test("G26 api — redeemInvite normalises the code, stores the session, rejects bad responses", async () => {
  let status = 200;
  let payload: unknown = {
    ok: true,
    deviceCredential: "cred-9",
    deviceId: "dev-9",
    orgId: "org-7",
    user: { id: "u9", displayName: "Pat PM", role: "pm", allSites: true, siteIds: [] },
  };
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse(status, payload));

  const res = await redeemInvite("  sd-abcd-efgh-ijkl ", "  Pat's phone ", fetchImpl);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.data.session.credential, "cred-9");
    assert.equal(res.data.session.user.role, "pm");
    assert.equal(res.data.session.orgId, "org-7");
    assert.equal(res.data.deviceId, "dev-9");
  }
  assert.equal(calls[0]!.url, "/api/auth/redeem");
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, undefined);
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    code: "SD-ABCD-EFGH-IJKL",
    deviceLabel: "Pat's phone",
  });
  assert.equal(loadSession()?.credential, "cred-9");

  /* empty label falls back to "Field device" */
  storage.clear();
  await redeemInvite("SD-1111-2222-3333", "   ", fetchImpl);
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), {
    code: "SD-1111-2222-3333",
    deviceLabel: "Field device",
  });

  /* server error → not stored, message surfaced */
  storage.clear();
  status = 404;
  payload = { ok: false, error: { code: "invite_invalid", message: "That code is not valid." } };
  const bad = await redeemInvite("SD-0000-0000-0000", "x", fetchImpl);
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.code, "invite_invalid");
    assert.equal(bad.message, "That code is not valid.");
  }
  assert.equal(loadSession(), null);

  /* 200 without a credential → bad_response, not stored */
  status = 200;
  payload = { ok: true, user: { role: "owner" } };
  const weird = await redeemInvite("SD-0000-0000-0001", "x", fetchImpl);
  assert.equal(weird.ok, false);
  if (!weird.ok) assert.equal(weird.code, "bad_response");
  assert.equal(loadSession(), null);
});

test("G26 api — cloudExceptions builds the rule query string", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    jsonResponse(200, { ok: true, exceptions: [], count: 0, rules: { varianceThreshold: 5, backdateDays: 2, unreceivedHours: 24 } })
  );
  const res = await cloudExceptions(SESSION, { siteId: "site x", varianceThreshold: 5, backdateDays: 2, unreceivedHours: 24 }, fetchImpl);
  assert.equal(res.ok, true);
  assert.equal(
    calls[0]!.url,
    "/api/manager/exceptions?siteId=site+x&varianceThreshold=5&backdateDays=2&unreceivedHours=24"
  );
  await cloudExceptions(SESSION, {}, fetchImpl);
  assert.equal(calls[1]!.url, "/api/manager/exceptions");
});

/* ---- outbox.ts --------------------------------------------------------- */
test("G26 outbox — toPushBody keeps server fields and drops local-only ones", () => {
  const body = toPushBody({
    items: [item],
    locations: [site],
    levels: [level],
    movements: [
      movement,
      { ...movement, id: "mv-2", clientId: "cl-2", type: "issue", direction: undefined, reason: "damage", reversesId: "mv-1", transferId: "t-1" },
    ],
    counts: [count],
  });
  assert.deepEqual(body.items, [
    { id: "cement", name: "Cement", unit: "bags", category: "Masonry", active: true, createdAt: 1 },
  ]);
  assert.deepEqual(body.locations, [
    { id: "site-x", name: "Site X", kind: "site", active: true, createdAt: 1 },
  ]);
  assert.equal("isSample" in body.items[0]!, false);
  assert.equal("siteKey" in body.locations[0]!, false);
  assert.deepEqual(body.levels, [
    { id: "lvl-cement-site-x", itemId: "cement", locationId: "site-x", reorderLevel: 20, targetQty: 100, supplier: "Hardware", active: true, updatedAt: 2 },
  ]);
  const m1 = body.movements[0]!;
  assert.equal(m1.clientId, "cl-1");
  assert.equal("syncState" in m1, false);
  assert.equal("direction" in m1, false);
  assert.equal("reason" in m1, false);
  const m2 = body.movements[1]!;
  assert.equal(m2.reason, "damage");
  assert.equal(m2.reversesId, "mv-1");
  assert.equal(m2.transferId, "t-1");
  assert.equal("direction" in m2, false);
  assert.deepEqual(body.counts[0], {
    id: "ct-1",
    clientId: "cl-count-1",
    locationId: "site-x",
    date: "2026-12-23",
    countedBy: "Sam",
    baseMovementSeq: 1,
    status: "posted",
    postedAt: 20,
    createdAt: 19,
    lines: [{ itemId: "cement", expected: 10, counted: 9, variance: -1, reason: "wastage" }],
  });
  assert.equal("syncState" in body.counts[0]!, false);
});

test("G26 outbox — summariseResults counts stored, duplicate and rejected rows", () => {
  const s = summariseResults([
    { kind: "item", clientId: "i1", status: "stored" },
    { kind: "movement", clientId: "m1", status: "duplicate" },
    { kind: "movement", clientId: "m2", status: "rejected", reason: "negative_stock" },
    { kind: "count", clientId: "c1", status: "rejected" },
  ]);
  assert.equal(s.pushed, 1);
  assert.equal(s.duplicates, 1);
  assert.equal(s.rejected, 2);
  assert.deepEqual(s.rejectedRows, [
    { kind: "movement", clientId: "m2", reason: "negative_stock" },
    { kind: "count", clientId: "c1", reason: "rejected" },
  ]);
});

test("G26 outbox — pushOutbox marks stored/duplicate uploaded and rejected failed", async () => {
  await db.stockItems.add(item);
  await db.stockLocations.add(site);
  await db.stockLevels.add(level);
  await db.stockMovements.add(movement);
  await db.stockMovements.add({ ...movement, id: "mv-2", clientId: "cl-2", type: "issue" });
  await db.stockMovements.add({ ...movement, id: "mv-3", clientId: "cl-3", type: "issue", syncState: "uploaded" });
  await db.stockCounts.add(count);

  const { fetchImpl, calls } = fakeFetch(() =>
    jsonResponse(200, {
      ok: true,
      results: [
        { kind: "movement", clientId: "cl-1", status: "stored", id: "mv-1" },
        { kind: "movement", clientId: "cl-2", status: "rejected", reason: "negative_stock" },
        { kind: "count", clientId: "cl-count-1", status: "duplicate" },
      ],
      balances: [],
    })
  );
  const sum = await pushOutbox(SESSION, fetchImpl);
  assert.equal(sum.pushed, 1);
  assert.equal(sum.duplicates, 1);
  assert.equal(sum.rejected, 1);
  assert.equal(sum.paused, false);
  assert.equal(sum.offline, false);
  assert.deepEqual(sum.conflicts, []);
  assert.deepEqual(sum.rejectedRows, [{ kind: "movement", clientId: "cl-2", reason: "negative_stock" }]);

  /* only pending rows are sent; uploaded ones are left out */
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.deepEqual(body.movements.map((m: { clientId: string }) => m.clientId), ["cl-1", "cl-2"]);
  assert.deepEqual(body.counts.map((c: { clientId: string }) => c.clientId), ["cl-count-1"]);
  assert.equal(body.items.length, 1);
  assert.equal(body.locations.length, 1);
  assert.equal(body.levels.length, 1);

  assert.equal((await db.stockMovements.get("mv-1"))!.syncState, "uploaded");
  assert.equal((await db.stockMovements.get("mv-2"))!.syncState, "failed");
  assert.equal((await db.stockMovements.get("mv-3"))!.syncState, "uploaded");
  assert.equal((await db.stockCounts.get("ct-1"))!.syncState, "uploaded");
});

test("G26 outbox — 409 count_stale keeps the count failed, applies other rows and surfaces the conflict", async () => {
  await db.stockItems.add(item);
  await db.stockLocations.add(site);
  await db.stockLevels.add(level);
  await db.stockMovements.add(movement);
  await db.stockCounts.add(count);

  const { fetchImpl } = fakeFetch(() =>
    jsonResponse(409, {
      ok: false,
      error: {
        code: "count_stale",
        message: "Count is stale.",
        conflicts: [{ clientId: "cl-count-1", itemId: "cement", currentSeq: 4 }],
      },
      results: [
        { kind: "item", clientId: "cement", status: "stored" },
        { kind: "movement", clientId: "cl-1", status: "stored" },
        { kind: "count", clientId: "cl-count-1", status: "rejected", reason: "count_stale" },
      ],
      balances: [{ itemId: "cement", locationId: "site-x", onHand: 9, movementSeq: 4 }],
    })
  );
  const sum = await pushOutbox(SESSION, fetchImpl);
  assert.deepEqual(sum.conflicts, [{ clientId: "cl-count-1", itemId: "cement", currentSeq: 4 }]);
  assert.equal(sum.pushed, 2);
  assert.equal(sum.rejected, 0, "a stale count is shown as a conflict, not as a refused row");
  assert.deepEqual(sum.rejectedRows, []);
  assert.equal(sum.error, undefined);
  assert.equal((await db.stockMovements.get("mv-1"))!.syncState, "uploaded");
  assert.equal((await db.stockCounts.get("ct-1"))!.syncState, "failed");
});

test("G26 outbox — 401 pauses without touching rows, offline reports offline, paused outbox sends nothing", async () => {
  await db.stockMovements.add(movement);

  const denied = fakeFetch(() =>
    jsonResponse(401, { ok: false, error: { code: "credential_revoked", message: "Revoked." } })
  );
  const paused = await pushOutbox(SESSION, denied.fetchImpl);
  assert.equal(paused.paused, true);
  assert.equal(paused.pushed, 0);
  assert.equal((await db.stockMovements.get("mv-1"))!.syncState, "pending");
  assert.equal(isPaused(), true, "401 sets the pause flag");

  /* while paused, pushOutbox short-circuits: no fetch at all */
  const short = await pushOutbox(SESSION, denied.fetchImpl);
  assert.equal(short.paused, true);
  assert.equal(denied.calls.length, 1);

  setPaused(false);
  const offline = await pushOutbox(SESSION, (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch);
  assert.equal(offline.offline, true);
  assert.equal(offline.paused, false);
  assert.ok(offline.error);
  assert.equal((await db.stockMovements.get("mv-1"))!.syncState, "pending");

  /* other server errors (403 forbidden_site) surface as an error, rows stay pending */
  const forbidden = await pushOutbox(SESSION, fakeFetch(() =>
    jsonResponse(403, { ok: false, error: { code: "forbidden_site", message: "Not your site." } })
  ).fetchImpl);
  assert.equal(forbidden.error, "forbidden_site: Not your site.");
  assert.equal((await db.stockMovements.get("mv-1"))!.syncState, "pending");
});

test("G26 outbox — sample rows never leave the device", async () => {
  await db.stockItems.add({ ...item, id: "sample-item", name: "Sample cement", isSample: true });
  await db.stockLocations.add({ ...site, id: "sample-loc", name: "Sample site", isSample: true });
  await db.stockLevels.add({ ...level, id: "lvl-sample", itemId: "sample-item", locationId: "sample-loc" });
  await db.stockMovements.add({ ...movement, id: "mv-sample", clientId: "cl-sample", itemId: "sample-item", locationId: "sample-loc" });
  await db.stockCounts.add({ ...count, id: "ct-sample", clientId: "cl-count-sample", locationId: "sample-loc" });
  await db.stockItems.add(item);
  await db.stockLocations.add(site);
  await db.stockMovements.add(movement);

  const { fetchImpl, calls } = fakeFetch(() =>
    jsonResponse(200, { ok: true, results: [], balances: [] })
  );
  await pushOutbox(SESSION, fetchImpl);
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.deepEqual(body.items.map((i: { id: string }) => i.id), ["cement"]);
  assert.deepEqual(body.locations.map((l: { id: string }) => l.id), ["site-x"]);
  assert.deepEqual(body.levels, []);
  assert.deepEqual(body.movements.map((m: { clientId: string }) => m.clientId), ["cl-1"]);
  assert.deepEqual(body.counts, []);
  /* the sample rows stay pending locally (untouched) */
  assert.equal((await db.stockMovements.get("mv-sample"))!.syncState, "pending");
});

test("G26 outbox — syncNow pushes, pulls, advances the cursor and saves the session", async () => {
  await db.stockItems.add(item);
  await db.stockLocations.add(site);
  await db.stockLevels.add(level);
  await db.stockMovements.add(movement);
  let calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${(init?.method ?? "GET")} ${url}`);
    if (url === "/api/sync/push") {
      return jsonResponse(200, {
        ok: true,
        results: [{ kind: "movement", clientId: "cl-1", status: "stored", id: "mv-1" }],
        balances: [],
      });
    }
    return jsonResponse(200, {
      ok: true,
      serverTime: 9000,
      since: 0,
      items: [],
      locations: [],
      levels: [],
      balances: [{ itemId: "cement", locationId: "site-x", onHand: 10, movementSeq: 1 }],
      movements: [{ id: "mv-1" }],
      counts: [],
    });
  }) as typeof fetch;

  const out = await syncNow({ ...SESSION, since: 100 }, fetchImpl);
  assert.deepEqual(calls, ["POST /api/sync/push", "GET /api/sync/pull?since=100"]);
  assert.equal(out.push.pushed, 1);
  assert.deepEqual(out.pulled, {
    balances: 1,
    movements: 1,
    counts: 0,
    items: 0,
    locations: 0,
    levels: 0,
    added: 0,
    updated: 0,
    reports: 0,
  });
  assert.equal(out.session.since, 9000);
  assert.ok(out.session.lastSyncAt && out.session.lastSyncAt > 0);
  const saved = loadSession();
  assert.equal(saved?.since, 9000);
  assert.equal(saved?.credential, SESSION.credential);
  assert.equal((await db.stockMovements.get("mv-1"))!.syncState, "uploaded");

  /* paused push skips the pull entirely */
  setPaused(true);
  calls = [];
  const out2 = await syncNow(out.session, fetchImpl);
  assert.deepEqual(calls, []);
  assert.equal(out2.push.paused, true);
  assert.equal(out2.pulled, null);
  assert.equal(out2.session.since, 9000);
});

test("G27 admin — invite status, owner-only role checks and admin calls", async () => {
  /* roleCan gates the admin actions to the owner only. */
  for (const role of ["owner", "pm", "supervisor", "auditor"] as const) {
    const owner = role === "owner";
    assert.equal(roleCan(role, "invite"), owner, `${role} invite`);
    assert.equal(roleCan(role, "revoke"), owner, `${role} revoke`);
    assert.equal(roleCan(role, "rebuild"), owner, `${role} rebuild`);
  }

  /* Invite status is derived from timestamps: revoked beats used beats expired. */
  const base = { redeemedAt: null, revokedAt: null, expiresAt: 1000 };
  assert.equal(inviteStatus(base, 500), "active");
  assert.equal(inviteStatus(base, 1001), "expired");
  assert.equal(inviteStatus({ ...base, redeemedAt: 600 }, 1001), "used");
  assert.equal(inviteStatus({ ...base, redeemedAt: 600, revokedAt: 700 }, 800), "revoked");
  assert.equal(inviteStatus({ ...base, revokedAt: 700 }, 800), "revoked");

  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url === "/api/admin/invites" && init?.method === "POST") {
      return jsonResponse(200, {
        ok: true,
        code: "SD-ABCD-EFGH-JKLM",
        invite: {
          id: "inv-1",
          role: "supervisor",
          allSites: false,
          siteIds: ["site-x"],
          displayName: "Sam",
          emailHint: null,
          expiresAt: 5000,
          redeemedAt: null,
          revokedUserId: null,
          revokedAt: null,
          codeHint: "JKLM",
          createdBy: "usr-owner",
          createdAt: 1000,
          reason: "new storekeeper",
        },
      });
    }
    if (url === "/api/admin/invites" && init?.method === "GET") return jsonResponse(200, { ok: true, invites: [] });
    if (url === "/api/admin/invites/inv-1/revoke") return jsonResponse(200, { ok: true, id: "inv-1", revokedAt: 2000 });
    if (url === "/api/admin/memberships" && init?.method === "GET") return jsonResponse(200, { ok: true, members: [] });
    if (url === "/api/admin/memberships/mem-2/revoke") return jsonResponse(200, { ok: true, id: "mem-2", revokedAt: 3000 });
    if (url === "/api/admin/sites") return jsonResponse(200, { ok: true, sites: [{ id: "site-x", name: "Site X", kind: "site", active: true }] });
    if (url === "/api/admin/audit?limit=20") return jsonResponse(200, { ok: true, audit: [] });
    if (url === "/api/admin/rebuild") return jsonResponse(200, { ok: true, rows: [], mismatches: [] });
    return jsonResponse(404, { ok: false, error: { code: "not_mocked", message: url } });
  }) as typeof fetch;

  const owner: CloudSession = { ...SESSION, user: { ...SESSION.user, role: "owner", allSites: true, siteIds: [] } };
  const created = await cloudCreateInvite(
    owner,
    { role: "supervisor", siteIds: ["site-x"], displayName: "Sam", reason: "new storekeeper", expiresInHours: 72 },
    fetchImpl
  );
  assert.equal(created.ok, true);
  assert.equal((created as { ok: true; data: { code: string } }).data.code, "SD-ABCD-EFGH-JKLM");
  assert.equal((await cloudAdminInvites(owner, fetchImpl)).ok, true);
  assert.equal((await cloudRevokeInvite(owner, "inv-1", fetchImpl)).ok, true);
  assert.equal((await cloudAdminMembers(owner, fetchImpl)).ok, true);
  assert.equal((await cloudRevokeMembership(owner, "mem-2", fetchImpl)).ok, true);
  assert.equal((await cloudAdminSites(owner, fetchImpl)).ok, true);
  assert.equal((await cloudAdminAudit(owner, 20, fetchImpl)).ok, true);
  assert.equal((await cloudRebuild(owner, fetchImpl)).ok, true);

  assert.deepEqual(
    calls.map((c) => `${(c.init.method ?? "GET")} ${c.url}`),
    [
      "POST /api/admin/invites",
      "GET /api/admin/invites",
      "POST /api/admin/invites/inv-1/revoke",
      "GET /api/admin/memberships",
      "POST /api/admin/memberships/mem-2/revoke",
      "GET /api/admin/sites",
      "GET /api/admin/audit?limit=20",
      "POST /api/admin/rebuild",
    ]
  );
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${owner.credential}`);
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    role: "supervisor",
    siteIds: ["site-x"],
    displayName: "Sam",
    reason: "new storekeeper",
    expiresInHours: 72,
  });

  /* A 403 from the Worker surfaces as a typed error, not a throw. */
  const deniedFetch = (async () =>
    jsonResponse(403, { ok: false, error: { code: "forbidden_action", message: "Only an owner can invite people." } })) as typeof fetch;
  const pm: CloudSession = { ...SESSION, user: { ...SESSION.user, role: "pm" } };
  const denied = await cloudAdminMembers(pm, deniedFetch);
  assert.equal(denied.ok, false);
  assert.equal((denied as { ok: false; code: string }).code, "forbidden_action");
});

test("G28 merge — applyPull adds server ledger rows, keeps pending local rows and rebuilds balances", async () => {
  await resetDb();

  // Local catalogue: a real item (will be renamed by the server) and a sample row.
  await db.stockItems.add({ ...item, name: "Old cement" });
  await db.stockItems.add({ ...item, id: "sample-item", name: "Sample cement", isSample: true });
  await db.stockLocations.add(site);
  // Local pending receipt and a local pending count — the outbox owns these.
  await db.stockMovements.add({ ...movement, id: "mv-local", clientId: "cl-local", qty: 10, syncState: "pending" });
  await db.stockCounts.add({ ...count, id: "ct-local", clientId: "cl-count-local", syncState: "pending" });
  await db.stockBalances.put({ itemId: "cement", locationId: "site-x", onHand: 10, movementSeq: 1, lastMovementAt: 10 });

  const pullData = {
    serverTime: 12000,
    since: 0,
    items: [
      { id: "cement", name: "Cement", unit: "bags", category: "Masonry", active: true, createdAt: 1 },
      { id: "sample-item", name: "Server name", unit: "bags", category: "x", active: true, createdAt: 1 },
      { id: "broken" },
    ],
    locations: [
      { id: "site-x", name: "Site X", kind: "site", active: true, createdAt: 1 },
      { id: "yard", name: "Yard", kind: "yard", active: true, createdAt: 2 },
    ],
    levels: [
      { id: "lvl-2", itemId: "cement", locationId: "yard", reorderLevel: 5, targetQty: 20, supplier: "Co", active: true, updatedAt: 3 },
    ],
    balances: [{ itemId: "cement", locationId: "site-x", onHand: 10, movementSeq: 1 }],
    movements: [
      // Same id as the local pending row: must NOT overwrite it.
      { ...movement, id: "mv-local", clientId: "cl-local", qty: 999, syncState: undefined, receivedAt: 11 },
      // New row from another phone: added as uploaded.
      { id: "mv-remote", clientId: "cl-remote", itemId: "cement", locationId: "site-x", date: "2026-12-23", type: "receipt", qty: 40, unit: "bags", reference: "", party: "", note: "", createdAt: 30, receivedAt: 31, recordedBy: "Pat" },
      // References an unknown item: skipped, not added.
      { id: "mv-orphan", clientId: "cl-orphan", itemId: "ghost", locationId: "site-x", date: "2026-12-23", type: "receipt", qty: 1, unit: "bags", createdAt: 32 },
      { id: "not-a-movement" },
    ],
    counts: [
      // Same id as the local pending count: untouched.
      { ...count, id: "ct-local", clientId: "cl-count-local", countedBy: "Server", syncState: undefined },
      // Posted count from another phone.
      { id: "ct-remote", clientId: "cl-count-remote", locationId: "site-x", date: "2026-12-23", countedBy: "Pat", baseMovementSeq: 2, status: "posted", postedAt: 50, createdAt: 49, lines: [{ itemId: "cement", expected: 40, counted: 38, variance: -2, reason: "wastage" }] },
    ],
  };
  const sum = await applyPull(pullData as never);
  assert.deepEqual(sum, {
    balances: 1,
    movements: 4,
    counts: 2,
    items: 3,
    locations: 2,
    levels: 1,
    added: 2,
    updated: 0,
    reports: 0,
  });

  // Catalogue merged; the sample flag is preserved and never invented.
  assert.equal((await db.stockItems.get("cement"))!.name, "Cement");
  assert.equal((await db.stockItems.get("sample-item"))!.name, "Server name");
  assert.equal((await db.stockItems.get("sample-item"))!.isSample, true);
  assert.equal((await db.stockLocations.get("yard"))!.kind, "yard");
  assert.equal((await db.stockLevels.get("lvl-2"))!.reorderLevel, 5);

  // Pending local rows were not overwritten.
  const localMv = (await db.stockMovements.get("mv-local"))!;
  assert.equal(localMv.qty, 10);
  assert.equal(localMv.syncState, "pending");
  const localCt = (await db.stockCounts.get("ct-local"))!;
  assert.equal(localCt.countedBy, "Sam");
  assert.equal(localCt.syncState, "pending");

  // Remote rows were added as uploaded; the orphan was skipped.
  const remoteMv = (await db.stockMovements.get("mv-remote"))!;
  assert.equal(remoteMv.syncState, "uploaded");
  assert.equal(remoteMv.qty, 40);
  assert.equal(await db.stockMovements.get("mv-orphan"), undefined);
  const remoteCt = (await db.stockCounts.get("ct-remote"))!;
  assert.equal(remoteCt.syncState, "uploaded");
  assert.equal(remoteCt.lines[0]!.variance, -2);
  assert.equal(remoteCt.lines[0]!.reason, "wastage");

  // Balances were rebuilt from the local ledger: 10 pending + 40 remote = 50.
  const bal = (await db.stockBalances.get(["cement", "site-x"]))!;
  assert.equal(bal.onHand, 50);
  assert.equal(bal.movementSeq, 2);

  // Re-applying the same pull adds nothing; uploaded rows refresh in place.
  const again = await applyPull(pullData as never);
  assert.equal(again.added, 0);
  assert.equal(again.updated, 2);
  assert.equal((await db.stockBalances.get(["cement", "site-x"]))!.onHand, 50);
  assert.equal((await db.stockMovements.get("mv-local"))!.syncState, "pending");
});

test("G29 merge — applyPull merges team diaries, keeps local drafts, and submitLocation matches sites", async () => {
  await resetDb();
  const localDraft = { ...blankReport({ project: "Riverside", site: "Site X", date: "2026-12-23" }), wip: "local draft", syncState: "saved" as const };
  await db.reports.put(localDraft);

  const teamPayload = {
    project: "Riverside",
    site: "Site X",
    shift: "night",
    wip: "Team wip",
    equipment: [{ id: "e1", name: "Excavator", hours: 4 }, { bad: 1 }],
    materials: [{ id: "m1", name: "Cement", qty: 3, unit: "bags" }],
    workforce: { groups: ["Own", "Sub"], a: [{ id: "p1", name: "Jo", role: "Carpenter" }], b: [] },
    weather: { am: "clear", pm: null },
    timeLost: { reason: null, hours: 0 },
    visitors: "",
    instructions: "",
    toolbox: null,
    recordedBy: "Pat",
    recordedAt: 100,
  };
  const pulled = (id: string, updatedAt: number, payload: Record<string, unknown>) => ({
    id,
    siteId: "site-x",
    date: "2026-12-22",
    shift: "night",
    project: "Riverside",
    site: "Site X",
    status: "submitted" as const,
    revision: 1,
    recordedBy: "Pat",
    recordedAt: 100,
    updatedAt,
    submittedBy: "u2",
    receivedAt: 600,
    payload,
    payloadHash: "h",
    photoCount: 2,
  });
  const pullData = {
    serverTime: 12000,
    since: 0,
    items: [],
    locations: [],
    levels: [],
    balances: [],
    movements: [],
    counts: [],
    reports: [
      pulled("rep-team", 500, teamPayload),
      // Same id as the local draft: the server copy must never overwrite it.
      pulled(localDraft.id, 999, { ...teamPayload, wip: "server overwrite" }),
      { id: "rep-broken", payload: "not an object" },
    ],
  };
  const sum = await applyPull(pullData as never);
  assert.deepEqual(sum, {
    balances: 0,
    movements: 0,
    counts: 0,
    items: 0,
    locations: 0,
    levels: 0,
    added: 0,
    updated: 0,
    reports: 1,
  });

  const team = (await db.reports.get("rep-team"))!;
  assert.equal(team.syncState, "uploaded");
  assert.equal(team.isSample, false);
  assert.equal(team.siteKey, normalizeSiteKey("Riverside", "Site X"));
  assert.equal(team.wip, "Team wip");
  assert.equal(team.shift, "night");
  assert.equal(team.equipment.length, 1);
  assert.equal(team.equipment[0]!.name, "Excavator");
  assert.equal(team.materials.length, 1);
  assert.equal(team.materials[0]!.unit, "bags");
  assert.equal(team.workforce.a.length, 1);
  assert.equal(team.workforce.groups[1], "Sub");
  assert.equal(team.weather.am, "clear");
  assert.equal(team.updatedAt, 500);
  assert.equal(await db.reports.get("rep-broken"), undefined);

  // The local saved draft is untouched.
  const draft = (await db.reports.get(localDraft.id))!;
  assert.equal(draft.wip, "local draft");
  assert.equal(draft.syncState, "saved");

  // Re-applying the same pull changes nothing; a newer uploaded revision refreshes in place.
  assert.equal((await applyPull(pullData as never)).reports, 0);
  const newer = await applyPull({
    ...pullData,
    reports: [pulled("rep-team", 900, { ...teamPayload, wip: "Team wip v2" })],
  } as never);
  assert.equal(newer.reports, 1);
  assert.equal((await db.reports.get("rep-team"))!.wip, "Team wip v2");

  // submitLocation: real site with the diary's siteKey first, then a name match; never guesses.
  const locs = [
    { id: "s1", name: "Site X", active: true, isSample: true, siteKey: "k1" },
    { id: "s2", name: "Site X", active: true, isSample: false, siteKey: "k1" },
    { id: "s3", name: "Site Y", active: true, isSample: false, siteKey: "k2" },
    { id: "s4", name: "Site Z", active: true, isSample: false },
    { id: "s5", name: "Old Site", active: false, isSample: false, siteKey: "k3" },
  ];
  assert.equal(submitLocation(locs, "k1", "Whatever")!.id, "s2");
  assert.equal(submitLocation(locs, "missing", "  site x ")!.id, "s2");
  assert.equal(submitLocation(locs, "missing", "Site Y")!.id, "s3");
  assert.equal(submitLocation(locs, "k3", "Old Site"), undefined);
  assert.equal(submitLocation(locs, "missing", "Nowhere"), undefined);
  assert.equal(submitLocation(locs, undefined, ""), undefined);
});

test("G29 submit — submitReportToCloud sends payload + photos, signs a receipt and marks the report uploaded", async () => {
  await resetDb();
  const report = {
    ...blankReport({ project: "Riverside", site: "Site X", date: "2026-12-23" }),
    wip: "Slab poured",
    recordedBy: "Sam",
    recordedAt: 500,
    materials: [{ id: "m1", name: "Cement", qty: 4, unit: "bags" as const }],
    syncState: "saved" as const,
    updatedAt: 777,
  };
  await db.reports.put(report);
  const photoBytes = new Uint8Array([1, 2, 3, 4]);
  await db.photos.put({
    id: "ph-1",
    reportId: report.id,
    groupId: null,
    blob: new Blob([photoBytes], { type: "image/jpeg" }),
    w: 100,
    h: 80,
    description: "Slab",
    takenAt: 123,
  });

  let reportStatus = 201;
  const { fetchImpl, calls } = fakeFetch((url, init) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    if (url === "/api/reports") {
      if (reportStatus !== 201) {
        return jsonResponse(reportStatus, { ok: false, error: { code: "forbidden_site", message: "nope" } });
      }
      return jsonResponse(201, {
        ok: true,
        report: { id: body.id, siteId: body.siteId, revision: 2, status: body.status, payload: body.payload },
      });
    }
    if (url === "/api/receipts") {
      return jsonResponse(201, { ok: true, receipt: { id: "rc-1", kind: body.kind, sourceId: body.sourceId, revision: body.revision } });
    }
    return jsonResponse(404, { ok: false, error: { code: "not_found", message: "no" } });
  });

  const out = await submitReportToCloud(SESSION, report, "site-x", { fetchImpl });
  assert.deepEqual(out, {
    ok: true,
    reportId: report.id,
    revision: 2,
    duplicate: false,
    photos: 1,
    receiptId: "rc-1",
  });
  assert.deepEqual(calls.map((c) => c.url), ["/api/reports", "/api/receipts"]);
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer dev-cred-1");
  const sent = JSON.parse(String(calls[0]!.init.body));
  assert.equal(sent.id, report.id);
  assert.equal(sent.siteId, "site-x");
  assert.equal(sent.status, "submitted");
  assert.equal(sent.recordedBy, "Sam");
  assert.equal(sent.updatedAt, 777);
  assert.equal(sent.payload.wip, "Slab poured");
  assert.equal("syncState" in sent.payload, false);
  assert.equal("isSample" in sent.payload, false);
  assert.deepEqual(sent.photos, [
    { id: "ph-1", mime: "image/jpeg", dataBase64: "AQIDBA==", description: "Slab", takenAt: 123, width: 100, height: 80 },
  ]);
  const receipt = JSON.parse(String(calls[1]!.init.body));
  assert.equal(receipt.kind, "report");
  assert.equal(receipt.sourceId, report.id);
  assert.equal(receipt.revision, 2);
  assert.equal(receipt.siteId, "site-x");
  assert.equal(receipt.payload.photos.length, 1);
  assert.equal(receipt.payload.photos[0].id, "ph-1");
  assert.deepEqual(receipt.attachmentHashes, [
    "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a",
  ]);
  assert.equal((await db.reports.get(report.id))!.syncState, "uploaded");

  // Sample reports never leave the device.
  const sampleOut = await submitReportToCloud(SESSION, { ...report, isSample: true }, "site-x", { fetchImpl });
  assert.equal(sampleOut.ok, false);
  assert.match(sampleOut.error!, /Sample reports stay on this device/);
  assert.equal(calls.length, 2);

  // Paused sync sends nothing; a refused submit leaves the report as saved.
  setPaused(true);
  const pausedOut = await submitReportToCloud(SESSION, report, "site-x", { fetchImpl });
  assert.equal(pausedOut.paused, true);
  assert.equal(calls.length, 2);
  setPaused(false);
  await db.reports.update(report.id, { syncState: "saved" });
  reportStatus = 403;
  const refused = await submitReportToCloud(SESSION, report, "site-x", { fetchImpl });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "forbidden_site: nope");
  assert.equal((await db.reports.get(report.id))!.syncState, "saved");
});
