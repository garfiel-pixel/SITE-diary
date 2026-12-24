/* Site Diary cloud API — one Worker (C1 + C2, gates GR1–GR5).
   /api/* is handled here; everything else is served by the static assets
   binding (the existing PWA). D1 is authoritative for synced org data; the
   server recomputes every balance from the append-only ledger. */

import {
  buildExceptions,
  type ExceptionRow,
} from "./exceptions.ts";
import {
  applyCount,
  applyMovement,
  applyTransferPair,
  cloneLedger,
  emptyLedger,
  pairKey,
  projectBalances,
  roundQty,
  type Balance,
  type CountRow,
  type LedgerState,
  type MovementInput,
  type MovementRow,
} from "./ledger.ts";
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
} from "./http.ts";
import {
  can,
  canSeeSite,
  checkAction,
  checkSite,
  isRole,
  scopeFor,
  type Action,
  type Role,
  type Scope,
} from "./policy.ts";
import {
  buildReceipt,
  sha256BytesHex,
  sha256Hex,
  timingSafeEqual,
  verifyReceipt,
  type ReceiptKind,
  type StoredReceipt,
} from "./receipts.ts";

/* ---- minimal D1 / DO types (no @cloudflare/workers-types dependency) ---- */

export interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  meta?: { changes?: number };
}
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = unknown>(col?: string): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(query: string): D1Statement;
  batch(statements: D1Statement[]): Promise<D1Result[]>;
}
export interface DurableObjectId {
  toString(): string;
}
export interface DurableObjectStub {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}
export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}
export interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}
export interface DurableObjectState {
  storage: DurableObjectStorage;
}

export interface Env {
  DB: D1Database;
  AUTH_GATE: DurableObjectNamespace;
  CODE_PEPPER?: string;
  AUDIT_KEY?: string;
  BOOTSTRAP_SECRET?: string;
}

const SESSION_IDLE_MS = 14 * 24 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = "sd_session";

/* ---- Durable Object: one-time invite redemption + rate limit ------------ */

export class RedemptionGate {
  state: DurableObjectState;
  env: Env;
  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/claim") {
      return json(404, { ok: false, error: { code: "not_found", message: "Not found" } });
    }
    const body = (await req.json().catch(() => null)) as
      | { inviteId?: string; ip?: string }
      | null;
    const inviteId = body?.inviteId;
    const ip = body?.ip || "unknown";
    if (!inviteId) {
      return json(400, { ok: false, error: { code: "bad_request", message: "inviteId required" } });
    }
    const now = Date.now();
    const storage = this.state.storage;
    // Rate limit: 30 redemption attempts per minute per IP.
    const rlKey = `rl:${ip}`;
    const stamps = ((await storage.get<number[]>(rlKey)) ?? []).filter((t) => now - t < 60_000);
    if (stamps.length >= 30) {
      return json(429, { ok: false, error: { code: "rate_limited", message: "Too many attempts" } });
    }
    stamps.push(now);
    await storage.put(rlKey, stamps);
    // One-time claim: the first caller wins, every later caller is refused.
    const key = `invite:${inviteId}`;
    const claimed = await storage.get<number>(key);
    if (claimed) {
      return json(409, {
        ok: false,
        error: { code: "invite_used", message: "This invite has already been used" },
      });
    }
    await storage.put(key, now);
    return json(200, { ok: true });
  }
}

/* ---- small helpers ------------------------------------------------------ */

function nowMs(): number {
  return Date.now();
}

function rid(req: Request): string {
  return req.headers.get("x-request-id") || randomToken(8);
}

function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "local";
}

