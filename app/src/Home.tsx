/* Home screen — read-only index of saved reports grouped by date.
   Never creates or writes a report; navigation only through lib/route. */

import { useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { CONFIG } from "./config";
import { db, todayISO } from "./db";
import { openReport, openDateLanding, openRegister, openOverview } from "./lib/route";
import { fmtDay, fmtDate } from "./lib/format";
import { shiftLabel } from "./lib/siteKey";
import { NewReportSheet } from "./diary/NewReportSheet";
import type { Report } from "./db";

const SYNC_TEXT: Record<Report["syncState"], string> = {
  draft: "Saved on phone",
  saved: "Ready to upload",
  uploading: "Uploading",
  uploaded: "Uploaded",
};

export function Home() {
  const reports = useLiveQuery(
    () => db.reports.orderBy("date").reverse().toArray(),
    [],
    [] as Report[]
  );

  const [otherDate, setOtherDate] = useState(todayISO());
  const [sheetOpen, setSheetOpen] = useState(false);

  const groups = useMemo(() => {
    const map = new Map<string, Report[]>();
    for (const r of reports) {
      const list = map.get(r.date) ?? [];
      list.push(r);
      map.set(r.date, list);
    }
    return [...map.entries()].map(([date, list]) => ({
      date,
      list: list.slice().sort(
        (a, b) =>
          (a.shift === "night" ? 1 : 0) - (b.shift === "night" ? 1 : 0) ||
          a.site.localeCompare(b.site) ||
          a.id.localeCompare(b.id)
      ),
    }));
  }, [reports]);

  const hasAny = reports.length > 0;

  return (
    <section
      aria-labelledby="home-heading"
      style={{ padding: "12px 4px 80px", color: "var(--ink)" }}
    >
      <h2
        id="home-heading"
        tabIndex={-1}
        data-screen-heading
        className="font-display text-2xl mb-4"
        style={{ color: "var(--ink)" }}
      >
        Site diary
      </h2>

      <button
        type="button"
        className="chip min-h-[56px] w-full justify-center mb-5"
        style={{ fontSize: 16 }}
        data-testid="home-new-today"
        onClick={() => setSheetOpen(true)}
      >
        New report
      </button>

      {CONFIG.features.dashboard && (
        <button
          type="button"
          className="chip min-h-[56px] w-full justify-center mb-5"
          style={{ fontSize: 16 }}
          data-testid="home-overview"
          onClick={openOverview}
        >
          Overview
        </button>
      )}

      {CONFIG.features.register && (
        <button
          type="button"
          className="chip min-h-[56px] w-full justify-center mb-5"
          style={{ fontSize: 16 }}
          data-testid="home-register"
          onClick={openRegister}
        >
          Stock register
        </button>
      )}

      <fieldset
        className="min-h-[56px] mb-5"
        style={{
          border: "1px solid var(--rule)",
          borderRadius: 12,
          padding: "12px 14px",
        }}
      >
        <legend className="text-sm font-semibold mb-2" style={{ color: "var(--ink)" }}>
          Open another date
        </legend>
        <div className="flex gap-3 items-end flex-wrap">
          <div className="min-w-0">
            <label htmlFor="home-other-date" className="text-xs block mb-1" style={{ color: "var(--muted)" }}>
              Choose a date
            </label>
            <input
              id="home-other-date"
              type="date"
              className="min-h-[56px] w-44 max-w-full"
              value={otherDate}
              onChange={(e) => setOtherDate(e.target.value)}
              aria-label="Choose a date"
            />
          </div>
          <button
            type="button"
            className="chip min-h-[56px]"
            data-testid="home-open-other"
            style={{ flex: "0 0 auto" }}
            onClick={() => {
              if (otherDate) openDateLanding(otherDate);
            }}
          >
            Open
          </button>
        </div>
      </fieldset>

      <h3 className="text-base font-semibold mb-2" style={{ color: "var(--ink)" }}>
        Saved reports
      </h3>

      <div
        role="region"
        aria-label="Saved reports"
        style={{
          border: "1px solid var(--rule)",
          borderRadius: 12,
          background: "var(--surface)",
          overflow: "hidden",
        }}
      >
        {!hasAny ? (
          <p className="text-sm" style={{ color: "var(--muted)", padding: "16px 12px" }}>
            No reports yet.
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.date}>
              <div
                className="px-3 py-2 flex items-center justify-between gap-2"
                style={{
                  background: "var(--field)",
                  borderBottom: "1px solid var(--rule)",
                }}
                data-testid={`home-date-${group.date}`}
              >
                <span className="font-semibold text-sm">
                  {fmtDay(group.date)} {fmtDate(group.date)}
                </span>
                <span className="text-xs" style={{ color: "var(--muted)" }}>
                  {group.list.length} {group.list.length === 1 ? "report" : "reports"}
                </span>
              </div>
              {group.list.map((r) => (
                <HomeRow key={r.id} r={r} />
              ))}
            </div>
          ))
        )}
      </div>

      <p className="mt-4 text-sm" style={{ color: "var(--muted)" }}>
        Reports stay on this phone. Your changes sync when a connection is available.
      </p>

      <NewReportSheet
        opened={sheetOpen}
        onClosed={() => setSheetOpen(false)}
        defaultDate={todayISO()}
        onCreated={(report) => openReport(report.id)}
        onOpenExisting={(id) => openReport(id)}
      />
    </section>
  );
}

function HomeRow({ r }: { r: Report }) {
  const syncText = SYNC_TEXT[r.syncState] ?? "Saved on phone";

  return (
    <button
      type="button"
      className="w-full text-left"
      style={{
        minHeight: 56,
        padding: "10px 12px",
        border: 0,
        borderBottom: "1px solid var(--rule)",
        background: "transparent",
        color: "var(--text)",
      }}
      data-testid={`home-row-${r.date}`}
      data-report-id={r.id}
      onClick={() => openReport(r.id)}
    >
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1">
          <span className="font-semibold text-base block break-words">
            {r.site || "No site"}
          </span>
          <span className="text-sm mt-0.5 block break-words" style={{ color: "var(--muted)" }}>
            {[r.project, shiftLabel(r.shift)].filter(Boolean).join(" · ") || "No project"}
          </span>
          <span className="text-xs mt-0.5 block" style={{ color: "var(--muted)" }}>
            {syncText}
          </span>
        </span>
        {r.isSample && (
          <span
            className="shrink-0 px-2 py-0.5 rounded-full text-xs font-semibold"
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
          >
            Sample
          </span>
        )}
      </span>
    </button>
  );
}
