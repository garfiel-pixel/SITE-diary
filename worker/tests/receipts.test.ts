import test from "node:test";
import assert from "node:assert/strict";
import {
  buildReceipt,
  canonicalJson,
  computeTotals,
  hmacHex,
  sha256Hex,
  timingSafeEqual,
  verifyReceipt,
  type StoredReceipt,
} from "../src/receipts.ts";

const KEY = "test-audit-key-0123456789";
const NOW = 1_795_000_000_000;

const COUNT_PAYLOAD = {
  id: "count-1",
  locationId: "sitex",
  date: "2026-12-23",
  lines: [
    { itemId: "cement", expected: 20, counted: 18, variance: -2, reason: "wastage" },
    { itemId: "blocks", expected: 50, counted: 50, variance: 0, reason: null },
    { itemId: "sand", expected: 10, counted: 12.5, variance: 2.5, reason: "counting_error" },
  ],
};

test("GR5 receipts — canonical JSON is deterministic and order-independent", async () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.equal(canonicalJson({ z: { y: [3, { c: 1, a: 2 }], x: null }, a: "s" }), '{"a":"s","z":{"x":null,"y":[3,{"a":2,"c":1}]}}');
  // undefined object members are dropped, undefined array slots become null.
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(canonicalJson([1, undefined, 2]), "[1,null,2]");
  // number / string normalisation goes through JSON.stringify.
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson("a\"b"), '"a\\"b"');
  // key insertion order does not change the hash.
  assert.equal(
    await sha256Hex(canonicalJson({ a: 1, b: { c: 2, d: 3 } })),
    await sha256Hex(canonicalJson({ b: { d: 3, c: 2 }, a: 1 }))
  );
});

test("GR5 receipts — sha256/HMAC helpers and constant-time compare", async () => {
  // Known SHA-256 of "abc".
  assert.equal(
    await sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );
  const mac = await hmacHex(KEY, "hello");
  assert.match(mac, /^[0-9a-f]{64}$/);
  assert.notEqual(mac, await hmacHex(KEY, "hello!"));
  assert.notEqual(mac, await hmacHex(KEY + "x", "hello"));
  assert.equal(await hmacHex(KEY, "hello"), mac);
  assert.equal(timingSafeEqual(mac, mac), true);
  assert.equal(timingSafeEqual(mac, "0".repeat(64)), false);
  assert.equal(timingSafeEqual(mac, mac.slice(0, 63)), false);
  assert.equal(timingSafeEqual("", ""), true);
});

test("GR5 receipts — count totals are recomputed from the payload", () => {
  const totals = computeTotals("count", COUNT_PAYLOAD);
  assert.deepEqual(totals, {
    lines: 3,
    varianceLines: 2,
    expected: 80,
    counted: 80.5,
    variance: 0.5,
    absVariance: 4.5,
  });
  // Bad shapes never throw; missing lines count as zero.
  assert.deepEqual(computeTotals("count", null), {
    lines: 0,
    varianceLines: 0,
    expected: 0,
    counted: 0,
    variance: 0,
    absVariance: 0,
  });
  assert.deepEqual(computeTotals("count", { lines: [{ expected: "x", counted: 3 }, null] }), {
    lines: 2,
    varianceLines: 1,
    expected: 0,
    counted: 3,
    variance: 3,
    absVariance: 3,
  });
});

test("GR5 receipts — report totals count people, hours, materials and photos", () => {
  const totals = computeTotals("report", {
    siteId: "sitex",
    workforce: {
      a: [{ name: "A", hours: 8 }, { name: "B", hours: 7.5 }],
      b: [{ name: "C", hours: 4 }],
    },
    materials: [{ item: "cement", qty: 5 }, { item: "sand", qty: 2 }],
    photos: [{ id: "p1" }, { id: "p2" }, { id: "p3" }],
  });
  assert.deepEqual(totals, { workforce: 3, hours: 19.5, materials: 2, photos: 3 });
  // A flat workforce array (not split into a/b) is not the report shape; totals stay zero.
  assert.deepEqual(computeTotals("report", { workforce: [{ hours: 8 }] }), {
    workforce: 0,
    hours: 0,
    materials: 0,
    photos: 0,
  });
  assert.deepEqual(computeTotals("report", undefined), {
    workforce: 0,
    hours: 0,
    materials: 0,
    photos: 0,
  });
});

test("GR5 receipts — build produces a reproducible signed snapshot", async () => {
  const input = {
    kind: "count" as const,
    sourceId: "count-1",
    revision: 1,
    siteId: "sitex",
    actorUserId: "usr-1",
    payload: COUNT_PAYLOAD,
    attachmentHashes: ["b".repeat(64), "a".repeat(64)],
  };
  const a = await buildReceipt(input, KEY, NOW, "rcpt-fixed");
  const b = await buildReceipt(
    { ...input, attachmentHashes: ["a".repeat(64), "b".repeat(64)] },
    KEY,
    NOW + 999,
    "rcpt-fixed"
  );
  assert.equal(a.id, "rcpt-fixed");
  assert.equal(a.createdAt, NOW);
  assert.equal(a.payloadHash, await sha256Hex(canonicalJson(COUNT_PAYLOAD)));
  assert.equal(a.payloadHash.length, 64);
  assert.match(a.signature, /^[0-9a-f]{64}$/);
  // Attachment hashes are stored sorted, so input order does not change the signature.
  assert.deepEqual(a.attachmentHashes, ["a".repeat(64), "b".repeat(64)]);
  assert.equal(a.signature, b.signature);
  assert.equal(a.payloadHash, b.payloadHash);
  assert.equal(a.revision, 1);
  assert.equal(a.actorUserId, "usr-1");
  assert.equal(a.siteId, "sitex");
  assert.deepEqual(a.totals, computeTotals("count", COUNT_PAYLOAD));

  const verified = await verifyReceipt(a, KEY);
  assert.deepEqual(verified, { ok: true, payloadHash: a.payloadHash });

  // Generated ids are unique per build.
  const c = await buildReceipt(input, KEY, NOW);
  const d = await buildReceipt(input, KEY, NOW);
  assert.match(c.id, /^rcpt-/);
  assert.notEqual(c.id, d.id);
  assert.equal(c.signature, d.signature);
});