function isHttps(req: Request): boolean {
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function config(env: Env, name: "CODE_PEPPER" | "AUDIT_KEY" | "BOOTSTRAP_SECRET"): string {
  const v = env[name];
  if (!v) throw new Error(`missing_config:${name}`);
  return v;
}

async function hashSecret(pepper: string, value: string): Promise<string> {
  return sha256Hex(`${pepper}:${value}`);
}

async function one<T>(env: Env, sql: string, ...args: unknown[]): Promise<T | null> {
  return env.DB.prepare(sql).bind(...args).first<T>();
}

async function all<T>(env: Env, sql: string, ...args: unknown[]): Promise<T[]> {
  const res = await env.DB.prepare(sql).bind(...args).all<T>();
  return res.results ?? [];
}

async function run(env: Env, sql: string, ...args: unknown[]): Promise<number> {
  const res = await env.DB.prepare(sql).bind(...args).run();
  return res.meta?.changes ?? 0;
}

function stmt(env: Env, sql: string, ...args: unknown[]): D1Statement {
  return env.DB.prepare(sql).bind(...args);
}

interface AuditInput {
  orgId: string;
  actorUserId: string | null;
  actorKind: "user" | "device" | "session" | "system" | "bootstrap";
  action: string;
  entityType: string;
  entityId: string;
  siteId?: string | null;
  requestId: string;
  detail?: Record<string, unknown>;
}

function auditStatement(env: Env, a: AuditInput, now: number): D1Statement {
  return stmt(
    env,
    `INSERT INTO audit_log (id, org_id, actor_user_id, actor_kind, action, entity_type, entity_id, site_id, request_id, created_at, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `aud-${crypto.randomUUID()}`,
    a.orgId,
    a.actorUserId,
    a.actorKind,
    a.action,
    a.entityType,
    a.entityId,
    a.siteId ?? null,
    a.requestId,
    now,
    JSON.stringify(a.detail ?? {})
  );
}

async function audit(env: Env, a: AuditInput, now: number): Promise<void> {
  await auditStatement(env, a, now).run();
}

/* ---- auth --------------------------------------------------------------- */

interface Auth {
  kind: "session" | "device";
  orgId: string;
  userId: string;
  displayName: string;
  sessionId: string | null;
  deviceId: string;
  scope: Scope;
}

interface MembershipRow {
  id: string;
  org_id: string;
  user_id: string;
  role: Role;
  all_sites: number;
  status: string;
}

interface UserRow {
  id: string;
  org_id: string;
  display_name: string;
  email_hint: string | null;
  status: string;
}

async function loadScope(
  env: Env,
  membership: MembershipRow
): Promise<Scope> {
  const sites = await all<{ site_id: string }>(
    env,
    `SELECT site_id FROM membership_sites WHERE membership_id = ?`,
    membership.id
  );
  return scopeFor({
    role: membership.role,
    orgId: membership.org_id,
    userId: membership.user_id,
    membershipId: membership.id,
    allSites: !!membership.all_sites,
    siteIds: sites.map((s) => s.site_id),
  });
}

async function authenticate(
  req: Request,
  env: Env,
  now: number
): Promise<{ auth: Auth } | { response: Response }> {
  let pepper: string;
  try {
    pepper = config(env, "CODE_PEPPER");
  } catch {
    return { response: fail(500, "not_configured", "Server secrets are not configured.") };
  }
  const bearer = bearerToken(req);
  if (bearer) {
    const hash = await hashSecret(pepper, bearer);
    const device = await one<{ id: string; org_id: string; user_id: string; revoked_at: number | null }>(
      env,
      `SELECT id, org_id, user_id, revoked_at FROM devices WHERE credential_hash = ?`,
      hash
    );
    if (!device || device.revoked_at) {
      return { response: fail(401, "invalid_credential", "Device credential is not valid.") };
    }
    const user = await one<UserRow>(
      env,
      `SELECT id, org_id, display_name, email_hint, status FROM users WHERE id = ? AND org_id = ?`,
      device.user_id,
      device.org_id
    );
    const membership = await one<MembershipRow>(
      env,
      `SELECT id, org_id, user_id, role, all_sites, status FROM memberships WHERE user_id = ? AND org_id = ?`,
      device.user_id,
      device.org_id
    );
    if (!user || user.status !== "active" || !membership || membership.status !== "active") {
      return { response: fail(401, "membership_revoked", "Access has been revoked.") };
    }
    const scope = await loadScope(env, membership);
    return {
      auth: {
        kind: "device",
        orgId: device.org_id,
        userId: user.id,
        displayName: user.display_name,
        sessionId: null,
        deviceId: device.id,
        scope,
      },
    };
  }

  const cookies = parseCookies(req.headers.get("cookie"));
  const token = cookies[SESSION_COOKIE];
  if (!token) {
    return { response: fail(401, "unauthenticated", "Sign in first.") };
  }
  const hash = await hashSecret(pepper, token);
  const session = await one<{
    id: string;
    org_id: string;
    user_id: string;
    device_id: string;
    idle_expires_at: number;
    absolute_expires_at: number;
    revoked_at: number | null;
  }>(
    env,
    `SELECT id, org_id, user_id, device_id, idle_expires_at, absolute_expires_at, revoked_at
     FROM sessions WHERE token_hash = ?`,
    hash
  );
  if (!session) {
    return { response: fail(401, "invalid_session", "Session is not valid.") };
  }
  if (session.revoked_at) {
    return { response: fail(401, "session_revoked", "Session was revoked.") };
  }
  if (now >= session.idle_expires_at || now >= session.absolute_expires_at) {
    return { response: fail(401, "session_expired", "Session expired. Sign in again.") };
  }
  const user = await one<UserRow>(
    env,
    `SELECT id, org_id, display_name, email_hint, status FROM users WHERE id = ? AND org_id = ?`,
    session.user_id,
    session.org_id
  );
  const membership = await one<MembershipRow>(
    env,
    `SELECT id, org_id, user_id, role, all_sites, status FROM memberships WHERE user_id = ? AND org_id = ?`,
    session.user_id,
    session.org_id
  );
  if (!user || user.status !== "active" || !membership || membership.status !== "active") {
    return { response: fail(401, "membership_revoked", "Access has been revoked.") };
  }
  // Sliding idle expiry, capped by the absolute session ceiling.
  const nextIdle = Math.min(now + SESSION_IDLE_MS, session.absolute_expires_at);
  await run(
    env,
    `UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ?`,
    now,
    nextIdle,
    session.id
  );
  const scope = await loadScope(env, membership);
  return {
    auth: {
      kind: "session",
      orgId: session.org_id,
      userId: user.id,
      displayName: user.display_name,
      sessionId: session.id,
      deviceId: session.device_id,
      scope,
    },
  };
}

/* ---- ledger state <-> D1 ------------------------------------------------- */

interface ItemRow {
  id: string;
  name: string;
  unit: string;
  category: string;
  active: number;
  created_at: number;
}
interface LocationRow {
  id: string;
  name: string;
  kind: string;
  active: number;
  created_at: number;
}
interface LevelRow {
  id: string;
  item_id: string;
  location_id: string;
  reorder_level: number;
  target_qty: number;
  supplier: string;
  active: number;
  updated_at: number;
}
interface MovementDbRow {
  id: string;
  client_id: string;
  item_id: string;
  location_id: string;
  date: string;
  type: MovementRow["type"];
  qty: number;
  unit: string;
  direction: string | null;
  reference: string;
  party: string;
  note: string;
  reason: string | null;
  report_id: string | null;
  transfer_id: string | null;
  count_id: string | null;
  created_at: number;
  received_at: number;
  recorded_by: string;
  reverses_id: string | null;
}
interface CountDbRow {
  id: string;
  client_id: string;
  location_id: string;
  date: string;
  counted_by: string;
  base_movement_seq: number;
  status: "draft" | "posted";
  posted_at: number | null;
  created_at: number;
}
interface CountLineDbRow {
  count_id: string;
  item_id: string;
  expected: number;
  counted: number;
  variance: number;
  reason: string;
}
interface BalanceDbRow {
  item_id: string;
  location_id: string;
  on_hand: number;
  movement_seq: number;
  last_movement_at: number;
}

function movementFromDb(r: MovementDbRow): MovementRow {
  return {
    id: r.id,
    clientId: r.client_id,
    itemId: r.item_id,
    locationId: r.location_id,
    date: r.date,
    type: r.type,
    qty: r.qty,
    unit: r.unit,
    ...(r.direction === "in" || r.direction === "out" ? { direction: r.direction } : {}),
    reference: r.reference,
    party: r.party,
    note: r.note,
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.report_id ? { reportId: r.report_id } : {}),
    ...(r.transfer_id ? { transferId: r.transfer_id } : {}),
    ...(r.count_id ? { countId: r.count_id } : {}),
    createdAt: r.created_at,
    receivedAt: r.received_at,
    recordedBy: r.recorded_by,
    ...(r.reverses_id ? { reversesId: r.reverses_id } : {}),
  };
}

async function loadLedger(env: Env, orgId: string): Promise<LedgerState> {
  const state = emptyLedger();
  const movements = await all<MovementDbRow>(
    env,
    `SELECT * FROM stock_movements WHERE org_id = ? ORDER BY created_at, id`,
    orgId
  );
  for (const r of movements) {
    const m = movementFromDb(r);
    state.movements.set(m.id, m);
    state.byClientId.set(m.clientId, m.id);
    if (m.type === "reversal" && m.reversesId) state.reversed.add(m.reversesId);
  }
  const balances = await all<BalanceDbRow>(
    env,
    `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances WHERE org_id = ?`,
    orgId
  );
  for (const b of balances) {
    state.balances.set(pairKey(b.item_id, b.location_id), {
      itemId: b.item_id,
      locationId: b.location_id,
      onHand: b.on_hand,
      movementSeq: b.movement_seq,
      lastMovementAt: b.last_movement_at,
    });
  }
  const counts = await all<CountDbRow>(
    env,
    `SELECT * FROM stock_counts WHERE org_id = ? ORDER BY created_at, id`,
    orgId
  );
  const lines = await all<CountLineDbRow>(env, `SELECT * FROM stock_count_lines WHERE org_id = ?`, orgId);
  const linesByCount = new Map<string, CountRow["lines"]>();
  for (const l of lines) {
    const arr = linesByCount.get(l.count_id) ?? [];
    arr.push({
      itemId: l.item_id,
      expected: l.expected,
      counted: l.counted,
      variance: l.variance,
      reason: l.reason || null,
    });
    linesByCount.set(l.count_id, arr);
  }
  for (const c of counts) {
    const row: CountRow = {
      id: c.id,
      clientId: c.client_id,
      locationId: c.location_id,
      date: c.date,
      countedBy: c.counted_by,
      baseMovementSeq: c.base_movement_seq,
      status: c.status,
      postedAt: c.posted_at ?? c.created_at,
      createdAt: c.created_at,
      lines: linesByCount.get(c.id) ?? [],
    };
    state.counts.set(row.id, row);
    state.countByClientId.set(row.clientId, row.id);
  }
  return state;
}

async function itemUnits(env: Env, orgId: string): Promise<Map<string, string>> {
  const rows = await all<{ id: string; unit: string }>(
    env,
    `SELECT id, unit FROM stock_items WHERE org_id = ?`,
    orgId
  );
  return new Map(rows.map((r) => [r.id, r.unit]));
}

function balanceUpsertStatement(env: Env, orgId: string, b: Balance): D1Statement {
  return stmt(
    env,
    `INSERT INTO stock_balances (org_id, item_id, location_id, on_hand, movement_seq, last_movement_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id, item_id, location_id) DO UPDATE SET
       on_hand = excluded.on_hand,
       movement_seq = excluded.movement_seq,
       last_movement_at = excluded.last_movement_at`,
    orgId,
    b.itemId,
    b.locationId,
    b.onHand,
    b.movementSeq,
    b.lastMovementAt
  );
}

function movementInsertStatement(env: Env, orgId: string, m: MovementRow, now: number): D1Statement {
  return stmt(
    env,
    `INSERT OR IGNORE INTO stock_movements
       (org_id, id, client_id, item_id, location_id, date, type, qty, unit, direction, reference, party, note, reason,
        report_id, transfer_id, count_id, created_at, received_at, recorded_by, reverses_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    orgId,
    m.id,
    m.clientId,
    m.itemId,
    m.locationId,
    m.date,
    m.type,
    m.qty,
    m.unit,
    m.direction ?? null,
    m.reference,
    m.party,
    m.note,
    m.reason ?? null,
    m.reportId ?? null,
    m.transferId ?? null,
    m.countId ?? null,
    m.createdAt,
    m.receivedAt ?? now,
    m.recordedBy,
    m.reversesId ?? null
  );
}

/* ---- handlers ----------------------------------------------------------- */

async function handleHealth(env: Env): Promise<Response> {
  try {
    const row = await one<{ n: number }>(env, `SELECT COUNT(*) AS n FROM orgs`);
    return ok({ service: "site-diary-api", database: "up", orgs: row?.n ?? 0, time: nowMs() });
  } catch {
    return fail(503, "database_unavailable", "Database is not ready. Apply worker/schema.sql.");
  }
}

async function handleBootstrap(req: Request, env: Env, now: number): Promise<Response> {
  let secret: string;
  try {
    secret = config(env, "BOOTSTRAP_SECRET");
  } catch {
    return fail(500, "not_configured", "BOOTSTRAP_SECRET is not configured.");
  }
  const given = req.headers.get("x-bootstrap-secret") ?? "";
  if (!timingSafeEqual(await sha256Hex(given), await sha256Hex(secret))) {
    return fail(403, "forbidden", "Bootstrap secret is not valid.");
  }
  const body = await readJson<{ orgName?: string; ownerName?: string; emailHint?: string }>(req);
  if (!body || !String(body.orgName ?? "").trim() || !String(body.ownerName ?? "").trim()) {
    return fail(400, "invalid_shape", "orgName and ownerName are required.");
  }
  const existing = await one<{ n: number }>(env, `SELECT COUNT(*) AS n FROM orgs`);
  if ((existing?.n ?? 0) > 0) {
    return fail(409, "already_bootstrapped", "An organisation already exists.");
  }
  const orgId = `org-${crypto.randomUUID()}`;
  const inviteId = `inv-${crypto.randomUUID()}`;
  const code = inviteCode();
  const pepper = config(env, "CODE_PEPPER");
  const codeHash = await hashSecret(pepper, normaliseCode(code));
  const expiresAt = now + 7 * 24 * 60 * 60 * 1000;
  const requestId = rid(req);
  await env.DB.batch([
    stmt(env, `INSERT INTO orgs (id, name, created_at) VALUES (?, ?, ?)`, orgId, String(body.orgName).trim(), now),
    stmt(
      env,
      `INSERT INTO invites (id, org_id, code_hash, code_hint, role, all_sites, site_ids, display_name, email_hint, expires_at, created_by, created_at, reason)
       VALUES (?, ?, ?, ?, 'owner', 1, '[]', ?, ?, ?, 'bootstrap', ?, 'bootstrap')`,
      inviteId,
      orgId,
      codeHash,
      code.slice(-4),
      String(body.ownerName).trim(),
      body.emailHint ? String(body.emailHint).trim() : null,
      expiresAt,
      now
    ),
    auditStatement(
      env,
      {
        orgId,
        actorUserId: null,
        actorKind: "bootstrap",
        action: "org.bootstrap",
        entityType: "org",
        entityId: orgId,
        requestId,
        detail: { name: String(body.orgName).trim(), inviteId },
      },
      now
    ),
  ]);
  return ok({
    orgId,
    invite: { id: inviteId, role: "owner", allSites: true, expiresAt },
    code,
  });
}

async function handleCreateInvite(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "invite");
  if (denied) return fail(403, denied, "Only an owner can invite people.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const body = await readJson<{
    role?: string;
    allSites?: boolean;
    siteIds?: string[];
    displayName?: string;
    emailHint?: string;
    expiresInHours?: number;
    reason?: string;
  }>(req);
  if (!body || !isRole(body.role)) return fail(400, "invalid_role", "role must be owner, pm, supervisor or auditor.");
  const role = body.role;
  const allSites = role === "owner" ? true : !!body.allSites;
  const siteIds = Array.isArray(body.siteIds)
    ? Array.from(new Set(body.siteIds.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim())))
    : [];
  if (!allSites && siteIds.length === 0) {
    return fail(400, "sites_required", "A scoped invite needs at least one siteId (or allSites: true).");
  }
  const hours = typeof body.expiresInHours === "number" && body.expiresInHours > 0 ? Math.min(body.expiresInHours, 720) : 72;
  const pepper = config(env, "CODE_PEPPER");
  const code = inviteCode();
  const codeHash = await hashSecret(pepper, normaliseCode(code));
  const id = `inv-${crypto.randomUUID()}`;
  const expiresAt = now + Math.round(hours * 60 * 60 * 1000);
  const requestId = rid(req);
  await env.DB.batch([
    stmt(
      env,
      `INSERT INTO invites (id, org_id, code_hash, code_hint, role, all_sites, site_ids, display_name, email_hint, expires_at, created_by, created_at, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      auth.orgId,
      codeHash,
      code.slice(-4),
      role,
      allSites ? 1 : 0,
      JSON.stringify(siteIds),
      body.displayName ? String(body.displayName).trim() : null,
      body.emailHint ? String(body.emailHint).trim() : null,
      expiresAt,
      auth.userId,
      now,
      String(body.reason ?? "").trim()
    ),
    auditStatement(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "invite.create",
        entityType: "invite",
        entityId: id,
        requestId,
        detail: { role, allSites, siteIds, emailHint: body.emailHint ?? null, reason: String(body.reason ?? "") },
      },
      now
    ),
  ]);
  return ok({
    invite: {
      id,
      role,
      allSites,
      siteIds: allSites ? [] : siteIds,
      displayName: body.displayName ?? null,
      emailHint: body.emailHint ?? null,
      expiresAt,
      reason: String(body.reason ?? ""),
      createdAt: now,
    },
    code,
  });
}

async function handleListInvites(env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "invite");
  if (denied) return fail(403, denied, "Only an owner can list invites.");
  const rows = await all<Record<string, unknown>>(
    env,
    `SELECT id, role, all_sites, site_ids, display_name, email_hint, expires_at, redeemed_at, redeemed_user_id,
            revoked_at, code_hint, created_by, created_at, reason
     FROM invites WHERE org_id = ? ORDER BY created_at DESC LIMIT 200`,
    auth.orgId
  );
  return ok({
    invites: rows.map((r) => ({
      id: r.id,
      role: r.role,
      allSites: !!r.all_sites,
      siteIds: JSON.parse(String(r.site_ids || "[]")),
      displayName: r.display_name,
      emailHint: r.email_hint,
      expiresAt: r.expires_at,
      redeemedAt: r.redeemed_at,
      redeemedUserId: r.redeemed_user_id,
      revokedAt: r.revoked_at,
      codeHint: r.code_hint,
      createdBy: r.created_by,
      createdAt: r.created_at,
      reason: r.reason,
    })),
  });
}

async function handleRevokeInvite(req: Request, env: Env, auth: Auth, id: string, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "revoke");
  if (denied) return fail(403, denied, "Only an owner can revoke invites.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const changed = await run(
    env,
    `UPDATE invites SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL AND redeemed_at IS NULL`,
    now,
    id,
    auth.orgId
  );
  if (changed !== 1) return fail(404, "not_found", "Invite not found or already used/revoked.");
  await audit(
    env,
    {
      orgId: auth.orgId,
      actorUserId: auth.userId,
      actorKind: auth.kind,
      action: "invite.revoke",
      entityType: "invite",
      entityId: id,
      requestId: rid(req),
    },
    now
  );
  return ok({ id, revokedAt: now });
}

async function handleRevokeMembership(req: Request, env: Env, auth: Auth, id: string, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "revoke");
  if (denied) return fail(403, denied, "Only an owner can revoke access.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const membership = await one<MembershipRow & { revoked_at: number | null }>(
    env,
    `SELECT id, org_id, user_id, role, all_sites, status, revoked_at FROM memberships WHERE id = ? AND org_id = ?`,
    id,
    auth.orgId
  );
  if (!membership) return fail(404, "not_found", "Membership not found.");
  if (membership.user_id === auth.userId) return fail(409, "cannot_revoke_self", "You cannot revoke your own access.");
  if (membership.status === "revoked") return ok({ id, revokedAt: membership.revoked_at });
  const requestId = rid(req);
  const changed = await run(
    env,
    `UPDATE memberships SET status = 'revoked', revoked_at = ? WHERE id = ? AND org_id = ? AND status = 'active'`,
    now,
    id,
    auth.orgId
  );
  if (changed !== 1) return fail(409, "conflict", "Membership changed; retry.");
  await env.DB.batch([
    stmt(env, `UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND org_id = ? AND revoked_at IS NULL`, now, membership.user_id, auth.orgId),
    stmt(env, `UPDATE devices SET revoked_at = ? WHERE user_id = ? AND org_id = ? AND revoked_at IS NULL`, now, membership.user_id, auth.orgId),
    auditStatement(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "membership.revoke",
        entityType: "membership",
        entityId: id,
        requestId,
        detail: { targetUserId: membership.user_id, role: membership.role },
      },
      now
    ),
  ]);
  return ok({ id, revokedAt: now });
}

async function handleRedeem(req: Request, env: Env, now: number): Promise<Response> {
  if (!originAllowed(req, false)) return fail(403, "bad_origin", "Cross-origin write refused.");
  const body = await readJson<{ code?: string; deviceLabel?: string }>(req);
  if (!body || !String(body.code ?? "").trim()) {
    return fail(400, "invalid_shape", "code is required.");
  }
  let pepper: string;
  try {
    pepper = config(env, "CODE_PEPPER");
  } catch {
    return fail(500, "not_configured", "CODE_PEPPER is not configured.");
  }
  const code = normaliseCode(String(body.code));
  const codeHash = await hashSecret(pepper, code);
  const invite = await one<{
    id: string;
    org_id: string;
    role: Role;
    all_sites: number;
    site_ids: string;
    display_name: string | null;
    email_hint: string | null;
    expires_at: number;
    redeemed_at: number | null;
    revoked_at: number | null;
  }>(env, `SELECT * FROM invites WHERE code_hash = ?`, codeHash);
  if (!invite) return fail(404, "invite_invalid", "That code is not valid.");
  if (invite.revoked_at) return fail(410, "invite_revoked", "That invite was revoked.");
  if (invite.redeemed_at) return fail(409, "invite_used", "That invite has already been used.");
  if (now > invite.expires_at) return fail(410, "invite_expired", "That invite has expired.");

  // One-time claim + rate limit through the Durable Object gate.
  const gate = env.AUTH_GATE.get(env.AUTH_GATE.idFromName("global"));
  const claimRes = await gate.fetch("https://gate/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inviteId: invite.id, ip: clientIp(req) }),
  });
  if (!claimRes.ok) {
    const err = (await claimRes.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    const codeName = err?.error?.code ?? "gate_refused";
    return fail(claimRes.status, codeName, err?.error?.message ?? "Redemption refused.");
  }

  const userId = `usr-${crypto.randomUUID()}`;
  const membershipId = `mem-${crypto.randomUUID()}`;
  const deviceId = `dev-${crypto.randomUUID()}`;
  const sessionId = `ses-${crypto.randomUUID()}`;
  const deviceCredential = randomToken(32);
  const sessionToken = randomToken(32);
  const displayName = invite.display_name || "Team member";
  const siteIds: string[] = JSON.parse(invite.site_ids || "[]");
  const label = String(body.deviceLabel ?? "").trim().slice(0, 80) || "Enrolled device";
  const requestId = rid(req);

  // Claim the invite row first. If another caller got here first (the Durable
  // Object gate normally prevents this), stop before creating any user rows.
  const claimed = await run(
    env,
    `UPDATE invites SET redeemed_at = ?, redeemed_user_id = ?
     WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at >= ?`,
    now,
    userId,
    invite.id,
    now
  );
  if (claimed !== 1) return fail(409, "invite_used", "That invite has already been used.");

  const statements: D1Statement[] = [
    stmt(
      env,
      `INSERT INTO users (id, org_id, display_name, email_hint, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)`,
      userId,
      invite.org_id,
      displayName,
      invite.email_hint,
      now
    ),
    stmt(
      env,
      `INSERT INTO memberships (id, org_id, user_id, role, all_sites, status, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)`,
      membershipId,
      invite.org_id,
      userId,
      invite.role,
      invite.role === "owner" || invite.all_sites ? 1 : 0,
      now
    ),
  ];
  for (const siteId of siteIds) {
    statements.push(
      stmt(env, `INSERT OR IGNORE INTO membership_sites (membership_id, site_id) VALUES (?, ?)`, membershipId, siteId)
    );
  }
  statements.push(
    stmt(
      env,
      `INSERT INTO devices (id, org_id, user_id, label, credential_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      deviceId,
      invite.org_id,
      userId,
      label,
      await hashSecret(pepper, deviceCredential),
      now
    ),
    stmt(
      env,
      `INSERT INTO sessions (id, org_id, user_id, device_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      invite.org_id,
      userId,
      deviceId,
      await hashSecret(pepper, sessionToken),
      now,
      now,
      now + SESSION_IDLE_MS,
      now + SESSION_ABSOLUTE_MS
    ),
    auditStatement(
      env,
      {
        orgId: invite.org_id,
        actorUserId: userId,
        actorKind: "user",
        action: "invite.redeem",
        entityType: "invite",
        entityId: invite.id,
        requestId,
        detail: { role: invite.role, allSites: invite.role === "owner" || !!invite.all_sites, siteIds },
      },
      now
    )
  );
  await env.DB.batch(statements);
  const secure = isHttps(req);
  return json(
    200,
    {
      ok: true,
      orgId: invite.org_id,
      user: {
        id: userId,
        displayName,
        role: invite.role,
        allSites: invite.role === "owner" || !!invite.all_sites,
        siteIds: invite.role === "owner" || invite.all_sites ? [] : siteIds,
      },
      deviceId,
      deviceCredential,
      sessionExpiresAt: now + SESSION_ABSOLUTE_MS,
    },
    { "set-cookie": sessionCookie(sessionToken, Math.floor(SESSION_ABSOLUTE_MS / 1000), secure) }
  );
}

async function handleLogout(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  if (auth.sessionId) {
    await run(env, `UPDATE sessions SET revoked_at = ? WHERE id = ?`, now, auth.sessionId);
    await audit(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "session.revoke",
        entityType: "session",
        entityId: auth.sessionId,
        requestId: rid(req),
      },
      now
    );
  }
  return json(200, { ok: true }, { "set-cookie": clearSessionCookie(isHttps(req)) });
}

async function handleMe(env: Env, auth: Auth): Promise<Response> {
  const org = await one<{ id: string; name: string }>(env, `SELECT id, name FROM orgs WHERE id = ?`, auth.orgId);
  return ok({
    user: {
      id: auth.userId,
      displayName: auth.displayName,
      role: auth.scope.role,
      allSites: auth.scope.allSites,
      siteIds: auth.scope.siteIds,
    },
    org,
  });
}

function allowedSites(auth: Auth): string[] | null {
  return auth.scope.allSites ? null : auth.scope.siteIds;
}

async function handlePull(req: Request, env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "sync_pull");
  if (denied) return fail(403, denied, "Not allowed to read the register.");
  const url = new URL(req.url);
  const since = Math.max(0, Number(url.searchParams.get("since") ?? 0) || 0);
  const siteFilter = url.searchParams.get("siteId");
  if (siteFilter) {
    const bad = checkSite(auth.scope, "sync_pull", siteFilter);
    if (bad) return fail(403, bad, "That site is outside your scope.");
  }
  const allowed = allowedSites(auth);
  const siteClause = (col: string) => {
    if (siteFilter) return `${col} = ?`;
    if (allowed === null) return "1 = 1";
    if (allowed.length === 0) return "0 = 1";
    return `${col} IN (${allowed.map(() => "?").join(",")})`;
  };
  const siteArgs = (): unknown[] => {
    if (siteFilter) return [siteFilter];
    if (allowed === null) return [];
    return allowed;
  };

  const items = await all<ItemRow>(env, `SELECT * FROM stock_items WHERE org_id = ? ORDER BY name`, auth.orgId);
  const locations = await all<LocationRow>(
    env,
    `SELECT * FROM stock_locations WHERE org_id = ? AND ${siteClause("id")} ORDER BY name`,
    auth.orgId,
    ...siteArgs()
  );
  const levels = await all<LevelRow>(
    env,
    `SELECT * FROM stock_levels WHERE org_id = ? AND ${siteClause("location_id")} ORDER BY item_id`,
    auth.orgId,
    ...siteArgs()
  );
  const balances = await all<BalanceDbRow>(
    env,
    `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances
     WHERE org_id = ? AND ${siteClause("location_id")} ORDER BY item_id`,
    auth.orgId,
    ...siteArgs()
  );
  const movements = await all<MovementDbRow>(
    env,
    `SELECT * FROM stock_movements WHERE org_id = ? AND ${siteClause("location_id")} AND created_at > ?
     ORDER BY created_at, id LIMIT 2000`,
    auth.orgId,
    ...siteArgs(),
    since
  );
  const counts = await all<CountDbRow>(
    env,
    `SELECT * FROM stock_counts WHERE org_id = ? AND ${siteClause("location_id")} AND received_at > ?
     ORDER BY created_at, id LIMIT 500`,
    auth.orgId,
    ...siteArgs(),
    since
  );
  const lines = await all<CountLineDbRow>(env, `SELECT * FROM stock_count_lines WHERE org_id = ?`, auth.orgId);
  const linesByCount = new Map<string, CountLineDbRow[]>();
  for (const l of lines) {
    const arr = linesByCount.get(l.count_id) ?? [];
    arr.push(l);
    linesByCount.set(l.count_id, arr);
  }
  const reports = await all<ReportDbRow>(
    env,
    `${REPORT_SELECT} WHERE r.org_id = ? AND ${siteClause("r.site_id")} AND r.received_at > ?
     ORDER BY r.received_at, r.id LIMIT 200`,
    auth.orgId,
    ...siteArgs(),
    since
  );

  return ok({
    serverTime: nowMs(),
    since,
    reports: reports.map(reportFromDb),
    items: items.map((i) => ({
      id: i.id,
      name: i.name,
      unit: i.unit,
      category: i.category,
      active: !!i.active,
      createdAt: i.created_at,
    })),
    locations: locations.map((l) => ({
      id: l.id,
      name: l.name,
      kind: l.kind,
      active: !!l.active,
      createdAt: l.created_at,
    })),
    levels: levels.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      locationId: l.location_id,
      reorderLevel: l.reorder_level,
      targetQty: l.target_qty,
      supplier: l.supplier,
      active: !!l.active,
      updatedAt: l.updated_at,
    })),
    balances: balances.map((b) => ({
      itemId: b.item_id,
      locationId: b.location_id,
      onHand: b.on_hand,
      movementSeq: b.movement_seq,
      lastMovementAt: b.last_movement_at,
    })),
    movements: movements.map((m) => ({
      id: m.id,
      clientId: m.client_id,
      itemId: m.item_id,
      locationId: m.location_id,
      date: m.date,
      type: m.type,
      qty: m.qty,
      unit: m.unit,
      ...(m.direction ? { direction: m.direction } : {}),
      reference: m.reference,
      party: m.party,
      note: m.note,
      ...(m.reason ? { reason: m.reason } : {}),
      ...(m.report_id ? { reportId: m.report_id } : {}),
      ...(m.transfer_id ? { transferId: m.transfer_id } : {}),
      ...(m.count_id ? { countId: m.count_id } : {}),
      createdAt: m.created_at,
      receivedAt: m.received_at,
      recordedBy: m.recorded_by,
      ...(m.reverses_id ? { reversesId: m.reverses_id } : {}),
    })),
    counts: counts.map((c) => ({
      id: c.id,
      clientId: c.client_id,
      locationId: c.location_id,
      date: c.date,
      countedBy: c.counted_by,
      baseMovementSeq: c.base_movement_seq,
      status: c.status,
      postedAt: c.posted_at,
      createdAt: c.created_at,
      lines: (linesByCount.get(c.id) ?? []).map((l) => ({
        itemId: l.item_id,
        expected: l.expected,
        counted: l.counted,
        variance: l.variance,
        reason: l.reason || null,
      })),
    })),
  });
}

interface PushResult {
  kind: "item" | "location" | "level" | "movement" | "count";
  clientId: string;
  status: "stored" | "duplicate" | "rejected";
  reason?: string;
  id?: string;
}

async function handlePush(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "sync_push");
  if (denied) return fail(403, denied, "Not allowed to push register rows.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const body = await readJson<{
    items?: Record<string, any>[];
    locations?: Record<string, any>[];
    levels?: Record<string, any>[];
    movements?: Record<string, any>[];
    counts?: Record<string, any>[];
  }>(req);
  if (!body) return fail(400, "invalid_shape", "JSON body required.");
  const items = Array.isArray(body.items) ? body.items : [];
  const locations = Array.isArray(body.locations) ? body.locations : [];
  const levels = Array.isArray(body.levels) ? body.levels : [];
  const movements = Array.isArray(body.movements) ? body.movements : [];
  const counts = Array.isArray(body.counts) ? body.counts : [];
  if (items.length + locations.length + levels.length + movements.length + counts.length > 1000) {
    return fail(413, "batch_too_large", "Push at most 1000 rows per request.");
  }

  // Scope check first: every row that names a site must be inside the scope.
  for (const l of locations) {
    if (typeof l?.id === "string" && checkSite(auth.scope, "sync_push", l.id)) {
      return fail(403, "forbidden_site", "A location is outside your scope.");
    }
  }
  for (const l of levels) {
    if (typeof l?.locationId === "string" && checkSite(auth.scope, "sync_push", l.locationId)) {
      return fail(403, "forbidden_site", "A level is outside your scope.");
    }
  }
  for (const m of movements) {
    if (typeof m?.locationId === "string" && checkSite(auth.scope, "sync_push", m.locationId)) {
      return fail(403, "forbidden_site", "A movement is outside your scope.");
    }
  }
  for (const c of counts) {
    if (typeof c?.locationId === "string" && checkSite(auth.scope, "sync_push", c.locationId)) {
      return fail(403, "forbidden_site", "A count is outside your scope.");
    }
  }

  const results: PushResult[] = [];
  const statements: D1Statement[] = [];
  const requestId = rid(req);

  // 1. Catalogue rows (items, locations, levels) — last write wins by id.
  for (const it of items) {
    if (typeof it?.id !== "string" || typeof it?.name !== "string" || typeof it?.unit !== "string") {
      results.push({ kind: "item", clientId: String(it?.id ?? ""), status: "rejected", reason: "invalid_shape" });
      continue;
    }
    statements.push(
      stmt(
        env,
        `INSERT INTO stock_items (org_id, id, name, unit, category, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, id) DO UPDATE SET name = excluded.name, unit = excluded.unit,
           category = excluded.category, active = excluded.active`,
        auth.orgId,
        it.id,
        String(it.name).trim(),
        String(it.unit),
        String(it.category ?? ""),
        it.active === false ? 0 : 1,
        Number(it.createdAt) || now
      )
    );
    results.push({ kind: "item", clientId: it.id, status: "stored", id: it.id });
  }
  for (const loc of locations) {
    if (typeof loc?.id !== "string" || typeof loc?.name !== "string") {
      results.push({ kind: "location", clientId: String(loc?.id ?? ""), status: "rejected", reason: "invalid_shape" });
      continue;
    }
    statements.push(
      stmt(
        env,
        `INSERT INTO stock_locations (org_id, id, name, kind, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, id) DO UPDATE SET name = excluded.name, kind = excluded.kind, active = excluded.active`,
        auth.orgId,
        loc.id,
        String(loc.name).trim(),
        String(loc.kind ?? "site"),
        loc.active === false ? 0 : 1,
        Number(loc.createdAt) || now
      )
    );
    results.push({ kind: "location", clientId: loc.id, status: "stored", id: loc.id });
  }
  for (const lv of levels) {
    if (
      typeof lv?.id !== "string" ||
      typeof lv?.itemId !== "string" ||
      typeof lv?.locationId !== "string" ||
      typeof lv?.reorderLevel !== "number" ||
      typeof lv?.targetQty !== "number"
    ) {
      results.push({ kind: "level", clientId: String(lv?.id ?? ""), status: "rejected", reason: "invalid_shape" });
      continue;
    }
    statements.push(
      stmt(
        env,
        `INSERT INTO stock_levels (org_id, id, item_id, location_id, reorder_level, target_qty, supplier, active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, id) DO UPDATE SET item_id = excluded.item_id, location_id = excluded.location_id,
           reorder_level = excluded.reorder_level, target_qty = excluded.target_qty, supplier = excluded.supplier,
           active = excluded.active, updated_at = excluded.updated_at`,
        auth.orgId,
        lv.id,
        lv.itemId,
        lv.locationId,
        lv.reorderLevel,
        lv.targetQty,
        String(lv.supplier ?? ""),
        lv.active === false ? 0 : 1,
        Number(lv.updatedAt) || now
      )
    );
    results.push({ kind: "level", clientId: lv.id, status: "stored", id: lv.id });
  }

  // 2. Ledger: load the current state after catalogue upserts are applied.
  if (statements.length) await env.DB.batch(statements);
  const units = await itemUnits(env, auth.orgId);
  const unitOf = (itemId: string) => units.get(itemId);
  let state = await loadLedger(env, auth.orgId);
  const initial = cloneLedger(state);
  const ledgerStatements: D1Statement[] = [];
  const storedMovements: MovementRow[] = [];
  const storedCounts: CountRow[] = [];
  const conflicts: { clientId: string; itemId: string; currentSeq: number }[] = [];

  // 3. Movements: pair transfers first, then the rest in given order.
  const transfers = new Map<string, MovementInput[]>();
  const plain: MovementInput[] = [];
  for (const raw of movements as MovementInput[]) {
    if (raw && (raw.type === "transfer_out" || raw.type === "transfer_in")) {
      const tid = String(raw.transferId ?? "");
      if (!tid) {
        results.push({ kind: "movement", clientId: String(raw?.clientId ?? ""), status: "rejected", reason: "transfer_pair_required" });
        continue;
      }
      const arr = transfers.get(tid) ?? [];
      arr.push(raw);
      transfers.set(tid, arr);
    } else {
      plain.push(raw);
    }
  }
  const applyAndTrack = (res: ReturnType<typeof applyMovement>, clientId: string) => {
    if (!res.ok) {
      results.push({ kind: "movement", clientId, status: "rejected", reason: res.reason });
      return;
    }
    state = res.state;
    if (!res.duplicate) storedMovements.push(res.row);
    results.push({
      kind: "movement",
      clientId,
      status: res.duplicate ? "duplicate" : "stored",
      id: res.row.id,
    });
  };
  for (const [tid, legs] of transfers) {
    const outs = legs.filter((l) => l.type === "transfer_out");
    const ins = legs.filter((l) => l.type === "transfer_in");
    if (outs.length !== 1 || ins.length !== 1) {
      for (const leg of legs) {
        results.push({ kind: "movement", clientId: String(leg.clientId ?? ""), status: "rejected", reason: "transfer_pair_required" });
      }
      continue;
    }
    const res = applyTransferPair(state, outs[0]!, ins[0]!, unitOf, now);
    if (!res.ok) {
      for (const leg of legs) {
        results.push({ kind: "movement", clientId: String(leg.clientId ?? ""), status: "rejected", reason: res.reason });
      }
      continue;
    }
    state = res.state;
    // Track both legs (applyTransferPair returns the last row only).
    for (const leg of legs) {
      const id = state.byClientId.get(leg.clientId);
      const row = id ? state.movements.get(id) : undefined;
      const isNew = id ? !initial.byClientId.has(leg.clientId) : false;
      if (row && isNew) storedMovements.push(row);
      results.push({
        kind: "movement",
        clientId: leg.clientId,
        status: isNew ? "stored" : "duplicate",
        id: id ?? undefined,
      });
    }
    void tid;
  }
  for (const m of plain) {
    const res = applyMovement(state, m, m && typeof m.itemId === "string" ? unitOf(m.itemId) : undefined, now);
    applyAndTrack(res, String(m?.clientId ?? ""));
  }

  // 4. Counts: stale cursor → conflict (409); others post adjustments.
  for (const raw of counts as any[]) {
    const res = applyCount(state, raw, unitOf, now);
    if (!res.ok) {
      if (res.reason === "count_stale") {
        conflicts.push({
          clientId: String(raw?.clientId ?? ""),
          itemId: String(raw?.lines?.[0]?.itemId ?? ""),
          currentSeq: res.currentSeq ?? 0,
        });
      } else {
        results.push({ kind: "count", clientId: String(raw?.clientId ?? ""), status: "rejected", reason: res.reason });
      }
      continue;
    }
    state = res.state;
    if (!res.duplicate) {
      storedCounts.push(res.count);
      for (const adj of res.adjustments) {
        if (!initial.movements.has(adj.id) && !storedMovements.some((m) => m.id === adj.id)) {
          storedMovements.push(adj);
        }
      }
    }
    results.push({
      kind: "count",
      clientId: res.count.clientId,
      status: res.duplicate ? "duplicate" : "stored",
      id: res.count.id,
    });
  }

  // 5. Persist new rows, changed balances and audit rows in one D1 batch.
  for (const m of storedMovements) {
    ledgerStatements.push(movementInsertStatement(env, auth.orgId, m, now));
    ledgerStatements.push(
      auditStatement(
        env,
        {
          orgId: auth.orgId,
          actorUserId: auth.userId,
          actorKind: auth.kind,
          action: m.type === "reversal" ? "movement.reverse" : "movement.create",
          entityType: "movement",
          entityId: m.id,
          siteId: m.locationId,
          requestId,
          detail: { clientId: m.clientId, itemId: m.itemId, type: m.type, qty: m.qty },
        },
        now
      )
    );
  }
  for (const c of storedCounts) {
    ledgerStatements.push(
      stmt(
        env,
        `INSERT OR IGNORE INTO stock_counts (org_id, id, client_id, location_id, date, counted_by, base_movement_seq, status, posted_at, created_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?)`,
        auth.orgId,
        c.id,
        c.clientId,
        c.locationId,
        c.date,
        c.countedBy,
        c.baseMovementSeq,
        c.postedAt,
        c.createdAt,
        now
      )
    );
    for (const line of c.lines) {
      ledgerStatements.push(
        stmt(
          env,
          `INSERT OR REPLACE INTO stock_count_lines (org_id, count_id, item_id, expected, counted, variance, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          auth.orgId,
          c.id,
          line.itemId,
          line.expected,
          line.counted,
          line.variance,
          line.reason ?? ""
        )
      );
    }
    ledgerStatements.push(
      auditStatement(
        env,
        {
          orgId: auth.orgId,
          actorUserId: auth.userId,
          actorKind: auth.kind,
          action: "count.post",
          entityType: "count",
          entityId: c.id,
          siteId: c.locationId,
          requestId,
          detail: { clientId: c.clientId, lines: c.lines.length },
        },
        now
      )
    );
  }
  const touchedPairs = new Set<string>();
  for (const m of storedMovements) touchedPairs.add(pairKey(m.itemId, m.locationId));
  for (const c of storedCounts) {
    for (const line of c.lines) touchedPairs.add(pairKey(line.itemId, c.locationId));
  }
  for (const key of touchedPairs) {
    const b = state.balances.get(key);
    if (b) ledgerStatements.push(balanceUpsertStatement(env, auth.orgId, b));
  }
  if (ledgerStatements.length) await env.DB.batch(ledgerStatements);

  const changedBalances = Array.from(touchedPairs)
    .map((k) => state.balances.get(k))
    .filter((b): b is Balance => !!b);

  if (conflicts.length) {
    return json(
      409,
      {
        ok: false,
        error: {
          code: "count_stale",
          message: "The stock changed while this count was open. Recount or review before posting.",
          conflicts,
        },
        results,
        balances: changedBalances,
      }
    );
  }
  return ok({ results, balances: changedBalances });
}

async function handleBalances(req: Request, env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read the register.");
  const url = new URL(req.url);
  const siteId = url.searchParams.get("siteId");
  if (siteId) {
    const bad = checkSite(auth.scope, "read", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
  }
  const allowed = allowedSites(auth);
  let rows: BalanceDbRow[];
  if (siteId) {
    rows = await all<BalanceDbRow>(
      env,
      `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances WHERE org_id = ? AND location_id = ? ORDER BY item_id`,
      auth.orgId,
      siteId
    );
  } else if (allowed === null) {
    rows = await all<BalanceDbRow>(
      env,
      `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances WHERE org_id = ? ORDER BY location_id, item_id`,
      auth.orgId
    );
  } else if (allowed.length === 0) {
    rows = [];
  } else {
    rows = await all<BalanceDbRow>(
      env,
      `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances
       WHERE org_id = ? AND location_id IN (${allowed.map(() => "?").join(",")}) ORDER BY location_id, item_id`,
      auth.orgId,
      ...allowed
    );
  }
  return ok({
    balances: rows.map((b) => ({
      itemId: b.item_id,
      locationId: b.location_id,
      onHand: b.on_hand,
      movementSeq: b.movement_seq,
      lastMovementAt: b.last_movement_at,
    })),
  });
}

async function handleMovements(req: Request, env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read the register.");
  const url = new URL(req.url);
  const siteId = url.searchParams.get("siteId");
  if (siteId) {
    const bad = checkSite(auth.scope, "read", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
  }
  const allowed = allowedSites(auth);
  let rows: MovementDbRow[];
  if (siteId) {
    rows = await all<MovementDbRow>(
      env,
      `SELECT * FROM stock_movements WHERE org_id = ? AND location_id = ? ORDER BY created_at, id LIMIT 500`,
      auth.orgId,
      siteId
    );
  } else if (allowed === null) {
    rows = await all<MovementDbRow>(
      env,
      `SELECT * FROM stock_movements WHERE org_id = ? ORDER BY created_at DESC, id LIMIT 500`,
      auth.orgId
    );
  } else if (allowed.length === 0) {
    rows = [];
  } else {
    rows = await all<MovementDbRow>(
      env,
      `SELECT * FROM stock_movements WHERE org_id = ? AND location_id IN (${allowed.map(() => "?").join(",")})
       ORDER BY created_at DESC, id LIMIT 500`,
      auth.orgId,
      ...allowed
    );
  }
  return ok({
    movements: rows.map((r) => {
      const m = movementFromDb(r);
      return { ...m };
    }),
  });
}

async function handleExceptions(req: Request, env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "exceptions");
  if (denied) return fail(403, denied, "Not allowed to view exceptions.");
  const url = new URL(req.url);
  const siteId = url.searchParams.get("siteId");
  if (siteId) {
    const bad = checkSite(auth.scope, "exceptions", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
  }
  const numParam = (name: string, fallback: number) => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const varianceThreshold = numParam("varianceThreshold", 0);
  const backdateDays = numParam("backdateDays", 7);
  const unreceivedHours = numParam("unreceivedHours", 24);
  const missingDiaryDays = numParam("missingDiaryDays", 7);
  const draftHours = numParam("draftHours", 48);

  const items = await all<ItemRow>(env, `SELECT * FROM stock_items WHERE org_id = ?`, auth.orgId);
  const locations = await all<LocationRow>(env, `SELECT * FROM stock_locations WHERE org_id = ?`, auth.orgId);
  const levels = await all<LevelRow>(env, `SELECT * FROM stock_levels WHERE org_id = ?`, auth.orgId);
  const balances = await all<BalanceDbRow>(env, `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances WHERE org_id = ?`, auth.orgId);
  const counts = await all<CountDbRow>(env, `SELECT * FROM stock_counts WHERE org_id = ?`, auth.orgId);
  const lines = await all<CountLineDbRow>(env, `SELECT * FROM stock_count_lines WHERE org_id = ?`, auth.orgId);
  const movements = await all<MovementDbRow>(env, `SELECT * FROM stock_movements WHERE org_id = ?`, auth.orgId);
  const reports = await all<{ id: string; site_id: string; date: string; status: string; updated_at: number }>(
    env,
    `SELECT id, site_id, date, status, updated_at FROM reports WHERE org_id = ?`,
    auth.orgId
  );
  const linesByCount = new Map<string, CountLineDbRow[]>();
  for (const l of lines) {
    const arr = linesByCount.get(l.count_id) ?? [];
    arr.push(l);
    linesByCount.set(l.count_id, arr);
  }
  const allowed = allowedSites(auth);
  const siteScope = siteId ? [siteId] : allowed;
  const exceptions: ExceptionRow[] = buildExceptions({
    items: items.map((i) => ({ id: i.id, name: i.name, unit: i.unit, active: !!i.active })),
    locations: locations.map((l) => ({ id: l.id, name: l.name, active: !!l.active, kind: l.kind })),
    levels: levels.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      locationId: l.location_id,
      reorderLevel: l.reorder_level,
      targetQty: l.target_qty,
      active: !!l.active,
    })),
    balances: balances.map((b) => ({
      itemId: b.item_id,
      locationId: b.location_id,
      onHand: b.on_hand,
      movementSeq: b.movement_seq,
      lastMovementAt: b.last_movement_at,
    })),
    counts: counts.map((c) => ({
      id: c.id,
      locationId: c.location_id,
      date: c.date,
      postedAt: c.posted_at,
      lines: (linesByCount.get(c.id) ?? []).map((l) => ({
        itemId: l.item_id,
        expected: l.expected,
        counted: l.counted,
        variance: l.variance,
        reason: l.reason || null,
      })),
    })),
    movements: movements.map((m) => ({
      id: m.id,
      itemId: m.item_id,
      locationId: m.location_id,
      date: m.date,
      type: m.type,
      qty: m.qty,
      createdAt: m.created_at,
      ...(m.transfer_id ? { transferId: m.transfer_id } : {}),
    })),
    now: nowMs(),
    varianceThreshold,
    backdateDays,
    unreceivedHours,
    reports: reports.map((r) => ({
      id: r.id,
      siteId: r.site_id,
      date: r.date,
      status: r.status === "draft" ? "draft" : "submitted",
      updatedAt: r.updated_at,
    })),
    missingDiaryDays,
    draftHours,
    allowedSites: siteScope,
  });
  return ok({
    exceptions,
    count: exceptions.length,
    rules: { varianceThreshold, backdateDays, unreceivedHours, missingDiaryDays, draftHours },
  });
}

