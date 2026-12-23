/* Day landing — #/date/YYYY-MM-DD. Lists every report for that date and
   offers New report for this date. Visiting it never creates a report. */
import { useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, createReport, shiftDate, todayISO } from "../db";
import type { Report } from "../db";
import { openReport, openDateLanding, goAllReports } from "../lib/route";
import { fmtDay, fmtDate, fmtFull } from "../lib/format";
import { shiftLabel, shiftRank } from "../lib/siteKey";
import { showUndo, clearUndo } from "../components/undo";
import { NewReportSheet } from "./NewReportSheet";
import { Icon } from "../icons";

const SYNC_TEXT: Record<Report["syncState"], string> = {
  draft: "Saved on phone",
  saved: "Ready to upload",
  uploading: "Uploading",
  uploaded: "Uploaded",
};

export function DateLanding({ date }: { date: string }) {
  const reports = useLiveQuery(
    async () => {
      const all = await db.reports.where("date").equals(date).toArray();
      return all.sort(
        (a, b) =>
          shiftRank(a.shift) - shiftRank(b.shift) ||
          a.site.localeCompare(b.site) ||
          a.id.localeCompare(b.id)
      );
    },
    [date],
    [] as Report[]
  );
  const earlier = useLiveQuery(
    async () => {
      const all = await db.reports.where("date").below(date).toArray();
      all.sort(
        (a, b) => a.date.localeCompare(b.date) || shiftRank(a.shift) - shiftRank(b.shift)
      );
      return all.at(-1) ?? null;
    },
    [date],
    null as Report | null
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  const [carryWip, setCarryWip] = useState(false);

  const prev = earlier ?? null;
  const count = reports.length;
  const heading = useMemo(
    () =>
      count === 0
        ? "No report for this date yet"
        : `${fmtDay(date)} ${fmtDate(date)}`,
    [count, date]
  );

  const copyFromPrev = async () => {
    if (!prev) return;
    const res = await createReport({
      project: prev.project,
      site: prev.site,
      date,
      shift: "day",
      template: "copy",
      copyWip: carryWip,
    });
    if (!res.ok) {
      if (res.reason === "slot_taken") openReport(res.existingId);
      return;
    }
    const report = res.report;
    const peopleCount = report.workforce.a.length + report.workforce.b.length;
    const equipCount = report.equipment.length;
    const parts = [
      "project",
      "site",
      peopleCount ? `${peopleCount} ${peopleCount === 1 ? "person" : "people"}` : "",
      equipCount ? `${equipCount} ${equipCount === 1 ? "equipment" : "equipment"}` : "",
      carryWip && report.wip.trim() ? "work in progress" : "",
    ].filter(Boolean);
    openReport(report.id);
    showUndo({
      key: Date.now(),
      msg: `Copied ${parts.join(", ")} from ${fmtDay(prev.date)}`,
      fn: () => {
        void db.reports.delete(report.id);
        clearUndo();
        openDateLanding(date);
      },
    });
  };

  return (
    <div className="max-w-3xl mx-auto">
      <div
        className="report-bar sticky z-40 flex items-center gap-3 px-3"
        style={{
          top: "var(--header-h, 0px)",
          background: "var(--band)",
          color: "var(--on-band)",
          minHeight: 56,
        }}
      >
        <button
          type="button"
          className="chip shrink-0"
          data-testid="all-reports"
          style={{
            background: "var(--surface)",
            color: "var(--text)",
            borderColor: "var(--rule)",
          }}
          onClick={goAllReports}
        >
          ← All reports
        </button>
        <span
          className="font-display text-base leading-tight min-w-0 break-words"
          style={{ color: "var(--on-band)" }}
        >
          {fmtFull(date)}
        </span>
      </div>

      <div className="p-4" id="newday-card">
        <h2
          className="font-display text-2xl mb-1"
          tabIndex={-1}
          data-screen-heading
          data-testid="date-landing-heading"
        >
          {heading}
        </h2>
        <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
          {fmtFull(date)}
          {count > 0 ? ` · ${count} ${count === 1 ? "report" : "reports"}` : ""}
        </p>

        <div className="mb-4">
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-56 text-2xl"
                aria-label="Previous day"
                data-testid="landing-prev-day"
                onClick={() => openDateLanding(shiftDate(date, -1))}
              >
                ‹
              </button>
              <input
                type="date"
                value={date}
                onChange={(e) => e.target.value && openDateLanding(e.target.value)}
                aria-label="Date"
                className="btn-56 flex-1 min-w-0 px-2"
                style={{ fontSize: 16 }}
              />
              <button
                type="button"
                className="btn-56 text-2xl"
                aria-label="Next day"
                data-testid="landing-next-day"
                onClick={() => openDateLanding(shiftDate(date, 1))}
              >
                ›
              </button>
            </div>
            <button
              type="button"
              className="chip self-start"
              data-testid="landing-today"
              onClick={() => openDateLanding(todayISO())}
            >
              Today
            </button>
          </div>
        </div>

        {count > 0 && (
          <div className="mb-4">
            <h3 className="text-base font-semibold mb-2">Reports for this date</h3>
            <div
              role="region"
              aria-label="Reports for this date"
              style={{
                border: "1px solid var(--rule)",
                borderRadius: 12,
                background: "var(--surface)",
                overflow: "hidden",
              }}
            >
              {reports.map((r, index) => (
                <button
                  key={r.id}
                  type="button"
                  className="w-full text-left"
                  style={{
                    minHeight: 56,
                    padding: "10px 12px",
                    border: 0,
                    borderBottom:
                      index === reports.length - 1 ? 0 : "1px solid var(--rule)",
                    background: "transparent",
                    color: "var(--text)",
                  }}
                  data-testid={`landing-report-${r.id}`}
                  onClick={() => openReport(r.id)}
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 flex-1">
                      <span className="font-semibold text-base block break-words">
                        {r.site || "No site"}
                      </span>
                      <span
                        className="text-sm mt-0.5 block break-words"
                        style={{ color: "var(--muted)" }}
                      >
                        {[r.project, shiftLabel(r.shift)].filter(Boolean).join(" · ")}
                      </span>
                      <span
                        className="text-xs mt-0.5 block"
                        style={{ color: "var(--muted)" }}
                      >
                        {SYNC_TEXT[r.syncState] ?? "Saved on phone"}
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
              ))}
            </div>
          </div>
        )}

        <button
          type="button"
          data-testid="new-report-date"
          className="w-full font-display text-2xl"
          style={{
            minHeight: 64,
            borderRadius: 14,
            background: "var(--accent)",
            color: "var(--on-accent)",
            border: 0,
          }}
          onClick={() => setSheetOpen(true)}
        >
          New report for this date
        </button>

        {prev ? (
          <>
            <button
              type="button"
              data-testid="copy-from-yesterday"
              className="chip w-full justify-center mt-2"
              onClick={() => void copyFromPrev()}
            >
              Copy from {fmtDay(prev.date)} · {prev.site || "last site"} →
            </button>
            <button
              type="button"
              className={`chip mt-2 ${carryWip ? "on" : ""}`}
              aria-pressed={carryWip}
              data-testid="carry-wip"
              onClick={() => setCarryWip((v) => !v)}
            >
              <Icon name={carryWip ? "check" : "plus"} size={16} />
              Include work in progress
            </button>
            <p className="text-xs mt-3" style={{ color: "var(--muted)" }}>
              Copy carries project, site, workforce and equipment. Never weather,
              time lost, materials, visitors, instructions, toolbox or photos.
              Work in progress is carried only when the chip above is on.
            </p>
          </>
        ) : (
          <p className="text-sm mt-3" style={{ color: "var(--muted)" }}>
            No earlier report to copy from. Pick a site above to start.
          </p>
        )}
      </div>

      <NewReportSheet
        opened={sheetOpen}
        onClosed={() => setSheetOpen(false)}
        defaultDate={date}
        defaultSite={prev?.site ?? ""}
        defaultProject={prev?.project ?? ""}
        onCreated={(report) => openReport(report.id)}
        onOpenExisting={(id) => openReport(id)}
      />
    </div>
  );
}
