/* New report sheet — site (required), project, date, shift and template.
   One active report per (siteKey, date, shift); a clash offers Open existing
   or a night shift. Creating opens #/report/:id. */
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import {
  bumpMemo,
  createReport,
  db,
  todayISO,
  type MemoRow,
  type Report,
} from "../db";
import { fmtDay, fmtDate } from "../lib/format";
import { normaliseShift, shiftLabel, type Shift } from "../lib/siteKey";
import { SheetWrap } from "../components/SheetWrap";
import { RadioChips, type RadioChipOption } from "../components/RadioChips";
import { Icon } from "../icons";

const SHIFT_OPTIONS: readonly RadioChipOption<Shift>[] = [
  { value: "day", label: shiftLabel("day"), testId: "new-report-shift-day" },
  { value: "night", label: shiftLabel("night"), testId: "new-report-shift-night" },
];

const TEMPLATE_OPTIONS: readonly RadioChipOption<"blank" | "copy">[] = [
  { value: "blank", label: "Blank", testId: "new-report-blank" },
  { value: "copy", label: "Copy last at this site", testId: "new-report-copy" },
];

function ranked(memo: MemoRow[] | undefined): string[] {
  return (memo ?? [])
    .slice()
    .sort((a, b) => b.uses - a.uses || b.lastUsed - a.lastUsed)
    .map((m) => m.value);
}