async function handleExport(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "export");
  if (denied) return fail(403, denied, "Not allowed to export.");
  const url = new URL(req.url);
  const siteId = url.searchParams.get("siteId");
  if (siteId) {
    const bad = checkSite(auth.scope, "export", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
  }
  const allowed = allowedSites(auth);
  const scopeSites = siteId ? [siteId] : allowed;
  const rows = await all<MovementDbRow>(env, `SELECT * FROM stock_movements WHERE org_id = ? ORDER BY created_at, id`, auth.orgId);
  const scoped = rows.filter((r) => scopeSites === null || scopeSites.includes(r.location_id));
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["id", "clientId", "itemId", "locationId", "date", "type", "qty", "unit", "direction", "reference", "party", "note", "reason", "createdAt"];
  const csv = [header.join(",")]
    .concat(
      scoped.map((r) =>
        [r.id, r.client_id, r.item_id, r.location_id, r.date, r.type, r.qty, r.unit, r.direction ?? "", r.reference, r.party, r.note, r.reason ?? "", r.created_at]
          .map(esc)
          .join(",")
      )
    )
    .join("\n");
  await audit(
    env,
    {
      orgId: auth.orgId,
      actorUserId: auth.userId,
      actorKind: auth.kind,
      action: "export.csv",
      entityType: "org",
      entityId: auth.orgId,
      siteId: siteId ?? null,
      requestId: rid(req),
      detail: { rows: scoped.length },
    },
    now
  );
  return new Response(csv, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="stock-movements-${new Date(now).toISOString().slice(0, 10)}.csv"`,
      "cache-control": "no-store",
    },
  });
}

interface ReceiptDbRow {
  id: string;
  org_id: string;
  kind: ReceiptKind;
  source_id: string;
  revision: number;
  site_id: string | null;
  actor_user_id: string;
  payload: string;
  payload_hash: string;
  totals: string;
  attachment_hashes: string;
  signature: string;
  created_at: number;
}

function receiptFromDb(r: ReceiptDbRow): StoredReceipt & { orgId: string } {
  return {
    id: r.id,
    orgId: r.org_id,
    kind: r.kind,
    sourceId: r.source_id,
    revision: r.revision,
    siteId: r.site_id,
    actorUserId: r.actor_user_id,
    payload: JSON.parse(r.payload),
    payloadHash: r.payload_hash,
    totals: JSON.parse(r.totals),
    attachmentHashes: JSON.parse(r.attachment_hashes),
    signature: r.signature,
    createdAt: r.created_at,
  };
}

function canSeeReceipt(auth: Auth, r: { siteId: string | null; actorUserId: string }): boolean {
  if (r.siteId === null) return auth.scope.allSites || r.actorUserId === auth.userId;
  return auth.scope.allSites || auth.scope.siteIds.includes(r.siteId);
}

async function handleCreateReceipt(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "receipt_create");
  if (denied) return fail(403, denied, "Not allowed to create receipts.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const body = await readJson<{
    kind?: string;
    sourceId?: string;
    revision?: number;
    siteId?: string;
    payload?: unknown;
    attachmentHashes?: string[];
  }>(req);
  if (!body || (body.kind !== "count" && body.kind !== "report")) {
    return fail(400, "invalid_kind", 'kind must be "count" or "report".');
  }
  if (!String(body.sourceId ?? "").trim()) return fail(400, "invalid_shape", "sourceId is required.");
  const kind = body.kind;
  const sourceId = String(body.sourceId).trim();
  const revision = Number.isInteger(body.revision) && (body.revision as number) > 0 ? (body.revision as number) : 1;
  let siteId: string | null = null;
  let payload: unknown;

  if (kind === "count") {
    const count = await one<CountDbRow>(
      env,
      `SELECT * FROM stock_counts WHERE org_id = ? AND id = ?`,
      auth.orgId,
      sourceId
    );
    if (!count) return fail(404, "not_found", "Count not found.");
    siteId = count.location_id;
    const bad = checkSite(auth.scope, "receipt_create", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
    const lines = await all<CountLineDbRow>(
      env,
      `SELECT * FROM stock_count_lines WHERE org_id = ? AND count_id = ? ORDER BY item_id`,
      auth.orgId,
      sourceId
    );
    payload = {
      id: count.id,
      clientId: count.client_id,
      locationId: count.location_id,
      date: count.date,
      countedBy: count.counted_by,
      baseMovementSeq: count.base_movement_seq,
      status: count.status,
      postedAt: count.posted_at,
      lines: lines.map((l) => ({
        itemId: l.item_id,
        expected: l.expected,
        counted: l.counted,
        variance: l.variance,
        reason: l.reason || null,
      })),
    };
  } else {
    if (!body.payload || typeof body.payload !== "object") {
      return fail(400, "invalid_shape", "payload is required for a report receipt.");
    }
    const payloadSite = (body.payload as { siteId?: unknown }).siteId;
    siteId = typeof body.siteId === "string" && body.siteId ? body.siteId : typeof payloadSite === "string" ? payloadSite : null;
    if (!siteId) return fail(400, "site_required", "A report receipt needs a siteId.");
    const bad = checkSite(auth.scope, "receipt_create", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
    payload = body.payload;
  }

  const existing = await one<ReceiptDbRow>(
    env,
    `SELECT * FROM receipts WHERE org_id = ? AND kind = ? AND source_id = ? AND revision = ?`,
    auth.orgId,
    kind,
    sourceId,
    revision
  );
  if (existing) {
    const { orgId: _orgId, ...receipt } = receiptFromDb(existing);
    return ok({ receipt, duplicate: true });
  }
  let key: string;
  try {
    key = config(env, "AUDIT_KEY");
  } catch {
    return fail(500, "not_configured", "AUDIT_KEY is not configured.");
  }
  const attachments = Array.isArray(body.attachmentHashes)
    ? body.attachmentHashes.filter((h): h is string => typeof h === "string")
    : [];
  const receipt = await buildReceipt(
    { kind, sourceId, revision, siteId, actorUserId: auth.userId, payload, attachmentHashes: attachments },
    key,
    now
  );
  const requestId = rid(req);
  await env.DB.batch([
    stmt(
      env,
      `INSERT INTO receipts (id, org_id, kind, source_id, revision, site_id, actor_user_id, payload, payload_hash, totals, attachment_hashes, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      receipt.id,
      auth.orgId,
      receipt.kind,
      receipt.sourceId,
      receipt.revision,
      receipt.siteId,
      receipt.actorUserId,
      JSON.stringify(receipt.payload),
      receipt.payloadHash,
      JSON.stringify(receipt.totals),
      JSON.stringify(receipt.attachmentHashes),
      receipt.signature,
      receipt.createdAt
    ),
    auditStatement(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "receipt.create",
        entityType: "receipt",
        entityId: receipt.id,
        siteId,
        requestId,
        detail: { kind, sourceId, revision, payloadHash: receipt.payloadHash },
      },
      now
    ),
  ]);
  return json(201, { ok: true, receipt });
}

