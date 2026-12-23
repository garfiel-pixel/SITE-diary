/* Variance report — posted counts and ledger flows for one location and a
   date range. Every number comes from buildVarianceReport(); the screen never
   computes its own totals. Copy or download as CSV. */
import { useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, shiftDate, todayISO } from "../db";
import type {
  StockCount,
  StockItem,
  StockLocation,
  StockMovement,
} from "./types";
import {
  buildVarianceReport,
  REASON_LABEL,
  varianceReportCsv,
} from "./ledger";
import { goRegister } from "../lib/route";
import { fmtQty, fmtShortDate, fmtSigned } from "./format";

interface ReportData {
  counts: StockCount[];
  movements: StockMovement[];
  items: StockItem[];
  locations: StockLocation[];
}

export function VarianceReport() {
  const data = useLiveQuery<ReportData | undefined>(async () => {
    const [counts, movements, items, locations] = await Promise.all([
      db.stockCounts.toArray(),
      db.stockMovements.toArray(),
      db.stockItems.toArray(),
      db.stockLocations.toArray(),
    ]);
    return { counts, movements, items, locations };
  }, []);

  const [locId, setLocId] = useState("");
  const [from, setFrom] = useState(() => shiftDate(todayISO(), -30));
  const [to, setTo] = useState(() => todayISO());
  const [copied, setCopied] = useState(false);

  const locations = useMemo(
    () =>
      (data?.locations ?? [])
        .filter((l) => l.active)
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name)),
    [data]
  );
  const activeLocId =
    locId && locations.some((l) => l.id === locId)
      ? locId
      : (locations[0]?.id ?? "");

  const report = useMemo(() => {
    if (!data || !activeLocId) return null;
    return buildVarianceReport({
      locationId: activeLocId,
      from,
      to,
      counts: data.counts,
      movements: data.movements,
      items: data.items,
    });
  }, [data, activeLocId, from, to]);

  const csv = useMemo(
    () => (report ? varianceReportCsv(report) : ""),
    [report]
  );

  const copy = async () => {
    if (!csv) return;
    try {
      await navigator.clipboard.writeText(csv);
    } catch {
      /* clipboard unavailable; the download button still works */
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const download = () => {
    if (!csv) return;
    const location = locations.find((l) => l.id === activeLocId);
    const slug = (location?.name ?? "location")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `variance-${slug}-${from}-${to}.csv`;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  return (
    <section
      aria-labelledby="variance-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 12px 80px", color: "var(--ink)" }}
    >
      <div className="flex items-center gap-3 mb-3">
        <button
          type="button"
          className="chip shrink-0"
          data-testid="variance-back"
          onClick={goRegister}
        >
          ← Register
        </button>
        <h2
          id="variance-heading"
          tabIndex={-1}
          data-screen-heading
          className="font-display text-2xl"
          style={{ color: "var(--ink)" }}
        >
          Variance report
        </h2>
      </div>

      {data === undefined ? (
        <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
          Loading report…
        </p>
      ) : locations.length === 0 ? (
        <p className="text-sm" data-testid="variance-empty">
          No locations yet. Add a location and post a stock count first.
        </p>
      ) : (
        <>
          <div
            className="flex gap-2 flex-wrap mb-3"
            role="group"
            aria-label="Location"
          >
            {locations.map((loc) => (
              <button
                key={loc.id}
                type="button"
                className={`chip ${activeLocId === loc.id ? "on" : ""}`}
                aria-pressed={activeLocId === loc.id}
                data-testid={`variance-loc-${loc.id}`}
                onClick={() => setLocId(loc.id)}
              >
                {loc.name}
              </button>
            ))}
          </div>

          <div className="flex gap-3 flex-wrap mb-4">
            <div className="min-w-0">
              <label htmlFor="variance-from" className="text-sm block mb-1">
                From
              </label>
              <input
                id="variance-from"
                type="date"
                value={from}
                onChange={(e) => e.target.value && setFrom(e.target.value)}
                className="btn-56 w-44 max-w-full px-3"
                data-testid="variance-from"
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="variance-to" className="text-sm block mb-1">
                To
              </label>
              <input
                id="variance-to"
                type="date"
                value={to}
                onChange={(e) => e.target.value && setTo(e.target.value)}
                className="btn-56 w-44 max-w-full px-3"
                data-testid="variance-to"
              />
            </div>
          </div>

          {report && report.rows.length === 0 ? (
            <p className="text-sm" data-testid="variance-empty">
              No posted counts for this location and date range.
            </p>
          ) : report ? (
            <>
              <div
                className="mb-3"
                role="region"
                aria-label="Variance table (scrolls sideways)"
                tabIndex={0}
                style={{
                  border: "1px solid var(--rule)",
                  borderRadius: 12,
                  background: "var(--surface)",
                  overflowX: "auto",
                }}
              >
                <table
                  className="w-full text-sm tabular-nums"
                  style={{ borderCollapse: "collapse", minWidth: 720 }}
                  data-testid="variance-table"
                >
                  <thead>
                    <tr style={{ background: "var(--field)" }}>
                      {[
                        "Date",
                        "Item",
                        "Opening",
                        "Received",
                        "Issued",
                        "Expected",
                        "Counted",
                        "Variance",
                        "Var %",
                        "Reason",
                        "Counted by",
                      ].map((h) => (
                        <th
                          key={h}
                          scope="col"
                          className="text-left font-semibold px-2 py-2"
                          style={{
                            borderBottom: "1px solid var(--rule)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.rows.map((r) => (
                      <tr
                        key={`${r.countId}:${r.itemId}`}
                        data-testid={`variance-row-${r.countId}-${r.itemId}`}
                      >
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)", whiteSpace: "nowrap" }}>
                          {fmtShortDate(r.date)}
                        </td>
                        <td className="px-2 py-2 font-semibold" style={{ borderBottom: "1px solid var(--rule)" }}>
                          {r.itemName}
                        </td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>{fmtQty(r.opening)}</td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>{fmtQty(r.received)}</td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>{fmtQty(r.issued)}</td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>{fmtQty(r.expected)}</td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>{fmtQty(r.counted)}</td>
                        <td className="px-2 py-2 font-semibold" style={{ borderBottom: "1px solid var(--rule)", whiteSpace: "nowrap" }}>
                          {fmtSigned(r.variance)} {r.unit}
                        </td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>
                          {r.variancePct === null ? "—" : `${r.variancePct}%`}
                        </td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>
                          {r.reason
                            ? (REASON_LABEL[r.reason as keyof typeof REASON_LABEL] ?? r.reason)
                            : "—"}
                        </td>
                        <td className="px-2 py-2" style={{ borderBottom: "1px solid var(--rule)" }}>
                          {r.countedBy || "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div
                className="p-3 mb-4"
                data-testid="variance-totals"
                style={{
                  border: "1px solid var(--rule)",
                  borderRadius: 12,
                  background: "var(--surface)",
                }}
              >
                <p className="text-sm tabular-nums">
                  Variance total:{" "}
                  <strong data-testid="variance-total">
                    {fmtSigned(report.totals.variance)}
                  </strong>
                </p>
                <p className="text-sm tabular-nums">
                  Ledger adjustments for these counts:{" "}
                  <strong data-testid="variance-ledger">
                    {fmtSigned(report.totals.ledgerAdjustments)}
                  </strong>
                </p>
                <p
                  className="text-sm font-semibold mt-1"
                  data-testid="variance-reconciled"
                  data-reconciled={report.totals.reconciled ? "true" : "false"}
                >
                  {report.totals.reconciled ? "Matches ledger" : "Does not match ledger"}
                </p>
              </div>

              <div className="flex gap-2 flex-wrap">
                <button
                  type="button"
                  className="chip"
                  style={{
                    background: "var(--accent)",
                    color: "var(--on-accent)",
                    borderColor: "transparent",
                  }}
                  data-testid="variance-copy"
                  onClick={() => void copy()}
                >
                  {copied ? "Copied" : "Copy CSV"}
                </button>
                <button
                  type="button"
                  className="chip"
                  data-testid="variance-download"
                  onClick={download}
                >
                  Download CSV
                </button>
              </div>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
