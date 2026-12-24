/* Signed Field Receipts (C2, gates GR4–GR5).
   A receipt is a reproducible snapshot of a posted count or a submitted
   report payload: canonical payload hash, revision, actor, server-recomputed
   totals and attachment hashes, signed with AUDIT_KEY. Verification fails on
   any change to the stored payload or the signature. No blockchain. */

export type ReceiptKind = "count" | "report";

export interface ReceiptInput {
  kind: ReceiptKind;
  sourceId: string;
  revision: number;
  siteId: string | null;
  actorUserId: string;
  payload: unknown;
  attachmentHashes?: string[];
}

export interface ReceiptTotals {
  [key: string]: number;
}

export interface StoredReceipt {
  id: string;
  kind: ReceiptKind;
  sourceId: string;
  revision: number;
  siteId: string | null;
  actorUserId: string;
  payload: unknown;
  payloadHash: string;
  totals: ReceiptTotals;
  attachmentHashes: string[];
  signature: string;
  createdAt: number;
}

/** Deterministic JSON: object keys sorted, arrays in order, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const out = JSON.stringify(value);
    return out === undefined ? "null" : out;
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return toHex(digest);
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const data = new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return toHex(digest);
}

export async function hmacHex(key: string, text: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(text));
  return toHex(sig);
}

/** Constant-time string compare for equal-length hex strings. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Server-recomputed totals for the snapshot (never taken from the client). */
export function computeTotals(kind: ReceiptKind, payload: unknown): ReceiptTotals {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, any>;
  if (kind === "count") {
    const lines = Array.isArray(p.lines) ? p.lines : [];
    let expected = 0;
    let counted = 0;
    let absVariance = 0;
    let varianceLines = 0;
    for (const line of lines) {
      const e = num(line?.expected);
      const c = num(line?.counted);
      const v = Math.round((c - e + Number.EPSILON) * 1000) / 1000;
      expected += e;
      counted += c;
      absVariance += Math.abs(v);
      if (v !== 0) varianceLines += 1;
    }
    const r = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
    return {
      lines: lines.length,
      varianceLines,
      expected: r(expected),
      counted: r(counted),
      variance: r(counted - expected),
      absVariance: r(absVariance),
    };
  }
  // Report snapshot: count people / hours / materials / photos present.
  const workforce = Array.isArray(p.workforce?.a) || Array.isArray(p.workforce?.b)
    ? [...(p.workforce?.a ?? []), ...(p.workforce?.b ?? [])]
    : [];
  const hours = workforce.reduce((sum: number, w: any) => sum + num(w?.hours), 0);
  const materials = Array.isArray(p.materials) ? p.materials : [];
  const photos = Array.isArray(p.photos) ? p.photos : [];
  return {
    workforce: workforce.length,
    hours: Math.round((hours + Number.EPSILON) * 1000) / 1000,
    materials: materials.length,
    photos: photos.length,
  };
}

function coreFor(input: {
  kind: ReceiptKind;
  sourceId: string;
  revision: number;
  siteId: string | null;
  actorUserId: string;
  payloadHash: string;
  totals: ReceiptTotals;
  attachmentHashes: string[];
}): string {
  return canonicalJson({
    kind: input.kind,
    sourceId: input.sourceId,
    revision: input.revision,
    siteId: input.siteId,
    actorUserId: input.actorUserId,
    payloadHash: input.payloadHash,
    totals: input.totals,
    attachmentHashes: input.attachmentHashes,
  });
}

export async function buildReceipt(
  input: ReceiptInput,
  key: string,
  now: number,
  id?: string
): Promise<StoredReceipt> {
  if (!key) throw new Error("AUDIT_KEY is not configured");
  const attachmentHashes = (input.attachmentHashes ?? []).slice().sort();
  const payload = input.payload === undefined ? null : input.payload;
  const payloadHash = await sha256Hex(canonicalJson(payload));
  const totals = computeTotals(input.kind, payload);
  const signature = await hmacHex(
    key,
    coreFor({
      kind: input.kind,
      sourceId: input.sourceId,
      revision: input.revision,
      siteId: input.siteId,
      actorUserId: input.actorUserId,
      payloadHash,
      totals,
      attachmentHashes,
    })
  );
  return {
    id: id ?? `rcpt-${crypto.randomUUID()}`,
    kind: input.kind,
    sourceId: input.sourceId,
    revision: input.revision,
    siteId: input.siteId,
    actorUserId: input.actorUserId,
    payload,
    payloadHash,
    totals,
    attachmentHashes,
    signature,
    createdAt: now,
  };
}

export type VerifyResult =
  | { ok: true; payloadHash: string }
  | { ok: false; reason: "payload_tampered" | "signature_invalid" | "missing_key" };

/** Recompute the hash and signature from the stored receipt. */
export async function verifyReceipt(
  stored: Pick<
    StoredReceipt,
    | "kind"
    | "sourceId"
    | "revision"
    | "siteId"
    | "actorUserId"
    | "payload"
    | "payloadHash"
    | "totals"
    | "attachmentHashes"
    | "signature"
  >,
  key: string
): Promise<VerifyResult> {
  if (!key) return { ok: false, reason: "missing_key" };
  const payloadHash = await sha256Hex(canonicalJson(stored.payload));
  if (!timingSafeEqual(payloadHash, String(stored.payloadHash ?? ""))) {
    return { ok: false, reason: "payload_tampered" };
  }
  const expected = await hmacHex(
    key,
    coreFor({
      kind: stored.kind,
      sourceId: stored.sourceId,
      revision: stored.revision,
      siteId: stored.siteId,
      actorUserId: stored.actorUserId,
      payloadHash,
      totals: stored.totals,
      attachmentHashes: stored.attachmentHashes,
    })
  );
  if (!timingSafeEqual(expected, String(stored.signature ?? ""))) {
    return { ok: false, reason: "signature_invalid" };
  }
  return { ok: true, payloadHash };
}