async function handleListReceipts(env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read receipts.");
  const rows = await all<ReceiptDbRow>(
    env,
    `SELECT * FROM receipts WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`,
    auth.orgId
  );
  return ok({
    receipts: rows.filter((r) => canSeeReceipt(auth, { siteId: r.site_id, actorUserId: r.actor_user_id })).map((r) => {
      const rec = receiptFromDb(r);
      return {
        id: rec.id,
        kind: rec.kind,
        sourceId: rec.sourceId,
        revision: rec.revision,
        siteId: rec.siteId,
        actorUserId: rec.actorUserId,
        payloadHash: rec.payloadHash,
        totals: rec.totals,
        createdAt: rec.createdAt,
      };
    }),
  });
}

async function handleGetReceipt(env: Env, auth: Auth, id: string): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read receipts.");
  const row = await one<ReceiptDbRow>(env, `SELECT * FROM receipts WHERE org_id = ? AND id = ?`, auth.orgId, id);
  if (!row) return fail(404, "not_found", "Receipt not found.");
  const rec = receiptFromDb(row);
  if (!canSeeReceipt(auth, rec)) return fail(403, "forbidden_site", "That receipt is outside your scope.");
  const { orgId: _orgId, ...receipt } = rec;
  return ok({ receipt });
}

async function handleVerifyReceipt(req: Request, env: Env, auth: Auth, id: string, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "receipt_verify");
  if (denied) return fail(403, denied, "Not allowed to verify receipts.");
  const row = await one<ReceiptDbRow>(env, `SELECT * FROM receipts WHERE org_id = ? AND id = ?`, auth.orgId, id);
  if (!row) return fail(404, "not_found", "Receipt not found.");
  const rec = receiptFromDb(row);
  if (!canSeeReceipt(auth, rec)) return fail(403, "forbidden_site", "That receipt is outside your scope.");
  let key: string;
  try {
    key = config(env, "AUDIT_KEY");
  } catch {
    return fail(500, "not_configured", "AUDIT_KEY is not configured.");
  }
  const res = await verifyReceipt(rec, key);
  if (!res.ok) {
    await audit(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "receipt.verify_failed",
        entityType: "receipt",
        entityId: rec.id,
        siteId: rec.siteId,
        requestId: rid(req),
        detail: { reason: res.reason },
      },
      now
    );
    return json(422, {
      ok: false,
      verified: false,
      error: { code: res.reason, message: "Receipt does not match its stored payload." },
    });
  }
  return ok({ verified: true, payloadHash: res.payloadHash, receiptId: rec.id });
}

