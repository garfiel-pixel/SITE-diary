/* Team & admin (C1 + C2 client, gate G27) — the owner's page.
   Generate one-time invite codes scoped by role and sites, see and revoke
   invites, see people and revoke access, read the audit log and rebuild
   balances. Every call goes through cloud/api.ts; the Worker enforces that
   only an owner can do any of this. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { openCloud } from "../lib/route";
import {
  ROLE_LABEL,
  cloudAdminAudit,
  cloudAdminInvites,
  cloudAdminMembers,
  cloudAdminSites,
  cloudCreateInvite,
  cloudRebuild,
  cloudRevokeInvite,
  cloudRevokeMembership,
  inviteStatus,
  loadSession,
  roleCan,
  type CloudAuditRow,
  type CloudInvite,
  type CloudMember,
  type CloudRole,
  type CloudSession,
  type CloudSite,
} from "./api";

const card: React.CSSProperties = {
  background: "var(--surface)",
  border: "1px solid var(--rule)",
  borderRadius: 16,
  padding: 14,
  marginBottom: 12,
};
const h3: React.CSSProperties = { fontSize: "1.05rem", fontWeight: 700, marginBottom: 6 };
const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: ".8rem",
  fontWeight: 700,
  marginBottom: 4,
};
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
const rowStyle: React.CSSProperties = {
  padding: "10px 12px",
  borderRadius: 12,
  background: "var(--field)",
  border: "1px solid var(--rule)",
};
const pill = (tone: "ok" | "muted" | "warn"): React.CSSProperties => ({
  display: "inline-block",
  fontSize: ".7rem",
  fontWeight: 700,
  padding: "2px 8px",
  borderRadius: 999,
  background: tone === "ok" ? "var(--accent)" : "var(--surface)",
  color: tone === "ok" ? "var(--on-accent)" : "var(--text)",
  border: "1px solid var(--rule)",
});

const ROLE_OPTIONS: { value: CloudRole; label: string }[] = [
  { value: "supervisor", label: "Supervisor — field: log movements, post counts" },
  { value: "pm", label: "Project manager — read, exceptions, export" },
  { value: "auditor", label: "Auditor — read-only, verify receipts" },
  { value: "owner", label: "Owner — full control, all sites" },
];

function fmtWhen(ms: number | null): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return new Date(ms).toISOString();
  }
}

function scopeText(inv: { allSites: boolean; siteIds: string[] }): string {
  if (inv.allSites) return "All sites";
  if (inv.siteIds.length === 0) return "No sites";
  return inv.siteIds.join(", ");
}

function inviteStateLabel(inv: CloudInvite, now: number): { text: string; tone: "ok" | "muted" | "warn" } {
  const st = inviteStatus(inv, now);
  if (st === "used") return { text: "Used", tone: "muted" };
  if (st === "revoked") return { text: "Revoked", tone: "muted" };
  if (st === "expired") return { text: "Expired", tone: "muted" };
  return { text: "Active", tone: "ok" };
}

export function AdminScreen() {
  const [session, setSession] = useState<CloudSession | null>(() => loadSession());
  const isOwner = !!session && roleCan(session.user.role, "invite");

  const [sites, setSites] = useState<CloudSite[]>([]);
  const [invites, setInvites] = useState<CloudInvite[] | null>(null);
  const [members, setMembers] = useState<CloudMember[] | null>(null);
  const [audit, setAudit] = useState<CloudAuditRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  // Invite form.
  const [role, setRole] = useState<CloudRole>("supervisor");
  const [scope, setScope] = useState<"all" | "sites">("sites");
  const [pickedSites, setPickedSites] = useState<string[]>([]);
  const [extraSites, setExtraSites] = useState("");
  const [allSitesConfirmed, setAllSitesConfirmed] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [emailHint, setEmailHint] = useState("");
  const [expiryHours, setExpiryHours] = useState("72");
  const [reason, setReason] = useState("");
  const [generated, setGenerated] = useState<{ code: string; invite: CloudInvite } | null>(null);
  const [copied, setCopied] = useState(false);
  const [rebuildConfirm, setRebuildConfirm] = useState(false);
  const [rebuildResult, setRebuildResult] = useState<string | null>(null);

  const allSites = role === "owner" ? true : scope === "all";
  const chosenSites = useMemo(() => {
    const extra = extraSites
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    return Array.from(new Set([...pickedSites, ...extra]));
  }, [pickedSites, extraSites]);

  const refresh = useCallback(async (s: CloudSession) => {
    setError("");
    setBusy("refresh");
    try {
      const [inv, mem, aud, st] = await Promise.all([
        cloudAdminInvites(s),
        cloudAdminMembers(s),
        cloudAdminAudit(s, 50),
        cloudAdminSites(s),
      ]);
      if (inv.ok) setInvites(inv.data.invites);
      else setError(inv.message);
      if (mem.ok) setMembers(mem.data.members);
      else setError(mem.message);
      if (aud.ok) setAudit(aud.data.audit);
      if (st.ok) setSites(st.data.sites);
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    const s = loadSession();
    setSession(s);
    if (s && roleCan(s.user.role, "invite")) void refresh(s);
  }, [refresh]);

  const toggleSite = (id: string) => {
    setPickedSites((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const onGenerate = useCallback(async () => {
    if (!session || !isOwner) return;
    setError("");
    setMessage("");
    setCopied(false);
    if (!allSites && chosenSites.length === 0) {
      setError("Pick at least one site, or choose All sites.");
      return;
    }
    if (allSites && !allSitesConfirmed) {
      setError("Tick the all-sites confirmation first.");
      return;
    }
    const hours = Math.min(Math.max(Number(expiryHours) || 72, 1), 720);
    setBusy("generate");
    try {
      const res = await cloudCreateInvite(session, {
        role,
        allSites: role === "owner" ? true : scope === "all",
        siteIds: allSites ? [] : chosenSites,
        displayName: displayName.trim() || undefined,
        emailHint: emailHint.trim() || undefined,
        expiresInHours: hours,
        reason: reason.trim(),
      });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setGenerated({ code: res.data.code, invite: res.data.invite });
      setInvites((prev) => [res.data.invite, ...(prev ?? [])]);
      setDisplayName("");
      setEmailHint("");
      setReason("");
      setPickedSites([]);
      setExtraSites("");
      setAllSitesConfirmed(false);
      setMessage("Code generated. Copy it now — it is shown once.");
      if (audit) {
        const aud = await cloudAdminAudit(session, 50);
        if (aud.ok) setAudit(aud.data.audit);
      }
    } finally {
      setBusy(null);
    }
  }, [
    session,
    isOwner,
    allSites,
    chosenSites,
    allSitesConfirmed,
    expiryHours,
    role,
    scope,
    displayName,
    emailHint,
    reason,
    audit,
  ]);

  const onCopyCode = useCallback(async () => {
    if (!generated) return;
    try {
      await navigator.clipboard.writeText(generated.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copy failed — select the code and copy it by hand.");
    }
  }, [generated]);

  const onRevokeInvite = useCallback(
    async (id: string) => {
      if (!session) return;
      setError("");
      setMessage("");
      setBusy(`invite:${id}`);
      try {
        const res = await cloudRevokeInvite(session, id);
        if (!res.ok) {
          setError(res.message);
          return;
        }
        setInvites((prev) =>
          (prev ?? []).map((i) => (i.id === id ? { ...i, revokedAt: res.data.revokedAt } : i))
        );
        setMessage("Invite revoked. That code can no longer be redeemed.");
      } finally {
        setBusy(null);
      }
    },
    [session]
  );

  const onRevokeMember = useCallback(
    async (id: string, name: string) => {
      if (!session) return;
      setError("");
      setMessage("");
      setBusy(`member:${id}`);
      try {
        const res = await cloudRevokeMembership(session, id);
        if (!res.ok) {
          setError(res.message);
          return;
        }
        setMembers((prev) =>
          (prev ?? []).map((m) =>
            m.id === id
              ? { ...m, status: "revoked" as const, revokedAt: res.data.revokedAt, devices: 0 }
              : m
          )
        );
        setMessage(`${name}'s access was revoked. Their devices stop on the next request.`);
      } finally {
        setBusy(null);
      }
    },
    [session]
  );

  const onRebuild = useCallback(async () => {
    if (!session) return;
    setError("");
    setBusy("rebuild");
    try {
      const res = await cloudRebuild(session);
      if (!res.ok) {
        setError(res.message);
        return;
      }
      const n = res.data.mismatches.length;
      setRebuildResult(
        `Checked ${res.data.rows.length} balance row${res.data.rows.length === 1 ? "" : "s"} · ${
          n === 0 ? "no drift found" : `${n} drifted row${n === 1 ? "" : "s"} repaired`
        }.`
      );
      setRebuildConfirm(false);
    } finally {
      setBusy(null);
    }
  }, [session]);

  if (!session) {
    return (
      <section
        aria-labelledby="admin-heading"
        className="max-w-3xl mx-auto"
        style={{ padding: "12px 12px 80px", color: "var(--text)" }}
        data-testid="admin-screen"
      >
        <div className="flex items-center gap-3 mb-3">
          <button type="button" className="chip shrink-0" data-testid="admin-back" onClick={openCloud}>
            ← Sync &amp; team
          </button>
          <h2
            id="admin-heading"
            tabIndex={-1}
            data-screen-heading
            className="font-display text-2xl"
            style={{ color: "var(--text)" }}
          >
            Team &amp; admin
          </h2>
        </div>
        <div style={card} data-testid="admin-needs-owner">
          <h3 style={h3}>Sign in as the owner</h3>
          <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
            The admin page uses the owner&apos;s signed-in device. Redeem the owner code on the Sync
            &amp; team screen first, then come back here.
          </p>
          <button
            type="button"
            className="chip"
            data-testid="admin-go-cloud"
            onClick={openCloud}
          >
            Open Sync &amp; team
          </button>
        </div>
      </section>
    );
  }

  if (!isOwner) {
    return (
      <section
        aria-labelledby="admin-heading"
        className="max-w-3xl mx-auto"
        style={{ padding: "12px 12px 80px", color: "var(--text)" }}
        data-testid="admin-screen"
      >
        <div className="flex items-center gap-3 mb-3">
          <button type="button" className="chip shrink-0" data-testid="admin-back" onClick={openCloud}>
            ← Sync &amp; team
          </button>
          <h2
            id="admin-heading"
            tabIndex={-1}
            data-screen-heading
            className="font-display text-2xl"
            style={{ color: "var(--text)" }}
          >
            Team &amp; admin
          </h2>
        </div>
        <div style={card} data-testid="admin-denied">
          <h3 style={h3}>Owners only</h3>
          <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
            You are signed in as {session.user.displayName} · {ROLE_LABEL[session.user.role]}. Invites,
            people and the audit log are for the owner. The Worker refuses these calls for every other
            role.
          </p>
          <button type="button" className="chip" data-testid="admin-denied-back" onClick={openCloud}>
            Back to Sync &amp; team
          </button>
        </div>
      </section>
    );
  }

  const now = Date.now();

  return (
    <section
      aria-labelledby="admin-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 12px 80px", color: "var(--text)" }}
      data-testid="admin-screen"
    >
      <div className="flex items-center gap-3 mb-1">
        <button type="button" className="chip shrink-0" data-testid="admin-back" onClick={openCloud}>
          ← Sync &amp; team
        </button>
        <h2
          id="admin-heading"
          tabIndex={-1}
          data-screen-heading
          className="font-display text-2xl"
          style={{ color: "var(--text)" }}
        >
          Team &amp; admin
        </h2>
      </div>
      <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
        Signed in as {session.user.displayName} · {ROLE_LABEL[session.user.role]} · all sites
      </p>

      {message && (
        <p
          data-testid="admin-message"
          role="status"
          className="mb-3 text-sm font-semibold"
          style={{ color: "var(--text)" }}
        >
          {message}
        </p>
      )}
      {error && (
        <p
          data-testid="admin-error"
          role="alert"
          className="mb-3 text-sm font-semibold"
          style={{ color: "var(--text)", borderLeft: "4px solid var(--accent)", paddingLeft: 10 }}
        >
          {error}
        </p>
      )}

      {/* ---- generate an invite ---- */}
      <div style={card} data-testid="admin-invite-form">
        <h3 style={h3}>Invite someone</h3>
        <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
          One code = one person, one device, one role and one set of sites. Hand the code over yourself;
          the app never sends email.
        </p>

        <label htmlFor="admin-name" style={labelStyle}>
          Who it&apos;s for
        </label>
        <input
          id="admin-name"
          data-testid="admin-name"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder="e.g. Sam — Site X"
          autoComplete="off"
          style={{ ...inputStyle, marginBottom: 10 }}
        />

        <label htmlFor="admin-role" style={labelStyle}>
          Role
        </label>
        <select
          id="admin-role"
          data-testid="admin-role"
          value={role}
          onChange={(e) => {
            setRole(e.target.value as CloudRole);
            setAllSitesConfirmed(false);
          }}
          style={{ ...inputStyle, marginBottom: 10 }}
        >
          {ROLE_OPTIONS.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>

        <fieldset style={{ border: 0, padding: 0, margin: "0 0 10px" }}>
          <legend style={labelStyle}>Sites this code can see</legend>
          <div className="flex gap-2 flex-wrap mb-2">
            <button
              type="button"
              className="chip"
              data-testid="admin-scope-sites"
              aria-pressed={!allSites && scope === "sites"}
              disabled={role === "owner"}
              onClick={() => {
                setScope("sites");
                setAllSitesConfirmed(false);
              }}
            >
              Chosen sites
            </button>
            <button
              type="button"
              className="chip"
              data-testid="admin-scope-all"
              aria-pressed={allSites}
              disabled={role === "owner"}
              onClick={() => setScope("all")}
            >
              All sites
            </button>
          </div>
          {allSites ? (
            <label
              className="flex items-start gap-2 text-sm"
              style={{
                ...rowStyle,
                minHeight: 56,
                display: "flex",
                alignItems: "center",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                data-testid="admin-allsites-confirm"
                checked={allSitesConfirmed}
                onChange={(e) => setAllSitesConfirmed(e.target.checked)}
                style={{ width: 24, height: 24 }}
              />
              <span>
                I understand this code can read and sync every site in the organisation.
              </span>
            </label>
          ) : (
            <>
              {sites.length === 0 ? (
                <p className="text-sm mb-2" style={{ color: "var(--muted)" }}>
                  No sites have synced to the server yet — type the site ID below.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2 mb-2">
                  {sites.map((site) => (
                    <button
                      key={site.id}
                      type="button"
                      className="chip"
                      data-testid={`admin-site-${site.id}`}
                      aria-pressed={pickedSites.includes(site.id)}
                      onClick={() => toggleSite(site.id)}
                    >
                      {site.name}
                    </button>
                  ))}
                </div>
              )}
              <label htmlFor="admin-extra-sites" style={labelStyle}>
                Other site IDs (optional, comma separated)
              </label>
              <input
                id="admin-extra-sites"
                data-testid="admin-extra-sites"
                value={extraSites}
                onChange={(e) => setExtraSites(e.target.value)}
                placeholder="site-x, yard"
                autoComplete="off"
                style={inputStyle}
              />
            </>
          )}
        </fieldset>

        <div className="flex gap-3 flex-wrap mb-2">
          <div style={{ flex: "1 1 140px", minWidth: 0 }}>
            <label htmlFor="admin-expiry" style={labelStyle}>
              Code expires in (hours)
            </label>
            <input
              id="admin-expiry"
              data-testid="admin-expiry"
              type="number"
              inputMode="numeric"
              min={1}
              max={720}
              value={expiryHours}
              onChange={(e) => setExpiryHours(e.target.value)}
              style={inputStyle}
            />
          </div>
          <div style={{ flex: "1 1 180px", minWidth: 0 }}>
            <label htmlFor="admin-email" style={labelStyle}>
              Email hint (optional, not sent)
            </label>
            <input
              id="admin-email"
              data-testid="admin-email"
              value={emailHint}
              onChange={(e) => setEmailHint(e.target.value)}
              placeholder="name@example.com"
              autoComplete="off"
              style={inputStyle}
            />
          </div>
        </div>
        <label htmlFor="admin-reason" style={{ ...labelStyle, marginTop: 8 }}>
          Reason (optional, goes in the audit log)
        </label>
        <input
          id="admin-reason"
          data-testid="admin-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. new storekeeper at Site X"
          autoComplete="off"
          style={{ ...inputStyle, marginBottom: 12 }}
        />

        <button
          type="button"
          className="chip"
          data-testid="admin-generate"
          disabled={busy !== null || (allSites && !allSitesConfirmed)}
          onClick={() => void onGenerate()}
          style={{ background: "var(--accent)", color: "var(--on-accent)", borderColor: "transparent" }}
        >
          {busy === "generate" ? "Generating…" : "Generate code"}
        </button>
      </div>

      {/* ---- the code, shown once ---- */}
      {generated && (
        <div style={card} data-testid="admin-code-card">
          <h3 style={h3}>New invite code — copy it now</h3>
          <p
            data-testid="admin-code"
            className="font-display tabular-nums"
            style={{
              fontSize: "1.7rem",
              letterSpacing: "0.06em",
              margin: "4px 0 6px",
              color: "var(--text)",
              overflowWrap: "anywhere",
            }}
          >
            {generated.code}
          </p>
          <p data-testid="admin-code-summary" className="text-sm mb-3" style={{ color: "var(--muted)" }}>
            {ROLE_LABEL[generated.invite.role]} · {scopeText(generated.invite)} · expires{" "}
            {fmtWhen(generated.invite.expiresAt)}
          </p>
          <p className="text-xs mb-3" style={{ color: "var(--muted)" }}>
            This is the only time the code is shown. The server keeps only a hash and the last four
            characters. If it is lost, revoke it and generate a new one.
          </p>
          <div className="flex gap-2 flex-wrap">
            <button
              type="button"
              className="chip"
              data-testid="admin-code-copy"
              onClick={() => void onCopyCode()}
            >
              {copied ? "Copied" : "Copy code"}
            </button>
            <button
              type="button"
              className="chip"
              data-testid="admin-code-dismiss"
              onClick={() => setGenerated(null)}
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* ---- invites ---- */}
      <div style={card} data-testid="admin-invites-card">
        <div className="flex items-center justify-between gap-2 mb-2">
          <h3 style={h3}>Invite codes</h3>
          <button
            type="button"
            className="chip"
            data-testid="admin-refresh"
            disabled={busy !== null}
            onClick={() => void refresh(session)}
          >
            {busy === "refresh" ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        {invites === null ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading invite codes…
          </p>
        ) : invites.length === 0 ? (
          <p data-testid="admin-invites-empty" className="text-sm" style={{ color: "var(--muted)" }}>
            No invite codes yet. Generate the first one above.
          </p>
        ) : (
          <ul data-testid="admin-invites" className="flex flex-col gap-2">
            {invites.map((inv) => {
              const state = inviteStateLabel(inv, now);
              return (
                <li
                  key={inv.id}
                  data-testid={`admin-invite-${inv.id}`}
                  data-state={inviteStatus(inv, now)}
                  style={rowStyle}
                >
                  <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                    <span className="text-sm font-semibold">
                      {inv.displayName || "(no name)"} · {ROLE_LABEL[inv.role]}
                    </span>
                    <span style={pill(state.tone)}>{state.text}</span>
                  </div>
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    {scopeText(inv)} · code ••••-{inv.codeHint} · expires {fmtWhen(inv.expiresAt)}
                  </p>
                  {inv.reason && (
                    <p className="text-xs" style={{ color: "var(--muted)" }}>
                      Reason: {inv.reason}
                    </p>
                  )}
                  {inviteStatus(inv, now) === "active" && (
                    <button
                      type="button"
                      className="chip mt-2"
                      data-testid={`admin-invite-revoke-${inv.id}`}
                      disabled={busy !== null}
                      onClick={() => void onRevokeInvite(inv.id)}
                    >
                      {busy === `invite:${inv.id}` ? "Revoking…" : "Revoke code"}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* ---- people ---- */}
      <div style={card} data-testid="admin-members-card">
        <h3 style={h3}>People</h3>
        {members === null ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading people…
          </p>
        ) : members.length === 0 ? (
          <p data-testid="admin-members-empty" className="text-sm" style={{ color: "var(--muted)" }}>
            No one has redeemed a code yet.
          </p>
        ) : (
          <ul data-testid="admin-members" className="flex flex-col gap-2">
            {members.map((m) => {
              const self = m.userId === session.user.id;
              return (
                <li
                  key={m.id}
                  data-testid={`admin-member-${m.id}`}
                  data-state={m.status}
                  style={rowStyle}
                >
                  <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                    <span className="text-sm font-semibold">
                      {m.displayName} · {ROLE_LABEL[m.role]}
                      {self ? " (you)" : ""}
                    </span>
                    <span style={pill(m.status === "active" ? "ok" : "muted")}>
                      {m.status === "active" ? "Active" : "Revoked"}
                    </span>
                  </div>
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    {scopeText(m)} · {m.devices} device{m.devices === 1 ? "" : "s"} · last seen{" "}
                    {fmtWhen(m.lastSeenAt)}
                  </p>
                  {m.emailHint && (
                    <p className="text-xs" style={{ color: "var(--muted)" }}>
                      Email hint: {m.emailHint}
                    </p>
                  )}
                  {m.status === "active" && !self && (
                    <button
                      type="button"
                      className="chip mt-2"
                      data-testid={`admin-member-revoke-${m.id}`}
                      disabled={busy !== null}
                      onClick={() => void onRevokeMember(m.id, m.displayName)}
                    >
                      {busy === `member:${m.id}` ? "Revoking…" : "Revoke access"}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* ---- audit ---- */}
      <div style={card} data-testid="admin-audit-card">
        <h3 style={h3}>Audit log</h3>
        {audit === null ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading audit log…
          </p>
        ) : audit.length === 0 ? (
          <p data-testid="admin-audit-empty" className="text-sm" style={{ color: "var(--muted)" }}>
            No audit rows yet.
          </p>
        ) : (
          <ul data-testid="admin-audit" className="flex flex-col gap-1">
            {audit.slice(0, 30).map((a) => (
              <li
                key={a.id}
                data-testid="admin-audit-row"
                className="text-xs"
                style={{ ...rowStyle, padding: "8px 10px" }}
              >
                <span className="tabular-nums" style={{ color: "var(--muted)" }}>
                  {fmtWhen(a.createdAt)}
                </span>{" "}
                <b>{a.action}</b>{" "}
                <span style={{ color: "var(--muted)" }}>
                  ({a.actorKind}) · {a.entityType} {a.entityId}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* ---- maintenance ---- */}
      <div style={card} data-testid="admin-maintenance-card">
        <h3 style={h3}>Balances</h3>
        <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
          Rebuild every balance from the movement ledger. Safe to run at any time; it only repairs
          drift.
        </p>
        {rebuildConfirm ? (
          <div className="flex gap-2 flex-wrap">
            <button
              type="button"
              className="chip"
              data-testid="admin-rebuild-confirm"
              disabled={busy !== null}
              onClick={() => void onRebuild()}
            >
              {busy === "rebuild" ? "Rebuilding…" : "Yes, rebuild balances"}
            </button>
            <button
              type="button"
              className="chip"
              data-testid="admin-rebuild-cancel"
              disabled={busy !== null}
              onClick={() => setRebuildConfirm(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="chip"
            data-testid="admin-rebuild"
            disabled={busy !== null}
            onClick={() => setRebuildConfirm(true)}
          >
            Rebuild balances
          </button>
        )}
        {rebuildResult && (
          <p
            data-testid="admin-rebuild-result"
            role="status"
            className="text-sm font-semibold mt-2"
            style={{ color: "var(--text)" }}
          >
            {rebuildResult}
          </p>
        )}
      </div>
    </section>
  );
}
