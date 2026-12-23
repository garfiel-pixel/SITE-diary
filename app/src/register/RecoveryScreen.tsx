/* Handover & recovery (R5, G25) — Safe Mode diagnostics and guided recovery,
   backup export / restore, and the per-location handover pack (JSON + CSV).
   All maths comes from register/handover.ts and register/recovery.ts; this
   screen only reads Dexie, triggers downloads and shows the result. */
import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, shiftDate, todayISO, type Report, type SyncState } from "../db";
import type {
  RegisterSyncState,
  StockCount,
  StockItem,
  StockLocation,
  StockMovement,
} from "./types";
import { buildHandoverPack, handoverCsv, handoverJson } from "./handover";
import {
  buildRecoveryBundle,
  parseBackup,
  recoveryBundleJson,
  type BackupFile,
  type RecoveryBundle,
} from "./recovery";
import {
  clearAppCache,
  collectRecoveryBundle,
  exportBackup,
  restoreBackup,
} from "./recoveryDb";
import { flush } from "../sync";
import { goRegister } from "../lib/route";
import { fmtQty, fmtSigned } from "./format";
import { fmtBytes } from "../lib/format";

const REPORT_STATES: readonly SyncState[] = ["draft", "saved", "uploading", "uploaded"];
const REGISTER_STATES: readonly RegisterSyncState[] = [
  "pending",
  "uploading",
  "uploaded",
  "failed",
];

interface RecoveryData {
  reports: Report[];
  photoCount: number;
  memoCount: number;
  settingsCount: number;
  items: StockItem[];
  locations: StockLocation[];
  levelCount: number;
  movements: StockMovement[];
  counts: StockCount[];
  balanceCount: number;
}