/* ---- report ingest + photo storage (G29) -------------------------------- */

const REPORT_PAYLOAD_MAX = 600_000;
const PHOTO_MAX_BYTES = 1_500_000;
const PHOTO_MAX_COUNT = 20;
const PHOTO_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

interface ReportDbRow {
  org_id: string;
  id: string;
  site_id: string;
  date: string;
  shift: string;
  project: string;
  site: string;
  status: string;
  revision: number;
  recorded_by: string;
  recorded_at: number;
  updated_at: number;
  submitted_by: string;
  received_at: number;
  payload: string;
  payload_hash: string;
  photo_count?: number;
}

interface ReportPhotoDbRow {
  id: string;
  report_id: string;
  site_id: string;
  mime: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  description: string;
  taken_at: number;
  uploaded_at: number;
  data?: Uint8Array | ArrayBuffer | number[];
}

const REPORT_SELECT = `SELECT r.*, (SELECT COUNT(*) FROM report_photos p WHERE p.org_id = r.org_id AND p.report_id = r.id) AS photo_count FROM reports r`;

function reportFromDb(r: ReportDbRow) {
  let payload: unknown = null;
  try {
    payload = JSON.parse(r.payload);
  } catch {
    payload = null;
  }
  return {
    id: r.id,
    siteId: r.site_id,
    date: r.date,
    shift: r.shift,
    project: r.project,
    site: r.site,
    status: r.status === "draft" ? ("draft" as const) : ("submitted" as const),
    revision: r.revision,
    recordedBy: r.recorded_by,
    recordedAt: r.recorded_at,
    updatedAt: r.updated_at,
    submittedBy: r.submitted_by,
    receivedAt: r.received_at,
    payload,
    payloadHash: r.payload_hash,
    photoCount: Number(r.photo_count ?? 0),
  };
}

