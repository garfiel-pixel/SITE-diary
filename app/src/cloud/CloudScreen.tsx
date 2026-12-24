/* Sync & team (C1 + C2 client, gate G26) — sign in with a one-time invite
   code, push the register outbox, review a stale-count conflict, and (for
   managers/auditors) read the scoped exceptions queue and verify receipts.
   All network work goes through cloud/api.ts + cloud/outbox.ts; this screen
   only shows state and calls them. Every permission shown here is also
   enforced by the Worker. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../db";
import { goRegister, openAdmin, openVarianceReport } from "../lib/route";
import {
  RULE_LABEL,
  ROLE_LABEL,
  cloudExceptions,
  cloudLogout,
  cloudReceipts,
  cloudVerifyReceipt,
  isPaused,
  loadSession,
  redeemInvite,
  roleCan,
  saveSession,
  type CloudException,
  type CloudReceiptSummary,
  type CloudSession,
} from "./api";
import { EMPTY_SUMMARY, syncNow, type PushSummary } from "./outbox";

const card: React.CSSProperties = {
  background: "var(--surface)",
  border: "1px solid var(--rule)",
  borderRadius: 16,
  padding: 14,
  marginBottom: 12,
};
const h3: React.CSSProperties = { fontSize: "1.05rem", fontWeight: 700, marginBottom: 6 };
const labelStyle: React.CSSProperties = { display: "block", fontSize: ".8rem", fontWeight: 700, marginBottom: 4 };
const inputStyle: React.CSSProperties = {
  width: "100%",
  minHeight: 56,
  padding: "10px 12px",
  borderRadius: 12,
  border: "1px solid var(--rule)",
  background: "var(--field)",
  color: "var(--text)",
  fontSize: "1rem",
};

function fmtWhen(ms: number | null): string {
  if (!ms) return "Never";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return new Date(ms).toISOString();
  }
}

const TOTAL_LABEL: Record<string, string> = {
  lines: "lines",
  varianceLines: "variance lines",
  absVariance: "abs variance",
  workforce: "workforce",
  hours: "hours",
  materials: "materials",
  photos: "photos",
};

/** Receipt totals in plain words: "lines 2 · variance lines 1". */
function totalsText(totals: Record<string, number>): string {
  return Object.entries(totals)
    .map(([k, v]) => `${TOTAL_LABEL[k] ?? k.replace(/([A-Z])/g, " $1").toLowerCase()} ${v}`)
    .join(" · ");
}

function scopeText(session: CloudSession): string {
  const u = session.user;
  if (u.allSites) return "All sites";
  if (u.siteIds.length === 0) return "No sites assigned";
  return `${u.siteIds.length} site${u.siteIds.length === 1 ? "" : "s"} assigned`;
}

