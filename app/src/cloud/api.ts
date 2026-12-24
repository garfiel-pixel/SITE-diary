/* Cloud sync client for the Site Diary Worker API (C1 + C2, gates GR1–GR5).
   Pure fetch wrapper + localStorage session store: no React, no Dexie.
   /api/auth/redeem returns a device credential once; every later call sends
   it as a Bearer token. A 401 sets the pause flag so the outbox stops until
   the next successful call or a fresh sign-in. */

export type CloudRole = "owner" | "pm" | "supervisor" | "auditor";

export interface CloudUser {
  id: string;
  displayName: string;
  role: CloudRole;
  allSites: boolean;
  siteIds: string[];
}

export interface CloudSession {
  /** "" = the PWA's own origin (the Worker serves both the app and /api/*). */
  baseUrl: string;
  credential: string;
  user: CloudUser;
  orgId: string;
  /** Pull cursor: last serverTime seen. */
  since: number;
  lastSyncAt: number | null;
}

export const CLOUD_STORE_KEY = "pavecon.cloud";
export const CLOUD_PAUSED_KEY = "pavecon.cloud.paused";

export const ROLE_LABEL: Record<CloudRole, string> = {
  owner: "Owner",
  pm: "Project manager",
  supervisor: "Supervisor",
  auditor: "Auditor / viewer",
};

export type CloudAction =
  | "push"
  | "exceptions"
  | "export"
  | "receipt_create"
  | "receipt_verify"
  | "audit"
  | "invite"
  | "revoke"
  | "rebuild";

/** Mirrors the server role matrix (worker/src/policy.ts) for showing or hiding
    buttons. The Worker still enforces every call. */
export function roleCan(role: CloudRole, action: CloudAction): boolean {
  switch (action) {
    case "push":
      return role === "owner" || role === "supervisor";
    case "exceptions":
    case "export":
      return role === "owner" || role === "pm" || role === "auditor";
    case "receipt_create":
      return role === "owner" || role === "supervisor";
    case "receipt_verify":
      return role === "owner" || role === "pm" || role === "auditor";
    case "audit":
    case "invite":
    case "revoke":
    case "rebuild":
      return role === "owner";
  }
}