function photoMetaFromDb(p: ReportPhotoDbRow) {
  return {
    id: p.id,
    reportId: p.report_id,
    siteId: p.site_id,
    mime: p.mime,
    bytes: p.bytes,
    sha256: p.sha256,
    width: p.width,
    height: p.height,
    description: p.description,
    takenAt: p.taken_at,
    uploadedAt: p.uploaded_at,
  };
}

function decodeBase64(input: string): Uint8Array | null {
  const raw = input.replace(/^data:[^;,]+;base64,/, "").replace(/\s+/g, "");
  if (!raw || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  try {
    const bin = atob(raw);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function handleSubmitReport(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "sync_push");
  if (denied) return fail(403, denied, "Not allowed to submit diaries.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const body = await readJson<{
    id?: unknown;
    siteId?: unknown;
    date?: unknown;
    shift?: unknown;
    project?: unknown;
    site?: unknown;
    status?: unknown;
    recordedBy?: unknown;
    recordedAt?: unknown;
    updatedAt?: unknown;
    payload?: unknown;
    photos?: unknown;
  }>(req);
  if (!body || typeof body !== "object") return fail(400, "invalid_shape", "JSON body required.");
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || id.length > 128) return fail(400, "invalid_shape", "A report id is required.");
  const siteId = typeof body.siteId === "string" ? body.siteId.trim() : "";
  if (!siteId) return fail(400, "site_required", "A report needs a siteId.");
  const date = typeof body.date === "string" ? body.date.trim() : "";
  if (!DATE_RE.test(date)) return fail(400, "invalid_date", "date must be YYYY-MM-DD.");
  const bad = checkSite(auth.scope, "sync_push", siteId);
  if (bad) return fail(403, bad, "That site is outside your scope.");
  const siteRow = await one<LocationRow>(
    env,
    `SELECT * FROM stock_locations WHERE org_id = ? AND id = ?`,
    auth.orgId,
    siteId
  );
  if (!siteRow) return fail(400, "unknown_site", "That site does not exist in the register.");
  const status = body.status === "draft" ? "draft" : "submitted";
  const payload = body.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return fail(400, "invalid_shape", "payload must be an object.");
  }
  const payloadText = JSON.stringify(payload);
  if (payloadText.length > REPORT_PAYLOAD_MAX) {
    return fail(413, "payload_too_large", "Report payload is too large.");
  }
  const payloadHash = await sha256Hex(payloadText);

  const rawPhotos = body.photos === undefined ? [] : body.photos;
  if (!Array.isArray(rawPhotos)) return fail(400, "invalid_shape", "photos must be an array.");
  if (rawPhotos.length > PHOTO_MAX_COUNT) {
    return fail(413, "too_many_photos", `Send at most ${PHOTO_MAX_COUNT} photos.`);
  }
  const photos: {
    id: string;
    mime: string;
    data: Uint8Array;
    sha256: string;
    width: number;
    height: number;
    description: string;
    takenAt: number;
  }[] = [];
  for (const raw of rawPhotos) {
    const p = raw as Record<string, unknown> | null;
    if (!p || typeof p.id !== "string" || !p.id.trim()) {
      return fail(400, "invalid_photo", "Every photo needs an id.");
    }
    const mime = typeof p.mime === "string" ? p.mime.toLowerCase() : "";
    if (!PHOTO_MIME.has(mime)) return fail(400, "invalid_photo", "Photos must be JPEG, PNG or WebP.");
    if (typeof p.dataBase64 !== "string") return fail(400, "invalid_photo", "Every photo needs dataBase64.");
    const data = decodeBase64(p.dataBase64);
    if (!data || data.length === 0) return fail(400, "invalid_photo", "Photo data is not valid base64.");
    if (data.length > PHOTO_MAX_BYTES) return fail(413, "photo_too_large", "A photo is larger than 1.5 MB.");
    photos.push({
      id: p.id.trim(),
      mime,
      data,
      sha256: await sha256BytesHex(data),
      width: Number.isFinite(Number(p.width)) ? Math.max(0, Math.round(Number(p.width))) : 0,
      height: Number.isFinite(Number(p.height)) ? Math.max(0, Math.round(Number(p.height))) : 0,
      description: typeof p.description === "string" ? p.description.slice(0, 500) : "",
      takenAt: Number.isFinite(Number(p.takenAt)) ? Math.max(0, Math.round(Number(p.takenAt))) : 0,
    });
  }
  const photoSig = photos
    .map((p) => `${p.id}:${p.sha256}`)
    .sort()
    .join("|");

  const existing = await one<ReportDbRow>(
    env,
    `SELECT * FROM reports WHERE org_id = ? AND id = ?`,
    auth.orgId,
    id
  );
  if (existing && existing.site_id !== siteId) {
    return fail(409, "site_mismatch", "That report id belongs to another site.");
  }
  if (existing) {
    const existingPhotos = await all<{ id: string; sha256: string }>(
      env,
      `SELECT id, sha256 FROM report_photos WHERE org_id = ? AND report_id = ?`,
      auth.orgId,
      id
    );
    const existingSig = existingPhotos
      .map((p) => `${p.id}:${p.sha256}`)
      .sort()
      .join("|");
    if (existing.payload_hash === payloadHash && existing.status === status && existingSig === photoSig) {
      const dup = await one<ReportDbRow>(env, `${REPORT_SELECT} WHERE r.org_id = ? AND r.id = ?`, auth.orgId, id);
      return ok({ report: reportFromDb(dup ?? existing), duplicate: true });
    }
  }
  const revision = existing ? existing.revision + 1 : 1;
  const updatedAtRaw = Number(body.updatedAt);
  const updatedAt = Number.isFinite(updatedAtRaw) && updatedAtRaw > 0 ? Math.round(updatedAtRaw) : now;
  const recordedAtRaw = Number(body.recordedAt);
  const recordedAt = Number.isFinite(recordedAtRaw) && recordedAtRaw > 0 ? Math.round(recordedAtRaw) : 0;
  const shift = body.shift === "night" ? "night" : "day";
  const project = typeof body.project === "string" ? body.project.trim().slice(0, 200) : "";
  const siteName = typeof body.site === "string" ? body.site.trim().slice(0, 200) : "";
  const recordedBy = typeof body.recordedBy === "string" ? body.recordedBy.trim().slice(0, 120) : "";

  const statements: D1Statement[] = [
    stmt(
      env,
      `INSERT INTO reports (org_id, id, site_id, date, shift, project, site, status, revision, recorded_by, recorded_at, updated_at, submitted_by, received_at, payload, payload_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, id) DO UPDATE SET
         date = excluded.date, shift = excluded.shift, project = excluded.project, site = excluded.site,
         status = excluded.status, revision = excluded.revision, recorded_by = excluded.recorded_by,
         recorded_at = excluded.recorded_at, updated_at = excluded.updated_at, submitted_by = excluded.submitted_by,
         received_at = excluded.received_at, payload = excluded.payload, payload_hash = excluded.payload_hash`,
      auth.orgId,
      id,
      siteId,
      date,
      shift,
      project,
      siteName,
      status,
      revision,
      recordedBy,
      recordedAt,
      updatedAt,
      auth.userId,
      now,
      payloadText,
      payloadHash
    ),
    ...photos.map((p) =>
      stmt(
        env,
        `INSERT INTO report_photos (org_id, id, report_id, site_id, mime, bytes, sha256, width, height, description, taken_at, uploaded_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, id) DO UPDATE SET
           description = excluded.description, taken_at = excluded.taken_at, width = excluded.width,
           height = excluded.height, bytes = excluded.bytes, sha256 = excluded.sha256, mime = excluded.mime,
           uploaded_at = excluded.uploaded_at, data = excluded.data
         WHERE report_photos.report_id = excluded.report_id`,
        auth.orgId,
        p.id,
        id,
        siteId,
        p.mime,
        p.data.length,
        p.sha256,
        p.width,
        p.height,
        p.description,
        p.takenAt,
        now,
        p.data
      )
    ),
    auditStatement(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "report.submit",
        entityType: "report",
        entityId: id,
        siteId,
        requestId: rid(req),
        detail: { date, status, revision, photoCount: photos.length, payloadHash },
      },
      now
    ),
  ];
  await env.DB.batch(statements);
  const saved = await one<ReportDbRow>(env, `${REPORT_SELECT} WHERE r.org_id = ? AND r.id = ?`, auth.orgId, id);
  return json(201, { ok: true, report: reportFromDb(saved!) });
}