export function CloudScreen() {
  const [session, setSession] = useState<CloudSession | null>(() => loadSession());
  const [online, setOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);
  const [paused, setPausedState] = useState(() => isPaused());
  const [code, setCode] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("");
  const [busy, setBusy] = useState<"redeem" | "sync" | "team" | "verify" | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<PushSummary>(EMPTY_SUMMARY);
  const [exceptions, setExceptions] = useState<CloudException[] | null>(null);
  const [receipts, setReceipts] = useState<CloudReceiptSummary[] | null>(null);
  const [verify, setVerify] = useState<Record<string, { ok: boolean; text: string }>>({});

  const pending = useLiveQuery(async () => {
    const [movements, counts] = await Promise.all([db.stockMovements.toArray(), db.stockCounts.toArray()]);
    return (
      movements.filter((m) => m.syncState === "pending").length +
      counts.filter((c) => c.syncState === "pending").length
    );
  }, [], 0);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  const canExceptions = !!session && roleCan(session.user.role, "exceptions");
  const canVerify = !!session && roleCan(session.user.role, "receipt_verify");
  const canPush = !!session && roleCan(session.user.role, "push");
  const canAdmin = !!session && roleCan(session.user.role, "invite");

  const pill = !session
    ? { text: "Not signed in", bg: "var(--field)", fg: "var(--text)" }
    : paused
      ? { text: "Paused — sign in again", bg: "var(--field)", fg: "var(--text)" }
      : !online
        ? { text: "Offline", bg: "var(--field)", fg: "var(--text)" }
        : { text: "Signed in", bg: "var(--accent)", fg: "var(--on-accent)" };

  const onRedeem = useCallback(async () => {
    const trimmed = code.trim();
    setError("");
    setMessage("");
    if (trimmed.length < 8) {
      setError("Enter the full invite code (SD-XXXX-XXXX-XXXX).");
      return;
    }
    setBusy("redeem");
    try {
      const res = await redeemInvite(trimmed, deviceLabel);
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setSession(res.data.session);
      setPausedState(false);
      setCode("");
      setDeviceLabel("");
      setSummary(EMPTY_SUMMARY);
      setExceptions(null);
      setReceipts(null);
      setMessage(`Signed in as ${res.data.session.user.displayName} · ${ROLE_LABEL[res.data.session.user.role]}.`);
    } finally {
      setBusy(null);
    }
  }, [code, deviceLabel]);

  const onSync = useCallback(async () => {
    if (!session) {
      setError("Sign in with an invite code first.");
      return;
    }
    setError("");
    setMessage("");
    setBusy("sync");
    try {
      const out = await syncNow(session);
      setSession(out.session);
      setSummary(out.push);
      setPausedState(isPaused());
      if (out.push.paused) {
        setError("Sync paused: this device's sign-in is no longer valid. Ask an owner for a new invite code.");
      } else if (out.push.offline) {
        setError("You are offline. Nothing was sent; your rows stay on this device.");
      } else {
        const parts: string[] = [];
        parts.push(`${out.push.pushed} row${out.push.pushed === 1 ? "" : "s"} sent`);
        if (out.push.duplicates > 0) parts.push(`${out.push.duplicates} already on the server`);
        if (out.push.rejected > 0) parts.push(`${out.push.rejected} rejected`);
        if (out.push.conflicts.length > 0) parts.push(`${out.push.conflicts.length} stale count${out.push.conflicts.length === 1 ? "" : "s"} to review`);
        if (out.pulled) {
          parts.push(`${out.pulled.balances} server balance${out.pulled.balances === 1 ? "" : "s"} checked`);
          if (out.pulled.added > 0) {
            parts.push(`${out.pulled.added} server row${out.pulled.added === 1 ? "" : "s"} merged`);
          }
          if (out.pulled.reports > 0) {
            parts.push(`${out.pulled.reports} team diar${out.pulled.reports === 1 ? "y" : "ies"} merged`);
          }
        }
        setMessage(`Synced — ${parts.join(" · ")}.`);
        if (out.push.error) setError(out.push.error);
      }
    } finally {
      setBusy(null);
    }
  }, [session]);

  const onSignOut = useCallback(async () => {
    if (!session) return;
    setBusy("redeem");
    try {
      await cloudLogout(session);
    } finally {
      saveSession(null);
      setSession(null);
      setExceptions(null);
      setReceipts(null);
      setSummary(EMPTY_SUMMARY);
      setVerify({});
      setMessage("Signed out on this device. Local rows are untouched.");
      setError("");
      setBusy(null);
    }
  }, [session]);

  const onRefreshTeam = useCallback(async () => {
    if (!session || !canExceptions) return;
    setError("");
    setBusy("team");
    try {
      const [ex, rc] = await Promise.all([cloudExceptions(session), cloudReceipts(session)]);
      if (!ex.ok) {
        setError(ex.message);
        return;
      }
      setExceptions(ex.data.exceptions);
      if (rc.ok) setReceipts(rc.data.receipts);
      else setError(rc.message);
    } finally {
      setBusy(null);
    }
  }, [session, canExceptions]);

  const onVerify = useCallback(
    async (id: string) => {
      if (!session) return;
      setBusy("verify");
      try {
        const res = await cloudVerifyReceipt(session, id);
        if (res.ok && res.data.verified) {
          setVerify((v) => ({ ...v, [id]: { ok: true, text: `Verified · ${res.data.payloadHash.slice(0, 12)}…` } }));
        } else {
          setVerify((v) => ({ ...v, [id]: { ok: false, text: res.ok ? "Not verified." : res.message } }));
        }
      } finally {
        setBusy(null);
      }
    },
    [session]
  );

  const conflictRows = useMemo(() => summary.conflicts, [summary]);

  return (
    <section
      aria-labelledby="cloud-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 12px 80px", color: "var(--text)" }}
      data-testid="cloud-screen"
    >
      <div className="flex items-center gap-3 mb-3">
        <button type="button" className="chip shrink-0" data-testid="cloud-back" onClick={goRegister}>
          ← Register
        </button>
        <h2 id="cloud-heading" tabIndex={-1} data-screen-heading className="font-display text-2xl" style={{ color: "var(--text)" }}>
          Sync &amp; team
        </h2>
      </div>

      {/* Status */}
      <div style={card}>
        <div className="flex items-center justify-between gap-2 mb-2">
          <h3 style={h3}>This device</h3>
          <span
            data-testid="cloud-status-pill"
            className="text-xs font-bold px-3 py-1 rounded-full"
            style={{ background: pill.bg, color: pill.fg, border: "1px solid var(--rule)" }}
          >
            {pill.text}
          </span>
        </div>
        {session ? (
          <>
            <p data-testid="cloud-user" className="font-semibold">
              {session.user.displayName} · {ROLE_LABEL[session.user.role]}
            </p>
            <p data-testid="cloud-scope" className="text-sm" style={{ color: "var(--muted)" }}>
              {scopeText(session)} · {canPush ? "can log movements" : canExceptions ? "read-only register, exceptions and receipts" : "read-only register"}
            </p>
            <p data-testid="cloud-last-sync" className="text-sm" style={{ color: "var(--muted)" }}>
              Last sync: {fmtWhen(session.lastSyncAt)}
            </p>
          </>
        ) : (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Not signed in. The diary and register work offline as before; signing in only lets this device send register rows to your team&apos;s server.
          </p>
        )}
        <p data-testid="cloud-pending" className="text-sm mt-1" style={{ color: "var(--muted)" }}>
          Waiting to send from this device: <b>{pending ?? 0}</b>
        </p>
        <div className="flex gap-2 flex-wrap mt-3">
          {session && canPush && (
            <button
              type="button"
              className="chip"
              data-testid="cloud-sync-now"
              disabled={busy !== null || !online}
              onClick={() => void onSync()}
              style={{ background: "var(--accent)", color: "var(--on-accent)", borderColor: "transparent" }}
            >
              {busy === "sync" ? "Syncing…" : "Sync now"}
            </button>
          )}
          {session && canAdmin && (
            <button type="button" className="chip" data-testid="cloud-admin" onClick={openAdmin}>
              Team &amp; admin
            </button>
          )}
          {session && (
            <button type="button" className="chip" data-testid="cloud-sign-out" disabled={busy !== null} onClick={() => void onSignOut()}>
              Sign out
            </button>
          )}
        </div>
      </div>

      {/* Invite code */}
      {!session && (
        <div style={card}>
          <h3 style={h3}>Join with an invite code</h3>
          <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
            An owner creates a one-time code (SD-XXXX-XXXX-XXXX) for your role and sites. Each code works once, on one device.
          </p>
          <label htmlFor="cloud-code" style={labelStyle}>
            Invite code
          </label>
          <input
            id="cloud-code"
            data-testid="cloud-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="SD-XXXX-XXXX-XXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            style={{ ...inputStyle, marginBottom: 10, letterSpacing: "0.04em" }}
          />
          <label htmlFor="cloud-device-label" style={labelStyle}>
            Device name (optional)
          </label>
          <input
            id="cloud-device-label"
            data-testid="cloud-device-label"
            value={deviceLabel}
            onChange={(e) => setDeviceLabel(e.target.value)}
            placeholder="e.g. Sam's phone"
            autoComplete="off"
            style={{ ...inputStyle, marginBottom: 12 }}
          />
          <button
            type="button"
            className="chip"
            data-testid="cloud-redeem"
            disabled={busy !== null}
            onClick={() => void onRedeem()}
            style={{ background: "var(--accent)", color: "var(--on-accent)", borderColor: "transparent" }}
          >
            {busy === "redeem" ? "Checking code…" : "Redeem code"}
          </button>
        </div>
      )}

      {message && (
        <p data-testid="cloud-message" role="status" className="mb-3 text-sm font-semibold" style={{ color: "var(--text)" }}>
          {message}
        </p>
      )}
      {error && (
        <p data-testid="cloud-error" role="alert" className="mb-3 text-sm font-semibold" style={{ color: "var(--text)", borderLeft: "4px solid var(--accent)", paddingLeft: 10 }}>
          {error}
        </p>
      )}

      {/* Stale count review */}
      {conflictRows.length > 0 && (
        <div style={card} data-testid="cloud-conflicts">
          <h3 style={h3}>Count needs a review</h3>
          <p className="text-sm mb-2" style={{ color: "var(--muted)" }}>
            The stock at this location changed while the count was open, so the server did not post it. Recount on this device or review the variance — nothing was overwritten.
          </p>
          <ul className="flex flex-col gap-2 mb-3">
            {conflictRows.map((c) => (
              <li key={c.clientId} data-testid={`cloud-conflict-${c.clientId}`} className="text-sm">
                <b>{c.itemId}</b> — the server is now at movement #{c.currentSeq}. This count stays on this device only.
              </li>
            ))}
          </ul>
          <button type="button" className="chip" data-testid="cloud-conflicts-review" onClick={openVarianceReport}>
            Open variance report
          </button>
        </div>
      )}

      {summary.rejected > 0 && (
        <div style={card} data-testid="cloud-rejected">
          <h3 style={h3}>Rows the server refused</h3>
          <ul className="flex flex-col gap-1">
            {summary.rejectedRows.slice(0, 8).map((r) => (
              <li key={`${r.kind}:${r.clientId}:${r.reason}`} className="text-sm">
                {r.kind} <b>{r.clientId || "(no id)"}</b> — {r.reason.replace(/_/g, " ")}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Team panel */}
      {session && canExceptions && (
        <div style={card} data-testid="cloud-team">
          <div className="flex items-center justify-between gap-2 mb-2">
            <h3 style={h3}>Exceptions &amp; receipts</h3>
            <button
              type="button"
              className="chip"
              data-testid="cloud-team-refresh"
              disabled={busy !== null || !online}
              onClick={() => void onRefreshTeam()}
            >
              {busy === "team" ? "Loading…" : exceptions === null ? "Load" : "Refresh"}
            </button>
          </div>
          {exceptions === null ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Load the site-scoped queue: out/low stock, count variance, backdated counts, unreceived transfers, missing diaries and stuck drafts.
            </p>
          ) : exceptions.length === 0 ? (
            <p data-testid="cloud-exceptions-empty" className="text-sm" style={{ color: "var(--muted)" }}>
              Nothing needs attention on your sites.
            </p>
          ) : (
            <ul data-testid="cloud-exceptions" className="flex flex-col gap-2 mb-4">
              {exceptions.map((e) => (
                <li key={e.id} data-testid={`cloud-exception-${e.rule}`} data-rule={e.rule} className="p-2 rounded-xl" style={{ background: "var(--field)", border: "1px solid var(--rule)" }}>
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full" style={{ background: "var(--accent)", color: "var(--on-accent)" }}>
                      {RULE_LABEL[e.rule]}
                    </span>
                    <span className="text-xs" style={{ color: "var(--muted)" }}>
                      {e.siteId}
                    </span>
                  </div>
                  <p className="text-sm">{e.message}</p>
                  <a href={e.href} className="text-sm font-semibold underline" style={{ color: "var(--text)" }}>
                    Open source
                  </a>
                </li>
              ))}
            </ul>
          )}

          <h3 style={{ ...h3, marginTop: 4 }}>Field receipts</h3>
          {receipts === null ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Signed snapshots of posted counts and submitted diaries appear here once the team creates them.
            </p>
          ) : receipts.length === 0 ? (
            <p data-testid="cloud-receipts-empty" className="text-sm" style={{ color: "var(--muted)" }}>
              No receipts for your sites yet.
            </p>
          ) : (
            <ul data-testid="cloud-receipts" className="flex flex-col gap-2">
              {receipts.map((r) => (
                <li key={r.id} data-testid="cloud-receipt" className="p-2 rounded-xl" style={{ background: "var(--field)", border: "1px solid var(--rule)" }}>
                  <p className="text-sm font-semibold">
                    {r.kind === "count" ? "Count receipt" : "Report receipt"} · revision {r.revision} · {r.siteId ?? "org-wide"}
                  </p>
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    {totalsText(r.totals)}
                  </p>
                  <p className="text-xs" style={{ color: "var(--muted)", wordBreak: "break-all" }}>
                    hash {r.payloadHash.slice(0, 16)}…
                  </p>
                  {canVerify && (
                    <button
                      type="button"
                      className="chip mt-1"
                      data-testid={`cloud-receipt-verify-${r.id}`}
                      disabled={busy !== null}
                      onClick={() => void onVerify(r.id)}
                    >
                      Verify receipt
                    </button>
                  )}
                  {verify[r.id] && (
                    <p
                      data-testid={`cloud-receipt-state-${r.id}`}
                      role="status"
                      className="text-sm font-semibold mt-1"
                      style={{ color: "var(--text)" }}
                    >
                      {verify[r.id]!.ok ? "✓ " : "✗ "}
                      {verify[r.id]!.text}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {session && !canExceptions && (
        <div style={card} data-testid="cloud-no-manager">
          <h3 style={h3}>Field access</h3>
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Your role ({ROLE_LABEL[session.user.role]}) logs movements and posts counts. The exceptions queue and receipts are for project managers, auditors and owners.
          </p>
        </div>
      )}

      <p className="text-xs" style={{ color: "var(--muted)" }}>
        Rows are queued on this device and sent with their own IDs, so retries never double-count. If your access is revoked, sync pauses on the next attempt and nothing is lost.
      </p>
    </section>
  );
}
