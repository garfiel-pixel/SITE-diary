/* Cloud client tests (gate G26): api.ts fetch/session/role helpers and the
   outbox → push/pull mapping in outbox.ts. Runs in Node against
   fake-indexeddb with a stub fetch; no network, no browser. */
import "fake-indexeddb/auto";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.ts";
import {
  CLOUD_PAUSED_KEY,
  CLOUD_STORE_KEY,
  cloudExceptions,
  cloudFetch,
  isPaused,
  loadSession,
  redeemInvite,
  roleCan,
  saveSession,
  setPaused,
  type CloudSession,
} from "../src/cloud/api.ts";
import { pushOutbox, summariseResults, syncNow, toPushBody } from "../src/cloud/outbox.ts";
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
    [db.stockItems, db.stockLocations, db.stockLevels, db.stockMovements, db.stockCounts, db.stockBalances],
    async () => {
      await db.stockItems.clear();
      await db.stockLocations.clear();
      await db.stockLevels.clear();
      await db.stockMovements.clear();
      await db.stockCounts.clear();
      await db.stockBalances.clear();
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
  assert.deepEqual(out.pulled, { balances: 1, movements: 1, counts: 0 });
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