async function handleListReports(req: Request, env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read diaries.");
  const url = new URL(req.url);
  const siteId = url.searchParams.get("siteId");
  if (siteId) {
    const bad = checkSite(auth.scope, "read", siteId);
    if (bad) return fail(403, bad, "That site is outside your scope.");
  }
  const allowed = allowedSites(auth);
  const since = Math.max(0, Number(url.searchParams.get("since") ?? 0) || 0);
  const limitRaw = Number(url.searchParams.get("limit") ?? 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 100;
  const clause = siteId
    ? "r.site_id = ?"
    : allowed === null
      ? "1 = 1"
      : allowed.length === 0
        ? "0 = 1"
        : `r.site_id IN (${allowed.map(() => "?").join(",")})`;
  const scopeArgs: unknown[] = siteId ? [siteId] : allowed ?? [];
  const rows = await all<ReportDbRow>(
    env,
    `${REPORT_SELECT} WHERE r.org_id = ? AND r.received_at > ? AND ${clause} ORDER BY r.received_at, r.id LIMIT ?`,
    auth.orgId,
    since,
    ...scopeArgs,
    limit
  );
  return ok({ serverTime: nowMs(), since, reports: rows.map(reportFromDb) });
}

async function handleGetReport(env: Env, auth: Auth, id: string): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read diaries.");
  const row = await one<ReportDbRow>(env, `${REPORT_SELECT} WHERE r.org_id = ? AND r.id = ?`, auth.orgId, id);
  if (!row) return fail(404, "not_found", "Report not found.");
  if (!canSeeSite(auth.scope, row.site_id)) {
    return fail(403, "forbidden_site", "That report is outside your scope.");
  }
  const photos = await all<ReportPhotoDbRow>(
    env,
    `SELECT id, report_id, site_id, mime, bytes, sha256, width, height, description, taken_at, uploaded_at
     FROM report_photos WHERE org_id = ? AND report_id = ? ORDER BY uploaded_at, id`,
    auth.orgId,
    id
  );
  return ok({ report: reportFromDb(row), photos: photos.map(photoMetaFromDb) });
}