test("GR5 receipts — build refuses to sign without a key and strips undefined payloads", async () => {
  await assert.rejects(
    () =>
      buildReceipt(
        { kind: "report", sourceId: "r1", revision: 1, siteId: "sitex", actorUserId: "u", payload: {} },
        "",
        NOW
      ),
    /AUDIT_KEY/
  );
  const empty = await buildReceipt(
    { kind: "report", sourceId: "r1", revision: 1, siteId: "sitex", actorUserId: "u", payload: undefined },
    KEY,
    NOW
  );
  assert.equal(empty.payload, null);
  assert.equal(empty.payloadHash, await sha256Hex("null"));
  assert.deepEqual(empty.totals, { workforce: 0, hours: 0, materials: 0, photos: 0 });
});

test("GR5 receipts — verification fails on any tampering", async () => {
  const receipt = await buildReceipt(
    {
      kind: "count",
      sourceId: "count-1",
      revision: 2,
      siteId: "sitex",
      actorUserId: "usr-1",
      payload: COUNT_PAYLOAD,
      attachmentHashes: ["a".repeat(64)],
    },
    KEY,
    NOW,
    "rcpt-1"
  );
  const clone = (): StoredReceipt => JSON.parse(JSON.stringify(receipt));

  // 1. Stored payload edited (e.g. someone changes a counted value in D1).
  const edited = clone();
  (edited.payload as typeof COUNT_PAYLOAD).lines[0]!.counted = 20;
  assert.deepEqual(await verifyReceipt(edited, KEY), { ok: false, reason: "payload_tampered" });

  // 2. Payload edited AND payload_hash recomputed, but the signature was not re-signed.
  const rehashed = clone();
  (rehashed.payload as typeof COUNT_PAYLOAD).lines[0]!.counted = 20;
  rehashed.payloadHash = await sha256Hex(canonicalJson(rehashed.payload));
  assert.deepEqual(await verifyReceipt(rehashed, KEY), { ok: false, reason: "signature_invalid" });

  // 3. Totals edited.
  const totals = clone();
  totals.totals.expected = 1;
  assert.deepEqual(await verifyReceipt(totals, KEY), { ok: false, reason: "signature_invalid" });

  // 4. Metadata edited (revision, actor, site, source, attachment list, kind).
  for (const patch of [
    { revision: 3 },
    { actorUserId: "usr-2" },
    { siteId: "sitey" },
    { sourceId: "count-2" },
    { attachmentHashes: [] },
    { kind: "report" as const },
  ]) {
    const meta = { ...clone(), ...patch };
    assert.deepEqual(await verifyReceipt(meta, KEY), { ok: false, reason: "signature_invalid" }, JSON.stringify(patch));
  }

  // 5. Signature itself edited or truncated.
  const sig = clone();
  sig.signature = (sig.signature[0] === "a" ? "b" : "a") + sig.signature.slice(1);
  assert.deepEqual(await verifyReceipt(sig, KEY), { ok: false, reason: "signature_invalid" });
  const short = clone();
  short.signature = short.signature.slice(0, 32);
  assert.deepEqual(await verifyReceipt(short, KEY), { ok: false, reason: "signature_invalid" });

  // 6. Wrong key or missing key.
  assert.deepEqual(await verifyReceipt(clone(), KEY + "-other"), { ok: false, reason: "signature_invalid" });
  assert.deepEqual(await verifyReceipt(clone(), ""), { ok: false, reason: "missing_key" });

  // 7. Re-serialising the same payload with different key order still verifies.
  const reordered = clone();
  reordered.payload = { lines: (reordered.payload as typeof COUNT_PAYLOAD).lines, date: "2026-12-23", locationId: "sitex", id: "count-1" };
  assert.equal((await verifyReceipt(reordered, KEY)).ok, true);
});

test("GR5 receipts — report receipt round trip", async () => {
  const payload = {
    siteId: "sitex",
    date: "2026-12-23",
    workforce: { a: [{ hours: 8 }], b: [] },
    materials: [],
    photos: [],
  };
  const receipt = await buildReceipt(
    { kind: "report", sourceId: "rep-1", revision: 3, siteId: "sitex", actorUserId: "usr-1", payload },
    KEY,
    NOW
  );
  assert.deepEqual(receipt.totals, { workforce: 1, hours: 8, materials: 0, photos: 0 });
  assert.equal((await verifyReceipt(receipt, KEY)).ok, true);
});