export function NewReportSheet({
  opened,
  onClosed,
  defaultDate,
  defaultSite = "",
  defaultProject = "",
  onCreated,
  onOpenExisting,
}: {
  opened: boolean;
  onClosed: () => void;
  defaultDate?: string;
  defaultSite?: string;
  defaultProject?: string;
  onCreated: (report: Report) => void;
  onOpenExisting: (id: string) => void;
}) {
  const siteMemo = useLiveQuery(
    () => db.memo.where("kind").equals("site").toArray(),
    [],
    [] as MemoRow[]
  );
  const projMemo = useLiveQuery(
    () => db.memo.where("kind").equals("project").toArray(),
    [],
    [] as MemoRow[]
  );
  const sites = ranked(siteMemo);
  const projects = ranked(projMemo);

  const [site, setSite] = useState("");
  const [project, setProject] = useState("");
  const [date, setDate] = useState(todayISO());
  const [shift, setShift] = useState<Shift>("day");
  const [template, setTemplate] = useState<"blank" | "copy">("blank");
  const [error, setError] = useState<string | null>(null);
  const [clash, setClash] = useState<{ existingId: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    setSite(defaultSite);
    setProject(defaultProject || projects[0] || "");
    setDate(defaultDate || todayISO());
    setShift("day");
    setTemplate("blank");
    setError(null);
    setClash(null);
    setBusy(false);
    // Only reset when the sheet opens; memo lists load asynchronously.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, defaultDate, defaultSite, defaultProject]);

  const start = async (shiftOverride?: Shift) => {
    if (busy) return;
    const chosenShift = normaliseShift(shiftOverride ?? shift);
    if (!site.trim()) {
      setError("Choose or type a site first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await createReport({
        project,
        site,
        date,
        shift: chosenShift,
        template,
      });
      if (res.ok) {
        if (res.report.project) void bumpMemo("project", res.report.project);
        void bumpMemo("site", res.report.site);
        onClosed();
        onCreated(res.report);
        return;
      }
      if (res.reason === "slot_taken") {
        setShift(chosenShift);
        setClash({ existingId: res.existingId });
      } else {
        setError("Choose or type a site first.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="New report">
      <span className="font-display text-2xl block mb-3">New report</span>

      {clash ? (
        <div data-testid="new-report-clash">
          <p className="font-semibold mb-1">
            {site.trim()} already has a {normaliseShift(shift)} report for {fmtDate(date)}
          </p>
          <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
            One active report per site, date and shift. Open the existing one, or
            change the shift to night.
          </p>
          <button
            type="button"
            className="w-full font-display text-xl mb-2"
            style={{
              minHeight: 56,
              borderRadius: 14,
              background: "var(--accent)",
              color: "var(--on-accent)",
              border: 0,
            }}
            data-testid="clash-open-existing"
            onClick={() => {
              const id = clash.existingId;
              onClosed();
              onOpenExisting(id);
            }}
          >
            Open existing
          </button>
          {normaliseShift(shift) === "day" && (
            <button
              type="button"
              className="chip w-full justify-center mb-2"
              data-testid="clash-use-night"
              onClick={() => {
                setClash(null);
                void start("night");
              }}
            >
              Use night shift
            </button>
          )}
          <button
            type="button"
            className="chip w-full justify-center"
            data-testid="clash-cancel"
            onClick={() => setClash(null)}
          >
            Cancel
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div>
            <label htmlFor="nr-site" className="font-display text-lg block mb-1">
              Site
            </label>
            {sites.length > 0 && (
              <div className="flex gap-2 flex-wrap mb-2">
                {sites.slice(0, 4).map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={`chip ${site === s ? "on" : ""}`}
                    aria-pressed={site === s}
                    data-testid={`nr-site-chip-${s}`}
                    onClick={() => {
                      setSite(s);
                      setError(null);
                    }}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            <input
              id="nr-site"
              type="text"
              list="nr-site-options"
              value={site}
              onChange={(e) => {
                setSite(e.target.value);
                setError(null);
              }}
              className="btn-56 w-full px-4 text-left"
              placeholder="Pick or type a site"
              data-testid="new-report-site"
              autoComplete="off"
            />
            <datalist id="nr-site-options">
              {sites.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </div>

          <div>
            <label htmlFor="nr-project" className="font-display text-lg block mb-1">
              Project
            </label>
            <input
              id="nr-project"
              type="text"
              list="nr-project-options"
              value={project}
              onChange={(e) => setProject(e.target.value)}
              className="btn-56 w-full px-4 text-left"
              placeholder="Project name"
              data-testid="new-report-project"
              autoComplete="off"
            />
            <datalist id="nr-project-options">
              {projects.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </div>

          <div>
            <label htmlFor="nr-date" className="font-display text-lg block mb-1">
              Date
            </label>
            <input
              id="nr-date"
              type="date"
              value={date}
              onChange={(e) => e.target.value && setDate(e.target.value)}
              className="btn-56 w-full px-4"
              data-testid="new-report-when"
            />
            <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
              {fmtDay(date)} · night shift keeps the date the supervisor chose
            </p>
          </div>

          <div>
            <span className="font-display text-lg block mb-1">Shift</span>
            <RadioChips
              label="Shift"
              value={shift}
              options={SHIFT_OPTIONS}
              onChange={(s) => {
                setShift(s);
                setClash(null);
              }}
            />
          </div>

          <div>
            <span className="font-display text-lg block mb-1">Start from</span>
            <RadioChips
              label="Start from"
              value={template}
              options={TEMPLATE_OPTIONS}
              onChange={setTemplate}
            />
            <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
              Copy carries workforce and equipment only. Never weather, time lost,
              materials, visitors, instructions, toolbox or photos.
            </p>
          </div>

          {error && (
            <p role="alert" className="flex items-center gap-2 font-semibold" data-testid="new-report-error">
              <Icon name="warning" size={18} /> {error}
            </p>
          )}

          <button
            type="button"
            className="w-full font-display text-xl"
            style={{
              minHeight: 64,
              borderRadius: 14,
              background: "var(--accent)",
              color: "var(--on-accent)",
              border: 0,
              opacity: busy ? 0.7 : 1,
            }}
            data-testid="new-report-start"
            disabled={busy}
            onClick={() => void start()}
          >
            Start report
          </button>
        </div>
      )}
    </SheetWrap>
  );
}
