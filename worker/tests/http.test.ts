import test from "node:test";
import assert from "node:assert/strict";
import {
  bearerToken,
  clearSessionCookie,
  fail,
  inviteCode,
  json,
  normaliseCode,
  ok,
  originAllowed,
  parseCookies,
  randomToken,
  readJson,
  sessionCookie,
} from "../src/http.ts";

test("http — JSON envelope helpers", async () => {
  const a = json(201, { hello: "world" });
  assert.equal(a.status, 201);
  assert.equal(a.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(a.headers.get("cache-control"), "no-store");
  assert.deepEqual(await a.json(), { hello: "world" });

  const b = ok({ id: "x" }, { "set-cookie": "a=b" });
  assert.equal(b.status, 200);
  assert.equal(b.headers.get("set-cookie"), "a=b");
  assert.deepEqual(await b.json(), { ok: true, id: "x" });

  const c = fail(409, "count_stale", "Recount", { conflicts: [{ clientId: "c1" }] });
  assert.equal(c.status, 409);
  assert.deepEqual(await c.json(), {
    ok: false,
    error: { code: "count_stale", message: "Recount", conflicts: [{ clientId: "c1" }] },
  });

  const d = fail(403, "forbidden_site", "No");
  assert.deepEqual(await d.json(), { ok: false, error: { code: "forbidden_site", message: "No" } });
});

test("http — readJson tolerates empty, invalid and non-object bodies", async () => {
  const req = (body: string) => new Request("https://x.test/api", { method: "POST", body });
  assert.deepEqual(await readJson(req('{"a":1}')), { a: 1 });
  assert.equal(await readJson(req("")), null);
  assert.equal(await readJson(req("not json")), null);
  assert.equal(await readJson(req("[1,2]")), null);
  assert.equal(await readJson(req("42")), null);
  assert.equal(await readJson(req("null")), null);
  assert.equal(await readJson(new Request("https://x.test/api", { method: "POST" })), null);
});

test("http — cookies parse, set and clear", () => {
  assert.deepEqual(parseCookies("a=1; sd_session=abc%20def; c="), { a: "1", sd_session: "abc def", c: "" });
  assert.deepEqual(parseCookies("novalue; =x; k=v"), { k: "v" });
  assert.deepEqual(parseCookies(null), {});
  assert.deepEqual(parseCookies(""), {});

  const c1 = sessionCookie("tok en", 3600, true);
  assert.equal(c1, "sd_session=tok%20en; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600; Secure");
  const c2 = sessionCookie("t", 60, false);
  assert.equal(c2, "sd_session=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60");
  assert.equal(clearSessionCookie(true), "sd_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
  assert.equal(clearSessionCookie(false), "sd_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
});

test("http — origin check: bearer bypasses, cookies need same origin", () => {
  const mk = (headers: Record<string, string>) =>
    new Request("https://diary.example/api/sync/push", { method: "POST", headers });
  // A device bearer token is not ambient, so it never needs an Origin header.
  assert.equal(originAllowed(mk({ origin: "https://evil.example", authorization: "Bearer x" }), true), true);
  assert.equal(originAllowed(mk({}), true), true);
  // Same origin.
  assert.equal(originAllowed(mk({ origin: "https://diary.example" }), false), true);
  // Cross origin (even same host, different scheme/port).
  assert.equal(originAllowed(mk({ origin: "https://evil.example" }), false), false);
  assert.equal(originAllowed(mk({ origin: "http://diary.example" }), false), false);
  assert.equal(originAllowed(mk({ origin: "not a url" }), false), false);
  // No Origin: rely on Fetch Metadata; absent means a non-browser client.
  assert.equal(originAllowed(mk({ "sec-fetch-site": "same-origin" }), false), true);
  assert.equal(originAllowed(mk({ "sec-fetch-site": "cross-site" }), false), false);
  assert.equal(originAllowed(mk({ "sec-fetch-site": "same-site" }), false), false);
  assert.equal(originAllowed(mk({}), false), true);
});

test("http — bearer parsing", () => {
  const mk = (authorization?: string) =>
    new Request("https://diary.example/api/me", authorization ? { headers: { authorization } } : {});
  assert.equal(bearerToken(mk("Bearer abc123")), "abc123");
  assert.equal(bearerToken(mk("bearer   spaced  ")), "spaced");
  assert.equal(bearerToken(mk("Basic abc")), null);
  assert.equal(bearerToken(mk("Bearer ")), null);
  assert.equal(bearerToken(mk("Bearer")), null);
  assert.equal(bearerToken(mk()), null);
});

test("http — random tokens and invite codes", () => {
  const t = randomToken(32);
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.notEqual(randomToken(32), t);
  assert.equal(randomToken(1).length, 2);

  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const code = inviteCode();
    assert.match(code, /^SD-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    seen.add(code);
  }
  assert.equal(seen.size, 200);
  assert.equal(normaliseCode("  sd-abcd-efgh-2345 "), "SD-ABCD-EFGH-2345");
});