async function handleGetReportPhoto(env: Env, auth: Auth, reportId: string, photoId: string): Promise<Response> {
  const denied = checkAction(auth.scope, "read");
  if (denied) return fail(403, denied, "Not allowed to read diary photos.");
  const photo = await one<ReportPhotoDbRow>(
    env,
    `SELECT id, report_id, site_id, mime, bytes, sha256, description, taken_at, uploaded_at, data
     FROM report_photos WHERE org_id = ? AND report_id = ? AND id = ?`,
    auth.orgId,
    reportId,
    photoId
  );
  if (!photo || photo.data === undefined) return fail(404, "not_found", "Photo not found.");
  if (!canSeeSite(auth.scope, photo.site_id)) {
    return fail(403, "forbidden_site", "That photo is outside your scope.");
  }
  const raw = photo.data;
  const bytes =
    raw instanceof Uint8Array
      ? raw
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : new Uint8Array(raw as number[]);
  const buf = new ArrayBuffer(bytes.length);
  new Uint8Array(buf).set(bytes);
  return new Response(buf, {
    status: 200,
    headers: {
      "content-type": photo.mime,
      "content-length": String(photo.bytes),
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

async function handleListMemberships(env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "revoke");
  if (denied) return fail(403, denied, "Only an owner can list members.");
  const rows = await all<{
    id: string;
    user_id: string;
    role: Role;
    all_sites: number;
    status: string;
    created_at: number;
    revoked_at: number | null;
    display_name: string;
    email_hint: string | null;
    devices: number;
    last_seen_at: number | null;
  }>(
    env,
    `SELECT m.id, m.user_id, m.role, m.all_sites, m.status, m.created_at, m.revoked_at,
            u.display_name, u.email_hint,
            (SELECT COUNT(*) FROM devices d WHERE d.user_id = m.user_id AND d.org_id = m.org_id AND d.revoked_at IS NULL) AS devices,
            (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.user_id = m.user_id AND s.org_id = m.org_id) AS last_seen_at
     FROM memberships m
     JOIN users u ON u.id = m.user_id AND u.org_id = m.org_id
     WHERE m.org_id = ? ORDER BY m.created_at ASC, m.id ASC`,
    auth.orgId
  );
  const siteRows = await all<{ membership_id: string; site_id: string }>(
    env,
    `SELECT ms.membership_id, ms.site_id FROM membership_sites ms
     JOIN memberships m ON m.id = ms.membership_id
     WHERE m.org_id = ? ORDER BY ms.site_id`,
    auth.orgId
  );
  const sitesBy = new Map<string, string[]>();
  for (const s of siteRows) {
    const arr = sitesBy.get(s.membership_id) ?? [];
    arr.push(s.site_id);
    sitesBy.set(s.membership_id, arr);
  }
  return ok({
    members: rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      displayName: r.display_name,
      emailHint: r.email_hint,
      role: r.role,
      allSites: r.role === "owner" || !!r.all_sites,
      siteIds: sitesBy.get(r.id) ?? [],
      status: r.status,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      devices: r.devices ?? 0,
      lastSeenAt: r.last_seen_at,
    })),
  });
}

async function handleListSites(env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "invite");
  if (denied) return fail(403, denied, "Only an owner can list sites.");
  const rows = await all<{ id: string; name: string; kind: string; active: number }>(
    env,
    `SELECT id, name, kind, active FROM stock_locations WHERE org_id = ? ORDER BY name`,
    auth.orgId
  );
  return ok({
    sites: rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, active: !!r.active })),
  });
}

async function handleAudit(req: Request, env: Env, auth: Auth): Promise<Response> {
  const denied = checkAction(auth.scope, "audit_read");
  if (denied) return fail(403, denied, "Only an owner can read the audit log.");
  const url = new URL(req.url);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 500);
  const rows = await all<Record<string, unknown>>(
    env,
    `SELECT id, actor_user_id, actor_kind, action, entity_type, entity_id, site_id, request_id, created_at, detail
     FROM audit_log WHERE org_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    auth.orgId,
    limit
  );
  return ok({
    audit: rows.map((r) => ({
      id: r.id,
      actorUserId: r.actor_user_id,
      actorKind: r.actor_kind,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      siteId: r.site_id,
      requestId: r.request_id,
      createdAt: r.created_at,
      detail: JSON.parse(String(r.detail || "{}")),
    })),
  });
}

async function handleRebuild(req: Request, env: Env, auth: Auth, now: number): Promise<Response> {
  const denied = checkAction(auth.scope, "rebuild");
  if (denied) return fail(403, denied, "Only an owner can rebuild balances.");
  if (!originAllowed(req, auth.kind === "device")) return fail(403, "bad_origin", "Cross-origin write refused.");
  const movements = await all<MovementDbRow>(
    env,
    `SELECT * FROM stock_movements WHERE org_id = ? ORDER BY created_at, id`,
    auth.orgId
  );
  const projected = projectBalances(movements.map(movementFromDb));
  const live = await all<BalanceDbRow>(
    env,
    `SELECT item_id, location_id, on_hand, movement_seq, last_movement_at FROM stock_balances WHERE org_id = ?`,
    auth.orgId
  );
  const liveMap = new Map(live.map((b) => [pairKey(b.item_id, b.location_id), b]));
  const mismatches: { itemId: string; locationId: string; live: number; rebuilt: number }[] = [];
  const keys = new Set([...projected.keys(), ...liveMap.keys()]);
  for (const key of keys) {
    const p = projected.get(key);
    const l = liveMap.get(key);
    const liveQty = l?.on_hand ?? 0;
    const rebuiltQty = p?.onHand ?? 0;
    if (roundQty(liveQty) !== roundQty(rebuiltQty) || (l?.movement_seq ?? 0) !== (p?.movementSeq ?? 0)) {
      const [itemId, locationId] = key.split("|");
      mismatches.push({ itemId: itemId!, locationId: locationId!, live: liveQty, rebuilt: rebuiltQty });
    }
  }
  const statements: D1Statement[] = [];
  for (const b of projected.values()) statements.push(balanceUpsertStatement(env, auth.orgId, b));
  statements.push(
    auditStatement(
      env,
      {
        orgId: auth.orgId,
        actorUserId: auth.userId,
        actorKind: auth.kind,
        action: "balances.rebuild",
        entityType: "org",
        entityId: auth.orgId,
        requestId: rid(req),
        detail: { rows: projected.size, mismatches: mismatches.length },
      },
      now
    )
  );
  await env.DB.batch(statements);
  return ok({ rows: Array.from(projected.values()), mismatches });
}

/* ---- router ------------------------------------------------------------- */

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method.toUpperCase();
  const now = nowMs();

  if (!path.startsWith("/api/")) {
    return fail(404, "not_found", "Not an API route.");
  }
  try {
    if (method === "GET" && path === "/api/health") return await handleHealth(env);
    if (method === "POST" && path === "/api/admin/bootstrap") return await handleBootstrap(req, env, now);
    if (method === "POST" && path === "/api/auth/redeem") return await handleRedeem(req, env, now);

    // Everything below requires a session cookie or device credential.
    const authed = await authenticate(req, env, now);
    if ("response" in authed) return authed.response;
    const auth = authed.auth;

    if (method === "GET" && path === "/api/me") return await handleMe(env, auth);
    if (method === "POST" && path === "/api/auth/logout") return await handleLogout(req, env, auth, now);

    if (method === "GET" && path === "/api/sync/pull") return await handlePull(req, env, auth);
    if (method === "POST" && path === "/api/sync/push") return await handlePush(req, env, auth, now);

    if (method === "GET" && path === "/api/register/balances") return await handleBalances(req, env, auth);
    if (method === "GET" && path === "/api/register/movements") return await handleMovements(req, env, auth);
    if (method === "GET" && path === "/api/manager/exceptions") return await handleExceptions(req, env, auth);
    if (method === "GET" && path === "/api/manager/export") return await handleExport(req, env, auth, now);

    if (method === "POST" && path === "/api/reports") return await handleSubmitReport(req, env, auth, now);
    if (method === "GET" && path === "/api/reports") return await handleListReports(req, env, auth);
    const reportMatch = /^\/api\/reports\/([^/]+)(?:\/photos\/([^/]+))?$/.exec(path);
    if (method === "GET" && reportMatch) {
      const reportId = decodeURIComponent(reportMatch[1]!);
      if (reportMatch[2]) return await handleGetReportPhoto(env, auth, reportId, decodeURIComponent(reportMatch[2]));
      return await handleGetReport(env, auth, reportId);
    }

    if (method === "POST" && path === "/api/receipts") return await handleCreateReceipt(req, env, auth, now);
    if (method === "GET" && path === "/api/receipts") return await handleListReceipts(env, auth);
    const receiptMatch = /^\/api\/receipts\/([^/]+)(\/verify)?$/.exec(path);
    if (receiptMatch) {
      const id = decodeURIComponent(receiptMatch[1]!);
      if (method === "GET" && !receiptMatch[2]) return await handleGetReceipt(env, auth, id);
      if (method === "POST" && receiptMatch[2]) return await handleVerifyReceipt(req, env, auth, id, now);
    }

    if (method === "POST" && path === "/api/admin/invites") return await handleCreateInvite(req, env, auth, now);
    if (method === "GET" && path === "/api/admin/invites") return await handleListInvites(env, auth);
    const revokeInvite = /^\/api\/admin\/invites\/([^/]+)\/revoke$/.exec(path);
    if (method === "POST" && revokeInvite) {
      return await handleRevokeInvite(req, env, auth, decodeURIComponent(revokeInvite[1]!), now);
    }
    const revokeMember = /^\/api\/admin\/memberships\/([^/]+)\/revoke$/.exec(path);
    if (method === "POST" && revokeMember) {
      return await handleRevokeMembership(req, env, auth, decodeURIComponent(revokeMember[1]!), now);
    }
    if (method === "GET" && path === "/api/admin/memberships") return await handleListMemberships(env, auth);
    if (method === "GET" && path === "/api/admin/sites") return await handleListSites(env, auth);
    if (method === "GET" && path === "/api/admin/audit") return await handleAudit(req, env, auth);
    if (method === "POST" && path === "/api/admin/rebuild") return await handleRebuild(req, env, auth, now);

    return fail(404, "not_found", "Unknown API route.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("missing_config:")) {
      return fail(500, "not_configured", `Server secret ${message.split(":")[1]} is not configured.`);
    }
    return fail(500, "internal_error", "Unexpected server error.");
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return route(req, env);
  },
};