export function loadSession(): CloudSession | null {
  try {
    const raw = globalThis.localStorage?.getItem(CLOUD_STORE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<CloudSession> | null;
    if (!s || typeof s.credential !== "string" || !s.credential) return null;
    const u = s.user;
    if (!u || typeof u.role !== "string" || typeof u.displayName !== "string") return null;
    return {
      baseUrl: typeof s.baseUrl === "string" ? s.baseUrl : "",
      credential: s.credential,
      user: {
        id: String(u.id ?? ""),
        displayName: u.displayName,
        role: u.role as CloudRole,
        allSites: !!u.allSites,
        siteIds: Array.isArray(u.siteIds) ? u.siteIds.filter((x): x is string => typeof x === "string") : [],
      },
      orgId: String(s.orgId ?? ""),
      since: Number(s.since) > 0 ? Number(s.since) : 0,
      lastSyncAt: typeof s.lastSyncAt === "number" ? s.lastSyncAt : null,
    };
  } catch {
    return null;
  }
}

export function saveSession(session: CloudSession | null): void {
  try {
    if (session) globalThis.localStorage?.setItem(CLOUD_STORE_KEY, JSON.stringify(session));
    else globalThis.localStorage?.removeItem(CLOUD_STORE_KEY);
  } catch {
    /* storage unavailable: the session lives for this tab only */
  }
}

export function isPaused(): boolean {
  try {
    return globalThis.localStorage?.getItem(CLOUD_PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setPaused(paused: boolean): void {
  try {
    if (paused) globalThis.localStorage?.setItem(CLOUD_PAUSED_KEY, "1");
    else globalThis.localStorage?.removeItem(CLOUD_PAUSED_KEY);
  } catch {
    /* ignore */
  }
}

export interface CloudConflict {
  clientId: string;
  itemId: string;
  currentSeq: number;
}

export interface CloudOk<T> {
  ok: true;
  status: number;
  data: T;
}
export interface CloudErr {
  ok: false;
  status: number;
  code: string;
  message: string;
  conflicts?: CloudConflict[];
  results?: PushResultRow[];
}
export type CloudResult<T> = CloudOk<T> | CloudErr;

export interface PushResultRow {
  kind: "item" | "location" | "level" | "movement" | "count";
  clientId: string;
  status: "stored" | "duplicate" | "rejected";
  reason?: string;
  id?: string;
}

export interface PushData {
  ok: true;
  results: PushResultRow[];
  balances: { itemId: string; locationId: string; onHand: number; movementSeq: number }[];
}

export interface PullData {
  serverTime: number;
  since: number;
  items: unknown[];
  locations: unknown[];
  levels: unknown[];
  balances: { itemId: string; locationId: string; onHand: number; movementSeq: number }[];
  movements: unknown[];
  counts: unknown[];
  /** Submitted diaries changed since the cursor (older servers omit this). */
  reports?: CloudReport[];
}

/* ---- report ingest (G29) ------------------------------------------------ */

export interface CloudReportPhotoInput {
  id: string;
  mime: string;
  dataBase64: string;
  description?: string;
  takenAt?: number;
  width?: number;
  height?: number;
}

export interface CloudReportInput {
  id: string;
  siteId: string;
  date: string;
  shift: string;
  project: string;
  site: string;
  status: "draft" | "submitted";
  recordedBy: string;
  recordedAt: number | null;
  updatedAt: number;
  payload: Record<string, unknown>;
  photos?: CloudReportPhotoInput[];
}

export interface CloudReport {
  id: string;
  siteId: string;
  date: string;
  shift: string;
  project: string;
  site: string;
  status: "draft" | "submitted";
  revision: number;
  recordedBy: string;
  recordedAt: number;
  updatedAt: number;
  submittedBy: string;
  receivedAt: number;
  payload: Record<string, unknown>;
  payloadHash: string;
  photoCount: number;
}

export interface CloudReportPhoto {
  id: string;
  reportId: string;
  siteId: string;
  mime: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  description: string;
  takenAt: number;
  uploadedAt: number;
}

export interface CloudException {
  id: string;
  rule:
    | "out"
    | "low"
    | "variance"
    | "backdated_count"
    | "unreceived_transfer"
    | "missing_diary"
    | "stuck_draft";
  siteId: string;
  entityType: string;
  entityId: string;
  message: string;
  href: string;
}

export interface CloudReceiptSummary {
  id: string;
  kind: "count" | "report";
  sourceId: string;
  revision: number;
  siteId: string | null;
  payloadHash: string;
  totals: Record<string, number>;
  createdAt: number;
}

export interface CloudExceptionRules {
  varianceThreshold: number;
  backdateDays: number;
  unreceivedHours: number;
  missingDiaryDays: number;
  draftHours: number;
}

export const RULE_LABEL: Record<CloudException["rule"], string> = {
  out: "Out of stock",
  low: "Low stock",
  variance: "Count variance",
  backdated_count: "Backdated count",
  unreceived_transfer: "Unreceived transfer",
  missing_diary: "Missing diary",
  stuck_draft: "Stuck draft",
};

/* ---- owner admin (G27) -------------------------------------------------- */

export interface CloudInvite {
  id: string;
  role: CloudRole;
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

export interface CloudInviteInput {
  role: CloudRole;
  allSites?: boolean;
  siteIds?: string[];
  displayName?: string;
  emailHint?: string;
  expiresInHours?: number;
  reason?: string;
}

export interface CloudMember {
  id: string;
  userId: string;
  displayName: string;
  emailHint: string | null;
  role: CloudRole;
  allSites: boolean;
  siteIds: string[];
  status: "active" | "revoked";
  createdAt: number;
  revokedAt: number | null;
  devices: number;
  lastSeenAt: number | null;
}

export interface CloudSite {
  id: string;
  name: string;
  kind: string;
  active: boolean;
}

export interface CloudAuditRow {
  id: string;
  actorUserId: string | null;
  actorKind: string;
  action: string;
  entityType: string;
  entityId: string;
  siteId: string | null;
  requestId: string;
  createdAt: number;
  detail: Record<string, unknown>;
}

export interface CloudRebuildResult {
  rows: { itemId: string; locationId: string; onHand: number; movementSeq: number }[];
  mismatches: { itemId: string; locationId: string; live: number; rebuilt: number }[];
}

/** How an invite row reads in the owner list. */
export function inviteStatus(
  inv: Pick<CloudInvite, "redeemedAt" | "revokedAt" | "expiresAt">,
  now: number = Date.now()
): "active" | "used" | "revoked" | "expired" {
  if (inv.revokedAt) return "revoked";
  if (inv.redeemedAt) return "used";
  if (now > inv.expiresAt) return "expired";
  return "active";
}

async function parseJson(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function cloudFetch<T>(
  method: string,
  path: string,
  opts: { session?: CloudSession | null; body?: unknown; fetchImpl?: typeof fetch } = {}
): Promise<CloudResult<T>> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.session?.baseUrl ?? "";
  const headers: Record<string, string> = {};
  if (opts.session?.credential) headers.authorization = `Bearer ${opts.session.credential}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await doFetch(base + path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin",
    });
  } catch {
    return {
      ok: false,
      status: 0,
      code: "offline",
      message: "No connection. Your rows stay on this device until you are back online.",
    };
  }
  const data = await parseJson(res);
  if (res.ok && data && data.ok !== false) {
    if (opts.session) setPaused(false);
    return { ok: true, status: res.status, data: data as T };
  }
  const err = (data && data.error) || {};
  const code = typeof err.code === "string" ? err.code : `http_${res.status}`;
  const message = typeof err.message === "string" ? err.message : "The server refused the request.";
  if (res.status === 401 && opts.session) setPaused(true);
  return {
    ok: false,
    status: res.status,
    code,
    message,
    conflicts: Array.isArray(err.conflicts) ? (err.conflicts as CloudConflict[]) : undefined,
    results: Array.isArray(data?.results) ? (data.results as PushResultRow[]) : undefined,
  };
}

/** Redeem a one-time invite code on this device (same-origin Worker). */
export async function redeemInvite(
  code: string,
  deviceLabel: string,
  fetchImpl?: typeof fetch
): Promise<CloudResult<{ session: CloudSession; deviceId: string }>> {
  const res = await cloudFetch<any>("POST", "/api/auth/redeem", {
    body: { code: code.trim().toUpperCase(), deviceLabel: deviceLabel.trim() || "Field device" },
    fetchImpl,
  });
  if (!res.ok) return res;
  const d = res.data;
  if (!d?.deviceCredential || !d?.user || typeof d.user.role !== "string") {
    return { ok: false, status: 502, code: "bad_response", message: "The server did not return a device credential." };
  }
  const session: CloudSession = {
    baseUrl: "",
    credential: String(d.deviceCredential),
    user: {
      id: String(d.user.id ?? ""),
      displayName: String(d.user.displayName ?? "Team member"),
      role: d.user.role as CloudRole,
      allSites: !!d.user.allSites,
      siteIds: Array.isArray(d.user.siteIds) ? d.user.siteIds.filter((x: unknown): x is string => typeof x === "string") : [],
    },
    orgId: String(d.orgId ?? ""),
    since: 0,
    lastSyncAt: null,
  };
  setPaused(false);
  saveSession(session);
  return { ok: true, status: res.status, data: { session, deviceId: String(d.deviceId ?? "") } };
}

export const cloudMe = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<{ user: CloudUser; org: { id: string; name: string } | null }>("GET", "/api/me", { session, fetchImpl });

export const cloudPush = (session: CloudSession, body: unknown, fetchImpl?: typeof fetch) =>
  cloudFetch<PushData>("POST", "/api/sync/push", { session, body, fetchImpl });

export const cloudPull = (session: CloudSession, since: number, siteId?: string, fetchImpl?: typeof fetch) =>
  cloudFetch<PullData>(
    "GET",
    `/api/sync/pull?since=${encodeURIComponent(String(Math.max(0, since)))}${siteId ? `&siteId=${encodeURIComponent(siteId)}` : ""}`,
    { session, fetchImpl }
  );

export const cloudExceptions = (
  session: CloudSession,
  params: { siteId?: string; varianceThreshold?: number; backdateDays?: number; unreceivedHours?: number } = {},
  fetchImpl?: typeof fetch
) => {
  const q = new URLSearchParams();
  if (params.siteId) q.set("siteId", params.siteId);
  if (typeof params.varianceThreshold === "number") q.set("varianceThreshold", String(params.varianceThreshold));
  if (typeof params.backdateDays === "number") q.set("backdateDays", String(params.backdateDays));
  if (typeof params.unreceivedHours === "number") q.set("unreceivedHours", String(params.unreceivedHours));
  const qs = q.toString();
  return cloudFetch<{ exceptions: CloudException[]; count: number; rules: CloudExceptionRules }>(
    "GET",
    `/api/manager/exceptions${qs ? `?${qs}` : ""}`,
    { session, fetchImpl }
  );
};

export const cloudReceipts = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<{ receipts: CloudReceiptSummary[] }>("GET", "/api/receipts", { session, fetchImpl });

export const cloudVerifyReceipt = (session: CloudSession, id: string, fetchImpl?: typeof fetch) =>
  cloudFetch<{ verified: boolean; payloadHash: string; receiptId: string }>(
    "POST",
    `/api/receipts/${encodeURIComponent(id)}/verify`,
    { session, fetchImpl }
  );

export const cloudLogout = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<{ ok: true }>("POST", "/api/auth/logout", { session, fetchImpl });

/* ---- report ingest calls (G29) ------------------------------------------ */

export const cloudSubmitReport = (
  session: CloudSession,
  input: CloudReportInput,
  fetchImpl?: typeof fetch
) =>
  cloudFetch<{ report: CloudReport; duplicate?: boolean }>("POST", "/api/reports", {
    session,
    body: input,
    fetchImpl,
  });

export const cloudReports = (
  session: CloudSession,
  params: { siteId?: string; since?: number; limit?: number } = {},
  fetchImpl?: typeof fetch
) => {
  const q = new URLSearchParams();
  if (params.siteId) q.set("siteId", params.siteId);
  if (typeof params.since === "number") q.set("since", String(params.since));
  if (typeof params.limit === "number") q.set("limit", String(params.limit));
  const qs = q.toString();
  return cloudFetch<{ serverTime: number; since: number; reports: CloudReport[] }>(
    "GET",
    `/api/reports${qs ? `?${qs}` : ""}`,
    { session, fetchImpl }
  );
};

export const cloudReport = (session: CloudSession, id: string, fetchImpl?: typeof fetch) =>
  cloudFetch<{ report: CloudReport; photos: CloudReportPhoto[] }>(
    "GET",
    `/api/reports/${encodeURIComponent(id)}`,
    { session, fetchImpl }
  );

export const cloudCreateReceipt = (
  session: CloudSession,
  body: {
    kind: "count" | "report";
    sourceId: string;
    revision?: number;
    siteId?: string;
    payload?: unknown;
    attachmentHashes?: string[];
  },
  fetchImpl?: typeof fetch
) =>
  cloudFetch<{ receipt: CloudReceiptSummary & { signature: string }; duplicate?: boolean }>(
    "POST",
    "/api/receipts",
    { session, body, fetchImpl }
  );

/* ---- owner admin calls -------------------------------------------------- */

export const cloudAdminInvites = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<{ invites: CloudInvite[] }>("GET", "/api/admin/invites", { session, fetchImpl });

export const cloudCreateInvite = (
  session: CloudSession,
  input: CloudInviteInput,
  fetchImpl?: typeof fetch
) =>
  cloudFetch<{ invite: CloudInvite; code: string }>("POST", "/api/admin/invites", {
    session,
    body: input,
    fetchImpl,
  });

export const cloudRevokeInvite = (session: CloudSession, id: string, fetchImpl?: typeof fetch) =>
  cloudFetch<{ id: string; revokedAt: number }>(
    "POST",
    `/api/admin/invites/${encodeURIComponent(id)}/revoke`,
    { session, fetchImpl }
  );

export const cloudAdminMembers = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<{ members: CloudMember[] }>("GET", "/api/admin/memberships", { session, fetchImpl });

export const cloudRevokeMembership = (session: CloudSession, id: string, fetchImpl?: typeof fetch) =>
  cloudFetch<{ id: string; revokedAt: number }>(
    "POST",
    `/api/admin/memberships/${encodeURIComponent(id)}/revoke`,
    { session, fetchImpl }
  );

export const cloudAdminSites = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<{ sites: CloudSite[] }>("GET", "/api/admin/sites", { session, fetchImpl });

export const cloudAdminAudit = (session: CloudSession, limit = 50, fetchImpl?: typeof fetch) =>
  cloudFetch<{ audit: CloudAuditRow[] }>(
    "GET",
    `/api/admin/audit?limit=${encodeURIComponent(String(limit))}`,
    { session, fetchImpl }
  );

export const cloudRebuild = (session: CloudSession, fetchImpl?: typeof fetch) =>
  cloudFetch<CloudRebuildResult>("POST", "/api/admin/rebuild", { session, fetchImpl });