function downloadText(name: string, text: string, type: string) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function RecoveryScreen() {
  const data = useLiveQuery<RecoveryData | undefined>(async () => {
    const [
      reports,
      photoCount,
      memoCount,
      settingsCount,
      items,
      locations,
      levelCount,
      movements,
      counts,
      balanceCount,
    ] = await Promise.all([
      db.reports.toArray(),
      db.photos.count(),
      db.memo.count(),
      db.settings.count(),
      db.stockItems.toArray(),
      db.stockLocations.toArray(),
      db.stockLevels.count(),
      db.stockMovements.toArray(),
      db.stockCounts.toArray(),
      db.stockBalances.count(),
    ]);
    return {
      reports,
      photoCount,
      memoCount,
      settingsCount,
      items,
      locations,
      levelCount,
      movements,
      counts,
      balanceCount,
    };
  }, []);

  const [storage, setStorage] = useState<{
    usage: number | null;
    quota: number | null;
    persisted: boolean | null;
  }>({ usage: null, quota: null, persisted: null });

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const est = await navigator.storage?.estimate?.();
        const p = await navigator.storage?.persisted?.();
        if (alive) {
          setStorage({
            usage: est?.usage ?? null,
            quota: est?.quota ?? null,
            persisted: typeof p === "boolean" ? p : null,
          });
        }
      } catch {
        /* storage estimate unavailable: keep nulls */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const summary = useMemo<RecoveryBundle | null>(() => {
    if (!data) return null;
    const reportQueue: Record<SyncState, number> = {
      draft: 0,
      saved: 0,
      uploading: 0,
      uploaded: 0,
    };
    for (const r of data.reports) {
      if (REPORT_STATES.includes(r.syncState)) reportQueue[r.syncState] += 1;
    }
    const movementQueue: Record<RegisterSyncState, number> = {
      pending: 0,
      uploading: 0,
      uploaded: 0,
      failed: 0,
    };
    for (const m of data.movements) {
      if (REGISTER_STATES.includes(m.syncState)) movementQueue[m.syncState] += 1;
    }
    const countQueue: Record<RegisterSyncState, number> = {
      pending: 0,
      uploading: 0,
      uploaded: 0,
      failed: 0,
    };
    for (const c of data.counts) {
      if (REGISTER_STATES.includes(c.syncState)) countQueue[c.syncState] += 1;
    }
    const failedClientIds = [
      ...data.movements.filter((m) => m.syncState === "failed").map((m) => m.clientId),
      ...data.counts.filter((c) => c.syncState === "failed").map((c) => c.clientId),
    ];
    return buildRecoveryBundle({
      generatedAt: Date.now(),
      schemaVersion: db.verno,
      online:
        typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
          ? navigator.onLine
          : true,
      tables: {
        reports: data.reports.length,
        photos: data.photoCount,
        memo: data.memoCount,
        settings: data.settingsCount,
        stockItems: data.items.length,
        stockLocations: data.locations.length,
        stockLevels: data.levelCount,
        stockMovements: data.movements.length,
        stockCounts: data.counts.length,
        stockBalances: data.balanceCount,
      },
      queue: {
        reports: reportQueue,
        movements: movementQueue,
        counts: countQueue,
      },
      failedClientIds,
      storage,
    });
  }, [data, storage]);

  const [stepStatus, setStepStatus] = useState("");
  const [restoreStatus, setRestoreStatus] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<{
    backup: BackupFile;
    text: string;
  } | null>(null);
  const [restoring, setRestoring] = useState(false);

  const doExportBackup = async () => {
    const { json } = await exportBackup();
    downloadText(`pavecon-backup-${todayISO()}.json`, json, "application/json");
    setStepStatus("Backup downloaded. Keep it somewhere safe.");
  };

  const doExportDiagnostics = async () => {
    const bundle = await collectRecoveryBundle();
    downloadText(
      `pavecon-diagnostics-${todayISO()}.json`,
      recoveryBundleJson(bundle),
      "application/json"
    );
    setStepStatus("Diagnostics bundle downloaded.");
  };

  const doRetryQueue = () => {
    void flush();
    setStepStatus("Queue retry requested. Pending diaries upload when online.");
  };

  const doClearCache = async () => {
    const removed = await clearAppCache();
    setStepStatus(
      `Cache cleared (${removed} ${removed === 1 ? "entry" : "entries"}). Diaries and stock are still on this phone.`
    );
  };

  const onRestoreFile = async (file: File | null) => {
    setPendingRestore(null);
    setRestoreStatus(null);
    if (!file) return;
    const text = await file.text();
    const parsed = parseBackup(text);
    if (!parsed.ok) {
      setRestoreStatus("That file is not a Pave-Con backup.");
      return;
    }
    setPendingRestore({ backup: parsed.backup, text });
  };

  const confirmRestore = async () => {
    if (!pendingRestore || restoring) return;
    setRestoring(true);
    try {
      const res = await restoreBackup(pendingRestore.text);
      if (res.ok) {
        setRestoreStatus(
          `Restored ${res.counts.stockMovements} movements, ${res.counts.stockCounts} counts, ${res.counts.reports} reports.`
        );
        setPendingRestore(null);
      } else {
        setRestoreStatus("That file is not a Pave-Con backup.");
        setPendingRestore(null);
      }
    } finally {
      setRestoring(false);
    }
  };

  const locations = useMemo(
    () =>
      (data?.locations ?? [])
        .filter((l) => l.active)
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name)),
    [data]
  );
  const [handoverLocId, setHandoverLocId] = useState("");
  const [from, setFrom] = useState(() => shiftDate(todayISO(), -30));
  const [to, setTo] = useState(() => todayISO());
  const activeLocId =
    handoverLocId && locations.some((l) => l.id === handoverLocId)
      ? handoverLocId
      : (locations[0]?.id ?? "");

  const pack = useMemo(() => {
    if (!data || !activeLocId) return null;
    const location = data.locations.find((l) => l.id === activeLocId);
    if (!location) return null;
    return buildHandoverPack({
      location,
      from,
      to,
      items: data.items,
      movements: data.movements,
      counts: data.counts,
      generatedAt: Date.now(),
    });
  }, [data, activeLocId, from, to]);

  const downloadPack = (kind: "json" | "csv") => {
    if (!pack) return;
    const name = slug(pack.location.name || "location");
    if (kind === "json") {
      downloadText(
        `handover-${name}-${from}-${to}.json`,
        handoverJson(pack),
        "application/json"
      );
    } else {
      downloadText(
        `handover-${name}-${from}-${to}.csv`,
        handoverCsv(pack),
        "text/csv;charset=utf-8"
      );
    }
  };

  const failedCount = summary?.failedClientIds.length ?? 0;

  return (
    <section
      aria-labelledby="recovery-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 12px 80px", color: "var(--ink)" }}
    >
      <div className="flex items-center gap-3 mb-3">
        <button
          type="button"
          className="chip shrink-0"
          data-testid="recovery-back"
          onClick={goRegister}
        >
          ← Back
        </button>
        <h2
          id="recovery-heading"
          tabIndex={-1}
          data-screen-heading
          className="font-display text-2xl"
          style={{ color: "var(--ink)" }}
        >
          Handover &amp; recovery
        </h2>
      </div>

      {/* ---- Safe Mode ---- */}
      <div
        className="p-3 mb-4"
        data-testid="recovery-safe-mode"
        style={{
          border: "1px solid var(--rule)",
          borderRadius: 12,
          background: "var(--surface)",
        }}
      >
        <h3 className="font-display text-xl mb-1">Safe Mode</h3>
        <p className="text-sm mb-2" style={{ color: "var(--muted)" }}>
          Check the app&apos;s state and repair it without losing drafts. Nothing
          here calls a remote wipe.
        </p>

        {summary ? (
          <>
            <p className="text-sm tabular-nums" data-testid="recovery-summary">
              Schema v{summary.schemaVersion} · {summary.tables.reports} reports ·{" "}
              {summary.tables.stockMovements} movements · {summary.tables.stockCounts}{" "}
              counts · {failedCount} failed
            </p>
            <p className="text-sm tabular-nums" data-testid="recovery-storage">
              {summary.storage.quota !== null
                ? `Storage: ${fmtBytes(summary.storage.usage ?? 0)} used of ${fmtBytes(summary.storage.quota)}`
                : "Storage: estimate unavailable"}
            </p>
            <p className="text-sm" data-testid="recovery-failed-ids">
              {failedCount > 0
                ? `Failed client IDs (redacted): ${summary.failedClientIds.join(", ")}`
                : "No failed client IDs."}
            </p>
          </>
        ) : (
          <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
            Reading app state…
          </p>
        )}

        <ol className="mt-3 flex flex-col gap-2" style={{ listStyle: "decimal", paddingLeft: 20 }}>
          <li>
            <button
              type="button"
              className="chip"
              style={{
                background: "var(--accent)",
                color: "var(--on-accent)",
                borderColor: "transparent",
              }}
              data-testid="recovery-export-backup"
              onClick={() => void doExportBackup()}
            >
              Export backup
            </button>
            <span className="text-sm block mt-1" style={{ color: "var(--muted)" }}>
              Saves diaries and stock tables as JSON on this phone. Photo blobs are
              counted, not embedded.
            </span>
          </li>
          <li>
            <button
              type="button"
              className="chip"
              data-testid="recovery-retry-queue"
              onClick={doRetryQueue}
            >
              Retry the queue
            </button>
            <span className="text-sm block mt-1" style={{ color: "var(--muted)" }}>
              Asks the uploader to try pending diaries again.
            </span>
          </li>
          <li>
            <button
              type="button"
              className="chip"
              data-testid="recovery-clear-cache"
              onClick={() => void doClearCache()}
            >
              Clear cache without deleting drafts
            </button>
            <span className="text-sm block mt-1" style={{ color: "var(--muted)" }}>
              Empties the app cache only. Diaries, drafts and stock stay in the
              local database.
            </span>
          </li>
          <li>
            <button
              type="button"
              className="chip"
              data-testid="recovery-export-diagnostics"
              onClick={() => void doExportDiagnostics()}
            >
              Export diagnostics JSON
            </button>
            <span className="text-sm block mt-1" style={{ color: "var(--muted)" }}>
              Schema version, queue counts, redacted failed IDs and storage
              estimate. No diary text, photos or tokens.
            </span>
          </li>
        </ol>

        <p
          role="status"
          aria-live="polite"
          className="text-sm font-semibold mt-2"
          data-testid="recovery-step-status"
        >
          {stepStatus}
        </p>

        <div
          className="mt-4 pt-3"
          style={{ borderTop: "1px solid var(--rule)" }}
        >
          <h4 className="font-display text-lg mb-1">Restore from backup</h4>
          <label htmlFor="recovery-restore-file" className="text-sm block mb-1">
            Backup file (JSON)
          </label>
          <input
            id="recovery-restore-file"
            type="file"
            accept=".json,application/json"
            className="btn-56 w-full px-4 text-left"
            style={{ fontSize: 16 }}
            data-testid="recovery-restore-file"
            onChange={(e) => {
              const input = e.currentTarget;
              const file = input.files?.[0] ?? null;
              void onRestoreFile(file).finally(() => {
                input.value = "";
              });
            }}
          />
          {pendingRestore && (
            <div
              className="mt-2 p-3"
              data-testid="recovery-restore-pending"
              style={{
                border: "1px dashed var(--rule)",
                borderRadius: 12,
                background: "var(--field)",
              }}
            >
              <p className="text-sm">
                Ready to restore: {pendingRestore.backup.data.stockMovements.length}{" "}
                movements, {pendingRestore.backup.data.stockCounts.length} counts,{" "}
                {pendingRestore.backup.data.reports.length} reports. This replaces the
                diaries and stock tables on this phone.
              </p>
              <div className="flex gap-2 flex-wrap mt-2">
                <button
                  type="button"
                  className="chip"
                  data-testid="recovery-restore-confirm"
                  disabled={restoring}
                  onClick={() => void confirmRestore()}
                >
                  {restoring ? "Restoring…" : "Replace local data"}
                </button>
                <button
                  type="button"
                  className="chip"
                  data-testid="recovery-restore-cancel"
                  onClick={() => {
                    setPendingRestore(null);
                    setRestoreStatus(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {restoreStatus && (
            <p
              role="status"
              className="text-sm font-semibold mt-2"
              data-testid="recovery-restore-status"
            >
              {restoreStatus}
            </p>
          )}
        </div>
      </div>

      {/* ---- Handover pack ---- */}
      <div
        className="p-3"
        data-testid="recovery-handover"
        style={{
          border: "1px solid var(--rule)",
          borderRadius: 12,
          background: "var(--surface)",
        }}
      >
        <h3 className="font-display text-xl mb-1">Handover pack</h3>
        <p className="text-sm mb-2" style={{ color: "var(--muted)" }}>
          One location and date range: movements, reversals, count variance and
          totals that reconcile to the ledger. Works offline.
        </p>

        {data === undefined ? (
          <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
            Loading…
          </p>
        ) : locations.length === 0 ? (
          <p className="text-sm" data-testid="handover-empty">
            No locations yet. Add a location in the register first.
          </p>
        ) : (
          <>
            <div
              className="flex gap-2 flex-wrap mb-3"
              role="group"
              aria-label="Handover location"
            >
              {locations.map((loc) => (
                <button
                  key={loc.id}
                  type="button"
                  className={`chip ${activeLocId === loc.id ? "on" : ""}`}
                  aria-pressed={activeLocId === loc.id}
                  data-testid={`handover-loc-${loc.id}`}
                  onClick={() => setHandoverLocId(loc.id)}
                >
                  {loc.name}
                </button>
              ))}
            </div>

            <div className="flex gap-3 flex-wrap mb-3">
              <div className="min-w-0">
                <label htmlFor="handover-from" className="text-sm block mb-1">
                  From
                </label>
                <input
                  id="handover-from"
                  type="date"
                  value={from}
                  onChange={(e) => e.target.value && setFrom(e.target.value)}
                  className="btn-56 w-44 max-w-full px-3"
                  data-testid="handover-from"
                />
              </div>
              <div className="min-w-0">
                <label htmlFor="handover-to" className="text-sm block mb-1">
                  To
                </label>
                <input
                  id="handover-to"
                  type="date"
                  value={to}
                  onChange={(e) => e.target.value && setTo(e.target.value)}
                  className="btn-56 w-44 max-w-full px-3"
                  data-testid="handover-to"
                />
              </div>
            </div>

            {pack && (
              <>
                <div
                  className="p-3 mb-3"
                  data-testid="handover-totals"
                  data-reconciled={pack.totals.reconciled ? "true" : "false"}
                  style={{
                    border: "1px solid var(--rule)",
                    borderRadius: 12,
                    background: "var(--field)",
                  }}
                >
                  <p className="text-sm tabular-nums">
                    Movements {pack.totals.movements} · Reversals{" "}
                    {pack.totals.reversals} · Count variance{" "}
                    {fmtSigned(pack.totals.countVariance)} · Ledger adjustments{" "}
                    {fmtSigned(pack.totals.ledgerAdjustments)} ·{" "}
                    <strong data-testid="handover-reconciled">
                      {pack.totals.reconciled
                        ? "Matches ledger"
                        : "Does not match ledger"}
                    </strong>
                  </p>
                  <p className="text-sm tabular-nums mt-1">
                    Posted count lines {pack.variance.rows.length}
                  </p>
                  {pack.items.length === 0 ? (
                    <p className="text-sm mt-1" data-testid="handover-no-items">
                      No movements or counts in this range.
                    </p>
                  ) : (
                    pack.items.map((item) => (
                      <p
                        key={item.itemId}
                        className="text-sm tabular-nums mt-1"
                        data-testid={`handover-item-${item.itemId}`}
                      >
                        {item.itemName} — opening {fmtQty(item.opening)}, in range{" "}
                        {fmtSigned(item.inRange)}, closing {fmtQty(item.closing)}{" "}
                        {item.unit} · variance {fmtSigned(item.countVariance)} ·{" "}
                        {item.reconciled ? "reconciled" : "check variance"}
                      </p>
                    ))
                  )}
                </div>

                <div className="flex gap-2 flex-wrap">
                  <button
                    type="button"
                    className="chip"
                    data-testid="handover-json"
                    onClick={() => downloadPack("json")}
                  >
                    Download JSON
                  </button>
                  <button
                    type="button"
                    className="chip"
                    data-testid="handover-csv"
                    onClick={() => downloadPack("csv")}
                  >
                    Download CSV
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
