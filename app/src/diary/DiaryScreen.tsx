/* The diary form — one scrolling page in paper order, sticky summary strip
   and action bar. All "less work" features live here. */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { assistantEnabled } from "../config";
import type { LossKey, Unit, WeatherKey } from "../config";
import { AssistantSheet } from "../assistant/AssistantSheet";
import {
  db,
  reportById,
  saveReportContent,
  updateReportSlot,
  shiftDate,
  todayISO,
  bumpMemo,
  getSetting,
  setSetting,
  type WorkforcePerson,
  type EquipmentRow,
  type MaterialRow,
  type MemoRow,
  type Report,
  type Shift,
  type SyncState,
} from "../db";
import { fmtDay, fmtFull, fmtTime, fmtDate, fmtBytes, fmtHours } from "../lib/format";
import { SEED } from "../seed";
import { registerFlush, clearFlush, flushNow } from "../lib/autosave";
import { importWithRecovery } from "../lib/lazy";
import { goAllReports, openReport, openDateLanding } from "../lib/route";
import { normaliseShift, shiftLabel } from "../lib/siteKey";
import { Icon } from "../icons";
import {
  SectionCard,
  TapeSlider,
  QtyStepper,
  Lined,
  ChipRow,
} from "../components/core";
import { ToolboxSection } from "./ToolboxSection";
import { WorkforceSection } from "./WorkforceSection";
import { PhotoSection } from "./PhotoSection";
import { SmartSiteInput } from "./SmartSiteInput";
import { showUndo, clearUndo } from "../components/undo";
import { tick } from "../lib/haptics";
import { SheetWrap } from "../components/SheetWrap";
import { RadioChips, type RadioChipOption } from "../components/RadioChips";
import { withTransition } from "../lib/vt";
import { MovementSheet } from "../register/MovementSheet";
import type { StockItem, StockLocation } from "../register/types";
import { matchStockItem, pickLocation, submitLocation, issueStatusText } from "./stockLink";
import { loadSession, roleCan } from "../cloud/api";
import { submitReportToCloud } from "../cloud/outbox";

/* ---- label maps (single definition) ---- */
const SHIFT_OPTIONS: readonly RadioChipOption<Shift>[] = [
  { value: "day", label: shiftLabel("day"), testId: "report-shift-day" },
  { value: "night", label: shiftLabel("night"), testId: "report-shift-night" },
];
export const WEATHER_LABELS: { key: WeatherKey; label: string; icon: string }[] = [
  { key: "clear", label: "Clear", icon: "clear" },
  { key: "partly", label: "Partly cloudy", icon: "partly" },
  { key: "overcast", label: "Overcast", icon: "overcast" },
  { key: "showers", label: "Showers", icon: "showers" },
  { key: "heavy", label: "Heavy rain", icon: "heavy" },
  { key: "storm", label: "Storm", icon: "storm" },
];
export const LOSS_LABELS: { key: LossKey; label: string; icon: string }[] = [
  { key: "none", label: "No time lost", icon: "none" },
  { key: "rain", label: "Rain", icon: "lossRain" },
  { key: "breakdown", label: "Breakdown", icon: "breakdown" },
  { key: "materials", label: "Late materials", icon: "lateMaterials" },
  { key: "utilities", label: "Power/water cut", icon: "utilities" },
  { key: "access", label: "Site access", icon: "access" },
  { key: "other", label: "Other", icon: "lossOther" },
];
export const UNITS: Unit[] = [
  "tonnes", "bags", "loads", "pcs", "lengths", "m³", "gal", "rolls", "kg",
];
const wLabel = (w: WeatherKey | null) =>
  WEATHER_LABELS.find((x) => x.key === w)?.label ?? "—";
const lossLabel = (l: LossKey | null) =>
  LOSS_LABELS.find((x) => x.key === l)?.label ?? "—";
const isPM = () => new Date().getHours() >= 12;
const compact = (parts: (string | false | null | undefined)[]) =>
  parts.filter(Boolean).join(" · ") || "—";
const firstLine = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 42 ? `${line.slice(0, 41)}…` : line;
};

/** Memo-ranked values first, then the full seed catalogue (6.2). */
function catalogue(used: string[], seed: readonly string[]): string[] {
  return [...new Set([...used, ...seed])];
}

const SECTION_IDS = [
  "sec-project",
  "sec-weather",
  "sec-lost",
  "sec-equipment",
  "sec-materials",
  "sec-workforce",
  "sec-wip",
  "sec-visitors",
  "sec-instructions",
  "sec-toolbox",
  "sec-photos",
  "sec-recorded",
];

function toggle(
  open: Record<string, boolean>,
  setOpen: (f: (o: Record<string, boolean>) => Record<string, boolean>) => void,
  id: string
) {
  tick();
  setOpen((o) => ({ ...o, [id]: !o[id] }));
}

/* =================== small building blocks =================== */

/** Sticky back bar — always directly under the app header, outside the
 *  collapsible sections. Visible text, never an icon-only control. */
function ReportBar({ report, onBack }: { report: Report; onBack: () => void }) {
  return (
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
        onClick={onBack}
      >
        ← All reports
      </button>
      <h2
        tabIndex={-1}
        data-screen-heading
        className="font-display text-base leading-tight min-w-0 break-words"
        style={{ color: "var(--on-band)" }}
      >
        {report.site || "No site"} · {fmtFull(report.date)}
        <span className="block text-xs font-normal opacity-80">
          {shiftLabel(report.shift)}
        </span>
      </h2>
    </div>
  );
}

/* In the editor the arrows open the day landing for the neighbouring date;
   the date field changes this report's slot (and checks for a clash). */
function DateNav({
  date,
  onChangeDate,
  onOpenDate,
}: {
  date: string;
  onChangeDate: (d: string) => void;
  onOpenDate: (d: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn-56 text-2xl"
          aria-label="Previous day"
          onClick={() => {
            tick();
            onOpenDate(shiftDate(date, -1));
          }}
        >
          ‹
        </button>
        <input
          type="date"
          value={date}
          onChange={(e) => e.target.value && onChangeDate(e.target.value)}
          aria-label="Date"
          className="btn-56 flex-1 min-w-0 px-2"
          style={{ fontSize: 16 }}
        />
        <button
          type="button"
          className="btn-56 text-2xl"
          aria-label="Next day"
          onClick={() => {
            tick();
            onOpenDate(shiftDate(date, 1));
          }}
        >
          ›
        </button>
      </div>
      <button
        type="button"
        className="chip self-start"
        onClick={() => {
          tick();
          onOpenDate(todayISO());
        }}
      >
        Today
      </button>
    </div>
  );
}

function SummaryNum({
  label,
  value,
  hrs,
}: {
  label: string;
  value: number;
  hrs?: boolean;
}) {
  return (
    <span className="whitespace-nowrap">
      {label}{" "}
      <b className="num">
        <span key={value} className="roll">
          {hrs ? fmtHours(Number(value.toFixed(1))) : String(value)}
        </span>
      </b>
    </span>
  );
}

function WeatherStatus({ w }: { w: WeatherKey | null }) {
  if (!w) return <span>—</span>;
  const label = wLabel(w);
  const icon = WEATHER_LABELS.find((x) => x.key === w)?.icon ?? "clear";
  return (
    <span className="inline-flex items-center gap-1">
      <Icon name={icon} size={16} /> {label}
    </span>
  );
}

function Tile({
  children,
  id,
  selected,
  onPick,
  label,
  tabIndex,
  onKeyDown,
}: {
  children: React.ReactNode;
  id: string;
  selected: boolean;
  onPick: () => void;
  label: string;
  tabIndex: number;
  onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      id={id}
      role="radio"
      aria-checked={selected}
      aria-label={label}
      tabIndex={tabIndex}
      onKeyDown={onKeyDown}
      onClick={() => {
        tick();
        onPick();
      }}
      className="chip wx-tile min-w-0"
    >
      {children}
    </button>
  );
}

function WeatherPicker({
  label,
  value,
  onChange,
  pulse,
}: {
  label: string;
  value: WeatherKey | null;
  onChange: (w: WeatherKey) => void;
  pulse?: boolean;
}) {
  const slug = label.replace(/[^a-z]/gi, "").toLowerCase();
  const checked = WEATHER_LABELS.findIndex((x) => x.key === value);
  const tabStop = checked >= 0 ? checked : 0;
  const [focusKey, setFocusKey] = useState<WeatherKey | null>(null);
  useEffect(() => {
    if (!focusKey) return;
    document.getElementById(`wx-${slug}-${focusKey}`)?.focus();
    setFocusKey(null);
  }, [focusKey, slug]);
  const move = (index: number, delta: number) => {
    const next = (index + delta + WEATHER_LABELS.length) % WEATHER_LABELS.length;
    onChange(WEATHER_LABELS[next].key);
    setFocusKey(WEATHER_LABELS[next].key);
  };
  return (
    <div role="radiogroup" aria-label={`Weather ${label}`} className="wx-picker">
      <div
        className={`wx-rail ${pulse ? "pulse-soft" : ""}`}
        data-filled={!!value}
        aria-hidden="true"
        data-testid={`weather-rail-${slug}`}
      >
        <span className="wx-rail-pulse" aria-hidden="true" />
        <Icon name={label === "A.M." ? "sun" : "moon"} size={18} />
        <span className="wx-rail-label">{label === "A.M." ? "AM" : "PM"}</span>
        <span className="wx-rail-check">
          <Icon name="check" size={12} />
        </span>
      </div>
      <div className="wx-grid">
        {WEATHER_LABELS.map((item, index) => (
          <Tile
            key={item.key}
            id={`wx-${slug}-${item.key}`}
            label={`${label} ${item.label}`}
            selected={value === item.key}
            tabIndex={index === tabStop ? 0 : -1}
            onPick={() => onChange(item.key)}
            onKeyDown={(e) => {
              const delta =
                e.key === "ArrowRight" || e.key === "ArrowDown"
                  ? 1
                  : e.key === "ArrowLeft" || e.key === "ArrowUp"
                    ? -1
                    : 0;
              if (!delta) return;
              e.preventDefault();
              move(index, delta);
            }}
          >
            <Icon name={item.icon} size={28} duo />
            <span className="wx-tile-label">{item.label}</span>
          </Tile>
        ))}
      </div>
    </div>
  );
}

function WeatherSummary({ weather }: { weather: { am: WeatherKey | null; pm: WeatherKey | null } }) {
  const part = (tag: string, value: WeatherKey | null) => {
    const item = WEATHER_LABELS.find((x) => x.key === value);
    return (
      <span className={`wx-summary-part ${item ? "" : "wx-summary-empty"}`}>
        <span className="wx-summary-tag">{tag}</span>
        {item ? (
          <>
            <Icon name={item.icon} size={16} />
            <span className="wx-summary-label">{item.label}</span>
          </>
        ) : (
          <span className="wx-summary-empty">—</span>
        )}
      </span>
    );
  };
  return (
    <span className="wx-summary" data-testid="weather-summary">
      {part("AM", weather.am)}
      {part("PM", weather.pm)}
    </span>
  );
}

/** Input with last-used chips above it; typing is the fallback. [LESS-WORK] */
function MemoInput({
  kind,
  label,
  value,
  suggestions,
  onChange,
  onCommit,
}: {
  kind: string;
  label: string;
  value: string;
  suggestions: string[];
  onChange: (v: string) => void;
  onCommit?: () => void;
}) {
  return (
    <div>
      <label className="font-display text-lg block mb-1" htmlFor={`mi-${kind}`}>
        {label}
      </label>
      <div className="flex gap-2 flex-wrap mb-1">
        {suggestions.slice(0, 5).map((s) => (
          <button
            key={s}
            type="button"
            className="chip"
            aria-label={`Use ${s} as ${label}`}
            onClick={() => {
              tick();
              onChange(s);
              void bumpMemo(kind, s);
              onCommit?.();
            }}
          >
            {s}
          </button>
        ))}
      </div>
      <input
        id={`mi-${kind}`}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => {
          void bumpMemo(kind, value);
          onCommit?.();
        }}
        className="btn-56 w-full px-4 text-left"
        placeholder="Type…"
      />
    </div>
  );
}

/** Small bottom sheet: single input + Done. For "Other…" entries. */
function OtherSheet({
  opened,
  onClosed,
  title,
  initial,
  onDone,
}: {
  opened: boolean;
  onClosed: () => void;
  title: string;
  initial: string;
  onDone: (v: string) => void;
}) {
  const [v, setV] = useState("");
  useEffect(() => {
    if (opened) setV(initial);
  }, [opened, initial]);
  return (
    <SheetWrap opened={opened} onClosed={onClosed} label={title}>
      <span className="font-display text-2xl mb-3 block">{title}</span>
      <input
        type="text"
        value={v}
        onChange={(e) => setV(e.target.value)}
        className="btn-56 w-full px-4 mb-3"
        aria-label={title}
      />
      <button
        type="button"
        style={{
          minHeight: 64,
          borderRadius: 14,
          background: "var(--accent)",
          color: "var(--on-accent)",
          border: 0,
        }}
        className="w-full font-display text-xl"
        onClick={() => {
          onClosed();
          if (v.trim()) onDone(v.trim());
        }}
      >
        Done
      </button>
    </SheetWrap>
  );
}

/* =================== the screen =================== */

type SlotSnapshot = { project: string; site: string; date: string; shift: Shift };

function slotOf(r: Report): SlotSnapshot {
  return {
    project: r.project.trim(),
    site: r.site.trim(),
    date: r.date,
    shift: normaliseShift(r.shift),
  };
}

export function DiaryScreen({ reportId }: { reportId: string }) {
  const [r, setR] = useState<Report | null>(null);
  const [mode, setMode] = useState<"loading" | "ready" | "missing">("loading");
  /* Last slot this tab loaded or wrote. Autosave compares against this, not
     against the current row, so a stale tab's content save never writes slot
     fields changed by another tab. */
  const slotRef = useRef<SlotSnapshot | null>(null);
  const [clash, setClash] = useState<{
    existingId: string;
    project: string;
    site: string;
    date: string;
    shift: Shift;
  } | null>(null);
  const [slotNote, setSlotNote] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState("Saved on phone");
  const [open, setOpen] = useState<Record<string, boolean>>({ "sec-project": true });
  const [pdfSheet, setPdfSheet] = useState<{ name: string; bytes: number; pages: number } | null>(null);
  const [recordedError, setRecordedError] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfWarning, setPdfWarning] = useState<string[] | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState("");

  const announceSaveStatus = useCallback((ok: boolean) => {
    if (ok) {
      setSaveStatus("Saved");
      window.setTimeout(() => setSaveStatus(""), 1500);
    } else {
      setSaveStatus("Not saved");
      window.setTimeout(() => setSaveStatus(""), 4000);
    }
  }, []);
  const [building, setBuilding] = useState(false);
  const [carryWip, setCarryWip] = useState(false);
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [otherSheet, setOtherSheet] = useState<null | "equipment" | "material" | "visitor">(null);
  const [takeStock, setTakeStock] = useState<{
    item: StockItem;
    location: StockLocation;
    qty?: number;
  } | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const closeAssistant = useCallback(() => setAssistantOpen(false), []);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitNote, setSubmitNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const cloudSession = useMemo(() => loadSession(), []);
  const savedTimer = useRef<number | undefined>(undefined);
  const deletingRef = useRef(false);

  const SAVE_ERROR =
    "Not saved — storage problem. Export the PDF now to keep your work.";

  /* Slot fields (project, site, date, shift) are written only through
     updateReportSlot(). Content goes through saveReportContent(). Both run
     from the same debounced save so the UI stays instant. */
  const persistReport = useCallback(
    async (next: Report, opts?: { syncState?: SyncState }) => {
      const stored = await db.reports.get(next.id);
      if (!stored) return;
      const storedShift = normaliseShift(stored.shift);
      const last = slotRef.current;
      const slotChanged =
        !last ||
        next.project.trim() !== last.project ||
        next.site.trim() !== last.site ||
        next.date !== last.date ||
        normaliseShift(next.shift) !== last.shift;

      let effective: Report = next;
      if (slotChanged) {
        const res = await updateReportSlot(next.id, {
          project: next.project,
          site: next.site,
          date: next.date,
          shift: normaliseShift(next.shift),
        });
        if (!res.ok) {
          slotRef.current = slotOf(stored);
          if (res.reason === "slot_taken") {
            const reverted: Report = {
              ...next,
              project: stored.project,
              site: stored.site,
              siteKey: stored.siteKey,
              siteKeyVersion: stored.siteKeyVersion,
              date: stored.date,
              shift: storedShift,
            };
            setR((cur) => (cur && cur.id === stored.id ? { ...cur, ...reverted } : cur));
            setClash({
              existingId: res.existingId,
              project: next.project,
              site: next.site,
              date: next.date,
              shift: normaliseShift(next.shift),
            });
            await saveReportContent(reverted, opts);
            return;
          }
          if (res.reason === "site_required") {
            const reverted: Report = {
              ...next,
              project: stored.project,
              site: stored.site,
              siteKey: stored.siteKey,
              siteKeyVersion: stored.siteKeyVersion,
            };
            setR((cur) => (cur && cur.id === stored.id ? { ...cur, ...reverted } : cur));
            setSlotNote("A site is required — the previous site was kept.");
            await saveReportContent(reverted, opts);
            return;
          }
          return;
        }
        slotRef.current = slotOf(res.report);
        effective = {
          ...next,
          project: res.report.project,
          site: res.report.site,
          siteKey: res.report.siteKey,
          siteKeyVersion: res.report.siteKeyVersion,
          date: res.report.date,
          shift: res.report.shift,
        };
        setR((cur) =>
          cur && cur.id === stored.id
            ? {
                ...cur,
                project: res.report.project,
                site: res.report.site,
                siteKey: res.report.siteKey,
                siteKeyVersion: res.report.siteKeyVersion,
                date: res.report.date,
                shift: res.report.shift,
              }
            : cur
        );
      }
      setSlotNote(null);
      await saveReportContent(effective, opts);
    },
    []
  );

  registerFlush(async () => {
    window.clearTimeout(savedTimer.current);
    savedTimer.current = undefined;
    if (!r || deletingRef.current) return;
    try {
      await persistReport(r);
      setSavedAt(`Saved on phone · ${fmtTime(Date.now())}`);
      setSaveError(null);
      announceSaveStatus(true);
    } catch {
      setSaveError(SAVE_ERROR);
      announceSaveStatus(false);
    }
  });
  useEffect(() => {
    return () => {
      /* Leaving the editor (route change or unmount): flush the pending
         400 ms save before the screen's flush closure disappears. */
      void flushNow();
      clearFlush();
    };
  }, []);

  /* ---- load by report id ---- */
  useEffect(() => {
    let alive = true;
    setMode("loading");
    setClash(null);
    setSlotNote(null);
    void (async () => {
      const found = await reportById(reportId);
      if (!alive) return;
      if (found) {
        slotRef.current = slotOf(found);
        setR(found);
        setMode("ready");
      } else {
        slotRef.current = null;
        setR(null);
        setMode("missing");
      }
    })();
    return () => {
      alive = false;
    };
  }, [reportId]);

  /* Title follows the loaded report's date. */
  useEffect(() => {
    if (r) document.title = `Site diary — ${fmtFull(r.date)}`;
  }, [r?.date]);

  /* ---- autosave (400 ms debounce, content fields + slot guard) ---- */
  const saveSoon = useCallback(
    (report: Report) => {
      window.clearTimeout(savedTimer.current);
      savedTimer.current = window.setTimeout(async () => {
        try {
          await persistReport(report);
          const asked = await getSetting<boolean>("persistAsked");
          if (!asked) {
            void navigator.storage?.persist?.();
            await setSetting("persistAsked", true);
          }
          setSavedAt(`Saved on phone · ${fmtTime(Date.now())}`);
          setSaveError(null);
          announceSaveStatus(true);
        } catch {
          /* Never claim a save that did not happen. */
          setSaveError(SAVE_ERROR);
          announceSaveStatus(false);
        }
      }, 400);
    },
    [announceSaveStatus, persistReport]
  );

  useEffect(() => {
    if (!saveError) return;
    const storageKey = "site-diary-persist-failure";
    try {
      localStorage.setItem(storageKey, String(Date.now()));
    } catch {
      /* ignore when persistent storage is unavailable */
    }
  }, [saveError]);

  const saveNow = useCallback(async () => {
    if (!r) return;
    try {
      await persistReport(r);
      setSaveError(null);
      announceSaveStatus(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : "storage problem";
      setSaveError(message);
      announceSaveStatus(false);
    }
  }, [r, announceSaveStatus, persistReport]);

  /* Content edits only; never writes slot fields. */
  const update = useCallback(
    (patch: ((r0: Report) => Partial<Report>) | Partial<Report>) => {
      clearUndo();
      setR((old) => {
        if (!old) return old;
        const p = typeof patch === "function" ? patch(old) : patch;
        const next = { ...old, ...p, updatedAt: Date.now() };
        saveSoon(next);
        return next;
      });
    },
    [saveSoon]
  );

  /* Assistant tidy/summarise draft accepted into the notes field: one edit,
     one Undo that puts the original text back. */
  const useAssistantNote = useCallback(
    (next: string, previous: string) => {
      update({ wip: next });
      showUndo({
        key: Date.now(),
        msg: "Notes tidied by assistant",
        fn: () => {
          update({ wip: previous });
          clearUndo();
        },
      });
    },
    [update]
  );

  /* Slot edits: project, site, date, shift. Persisted through
     updateReportSlot() by the same debounced save; a clash reverts and
     opens the clash sheet. */
  const updateSlot = useCallback(
    (patch: Partial<Pick<Report, "project" | "site" | "date" | "shift">>) => {
      clearUndo();
      setClash(null);
      setR((old) => {
        if (!old) return old;
        const next = { ...old, ...patch, updatedAt: Date.now() };
        saveSoon(next);
        return next;
      });
    },
    [saveSoon]
  );

  /* ---- memo catalogues ---- */
  const eqMemo = useLiveQuery(() => db.memo.where("kind").equals("equipment").toArray(), []);
  const matMemo = useLiveQuery(() => db.memo.where("kind").equals("material").toArray(), []);
  const tradeMemo = useLiveQuery(() => db.memo.where("kind").equals("trade").toArray(), []);
  const projMemo = useLiveQuery(() => db.memo.where("kind").equals("project").toArray(), []);
  const siteMemo = useLiveQuery(() => db.memo.where("kind").equals("site").toArray(), []);
  const recMemo = useLiveQuery(() => db.memo.where("kind").equals("recordedby").toArray(), []);
  const peopleMemo = useLiveQuery(() => db.memo.where("kind").equals("person").toArray(), []);

  /* ---- stock link (R4): read-only queries, no writes from the diary ---- */
  const stockItems = useLiveQuery(() => db.stockItems.toArray(), []);
  const stockLocations = useLiveQuery(() => db.stockLocations.toArray(), []);
  const stockBalances = useLiveQuery(() => db.stockBalances.toArray(), []);
  const linkedMovements = useLiveQuery(async () => {
    if (!r) return [];
    const linked = await db.stockMovements.where("reportId").equals(r.id).toArray();
    if (linked.length === 0) return linked;
    // Reversals do not carry reportId; fetch them by the issue they reverse.
    const reversals = await db.stockMovements
      .where("reversesId")
      .anyOf(linked.map((m) => m.id))
      .toArray();
    return [...linked, ...reversals];
  }, [r?.id]);
  const stockLinkFor = (m: MaterialRow) => {
    const item = matchStockItem(m, stockItems ?? []);
    if (!item) return null;
    const location = pickLocation(stockLocations ?? [], r?.siteKey);
    const status = r ? issueStatusText(linkedMovements ?? [], item.id, r.id) : null;
    return { item, location, status };
  };
  const balanceFor = (itemId: string, locationId: string) =>
    (stockBalances ?? []).find(
      (b) => b.itemId === itemId && b.locationId === locationId
    )?.onHand ?? 0;
  const renderStockLink = (m: MaterialRow) => {
    const link = stockLinkFor(m);
    if (!link) return null;
    return (
      <div className="flex items-center gap-2 flex-wrap mt-2">
        {link.location && (
          <button
            type="button"
            className="chip"
            data-testid={`mat-take-${m.id}`}
            onClick={() =>
              setTakeStock({
                item: link.item,
                location: link.location!,
                qty: m.qty > 0 ? m.qty : undefined,
              })
            }
          >
            Take from stock
          </button>
        )}
        {link.status && (
          <span className="text-sm" data-testid={`mat-stock-status-${m.id}`}>
            {link.status}
          </span>
        )}
      </div>
    );
  };

  const ranked = (memo: MemoRow[] | undefined): string[] =>
    (memo ?? [])
      .slice()
      .sort((a, b) => b.uses - a.uses || b.lastUsed - a.lastUsed)
      .map((m) => m.value);
  const metaOf = (memo: MemoRow[] | undefined, value: string) => memo?.find((m) => m.value === value)?.meta ?? {};
  const recName = ranked(recMemo)[0] ?? "";
  const photosCount = usePhotosCount(r ? r.id : "!loading");
  const eqCatalogue = catalogue(ranked(eqMemo), SEED.equipment.map((e) => e.name));
  const matCatalogue = catalogue(ranked(matMemo), SEED.materials.map((m) => m.name));
  const tradeCatalogue = catalogue(ranked(tradeMemo), SEED.trades.map((t) => t.name));
  const personSuggestions = ranked(peopleMemo);

  /* Live sync state (the mock uploader updates the row directly). */
  const liveSync = useLiveQuery(
    async () => (r ? (await db.reports.get(r.id))?.syncState : undefined),
    [r?.id]
  );
  const syncState = liveSync ?? r?.syncState ?? "draft";

  /* ---- submit to office (G29): diary + photos -> Worker, then a receipt ---- */
  const canSubmitDiary = !!r && !r.isSample && !!cloudSession && roleCan(cloudSession.user.role, "push");
  const submitToOffice = async () => {
    if (!r || submitBusy) return;
    const session = loadSession();
    if (!session) {
      setSubmitNote({ kind: "error", text: "Sign in on Sync & team first." });
      return;
    }
    const loc = submitLocation(stockLocations ?? [], r.siteKey, r.site);
    if (!loc) {
      setSubmitNote({
        kind: "error",
        text: "No matching site in the register. Add the site in the register with the same name first.",
      });
      return;
    }
    setSubmitBusy(true);
    setSubmitNote(null);
    try {
      await flushNow();
      const fresh = (await db.reports.get(r.id)) ?? r;
      const out = await submitReportToCloud(session, fresh, loc.id);
      if (!out.ok) {
        setSubmitNote({ kind: "error", text: out.error ?? "Could not submit this diary." });
      } else {
        const bits = [
          `Submitted to ${loc.name}`,
          `revision ${out.revision ?? 1}`,
          out.photos === 1 ? "1 photo" : `${out.photos} photos`,
          out.receiptId ? "receipt signed" : "receipt not signed",
        ];
        if (out.receiptError) bits.push(out.receiptError);
        setSubmitNote({ kind: "ok", text: bits.join(" · ") });
        setR((cur) => (cur && cur.id === fresh.id ? { ...cur, syncState: "uploaded" } : cur));
      }
    } catch {
      setSubmitNote({ kind: "error", text: "Could not submit — check your connection and try again." });
    } finally {
      setSubmitBusy(false);
    }
  };

  const deleteSample = () => {
    if (!r) return;
    const deleted = r;
    deletingRef.current = true;
    window.clearTimeout(savedTimer.current);
    savedTimer.current = undefined;
    void db.reports.delete(deleted.id);
    showUndo({
      key: Date.now(),
      msg: "Sample report deleted",
      fn: () => {
        void db.reports.put(deleted);
        clearUndo();
      },
    });
    goAllReports();
  };

  /* ---- summary numbers ---- */
  const summary = useMemo(() => {
    if (!r) return { people: 0, named: 0, unnamed: 0, hours: 0, deliveries: 0, lost: 0 };
    const people = r.workforce.a.length + r.workforce.b.length;
    const named = [...r.workforce.a, ...r.workforce.b].filter((p) => p.name.trim()).length;
    return {
      people,
      named,
      unnamed: people - named,
      hours: r.equipment.reduce((n, e) => n + e.hours, 0),
      deliveries: r.materials.length,
      lost: r.timeLost.reason === "none" ? 0 : r.timeLost.hours,
    };
  }, [r]);

  /* ---- add / delete rows ---- */
  const addEquipmentRow = (name: string) => {
    const meta = metaOf(eqMemo, name);
    const hours = meta.hours ?? defaultHours(name);
    update((old) => ({
      equipment: [...old.equipment, { id: crypto.randomUUID(), name, hours }],
    }));
    void bumpMemo("equipment", name, { hours });
    tick();
  };
  const addMaterialRow = (name: string, unit?: Unit) => {
    const meta = metaOf(matMemo, name);
    const seedUnit = SEED.materials.find((m) => m.name === name)?.unit;
    const rowUnit = unit ?? (meta.unit as Unit) ?? seedUnit ?? "loads";
    const match = matchStockItem({ name, unit: rowUnit }, stockItems ?? []);
    update((old) => ({
      materials: [
        ...old.materials,
        {
          id: crypto.randomUUID(),
          name,
          qty: meta.qty ?? 0,
          unit: rowUnit,
          ...(match ? { stockItemId: match.id } : {}),
        },
      ],
    }));
    void bumpMemo("material", name);
    tick();
  };
  const addPerson = (grp: "a" | "b", name: string, role: string) => {
    const person: WorkforcePerson = {
      id: crypto.randomUUID(),
      name: name.trim(),
      role: role.trim(),
    };
    update((old) => ({
      workforce: {
        ...old.workforce,
        [grp]: [...old.workforce[grp], person],
      },
    }));
    void bumpMemo("person", person.name);
    void bumpMemo("trade", person.role);
    tick();
  };

  const editPerson = (grp: "a" | "b", id: string, name: string, role: string) => {
    update((old) => ({
      workforce: {
        ...old.workforce,
        [grp]: old.workforce[grp].map((p) =>
          p.id === id ? { ...p, name: name.trim(), role: role.trim() } : p
        ),
      },
    }));
    void bumpMemo("person", name);
    void bumpMemo("trade", role);
    tick();
  };

  /* Delete is immediate; Undo restores the row at its original position. */
  const deleteRow = (list: "equipment" | "materials", id: string) => {
    if (!r) return;
    const rows = list === "equipment" ? r.equipment : r.materials;
    const index = rows.findIndex((x) => x.id === id);
    if (index < 0) return;
    const row = rows[index]!;
    const rowName = row.name;

    const remove = (old: Report): Partial<Report> =>
      list === "equipment"
        ? { equipment: old.equipment.filter((x) => x.id !== id) }
        : { materials: old.materials.filter((x) => x.id !== id) };

    const restore = (old: Report): Partial<Report> => {
      if (list === "equipment") {
        const next = [...old.equipment];
        next.splice(index, 0, row as EquipmentRow);
        return { equipment: next };
      }
      const next = [...old.materials];
      next.splice(index, 0, row as MaterialRow);
      return { materials: next };
    };

    update(remove);
    showUndo({
      key: Date.now(),
      msg: `${rowName} removed — tap Undo to restore`,
      fn: () => {
        update(restore);
        clearUndo();
      },
    });
  };

  const deletePerson = (grp: "a" | "b", id: string) => {
    if (!r) return;
    const index = r.workforce[grp].findIndex((p) => p.id === id);
    if (index < 0) return;
    const person = r.workforce[grp][index]!;
    const wasPresent = r.toolbox?.presentIds.includes(id) ?? false;
    const label = person.name.trim() || person.role;

    const remove = (old: Report): Partial<Report> => ({
      workforce: {
        ...old.workforce,
        [grp]: old.workforce[grp].filter((p) => p.id !== id),
      },
      toolbox: old.toolbox
        ? {
            ...old.toolbox,
            presentIds: old.toolbox.presentIds.filter((pid) => pid !== id),
          }
        : null,
    });

    const restore = (old: Report): Partial<Report> => {
      const next = [...old.workforce[grp]];
      next.splice(index, 0, person);
      return {
        workforce: { ...old.workforce, [grp]: next },
        toolbox: old.toolbox
          ? {
              ...old.toolbox,
              presentIds: wasPresent
                ? [...new Set([...old.toolbox.presentIds, id])]
                : old.toolbox.presentIds,
            }
          : null,
      };
    };

    update(remove);
    showUndo({
      key: Date.now(),
      msg: `${label} removed — tap Undo to restore`,
      fn: () => {
        update(restore);
        clearUndo();
      },
    });
  };

  /* Stable callbacks let memoised equipment rows skip re-rendering while a
     tape drag updates its neighbour. */
  const deleteRowRef = useRef(deleteRow);
  deleteRowRef.current = deleteRow;
  const removeEquipment = useCallback(
    (id: string) => withTransition(() => deleteRowRef.current("equipment", id)),
    []
  );
  const setEquipmentHours = useCallback(
    (id: string, v: number) =>
      update((old) => ({
        equipment: old.equipment.map((row) =>
          row.id === id ? { ...row, hours: v } : row
        ),
      })),
    [update]
  );

  /* ---- work in progress chips ---- */
  const wipChips = SEED.wipChips;
  const instrChips = SEED.instructionChips;
  const visitorChips = SEED.visitorChips;
  const stampTime = (text: string, chip: string) =>
    (text && !text.endsWith("\n") ? text + "\n" : text) + `${fmtTime(Date.now())} ${chip} — `;

  /* ---- completeness (6.5) ---- */
  const complete = {
    weather: !!(r?.weather.am && r?.weather.pm),
    workforce: (r?.workforce.a.length ?? 0) + (r?.workforce.b.length ?? 0) > 0,
    wip: !!r?.wip.trim(),
    recorded: !!r?.recordedBy.trim(),
  };
  const sectionProgress = {
    project: (r?.project.trim() ? 0.5 : 0) + (r?.site.trim() ? 0.5 : 0),
    weather: (Number(!!r?.weather.am) + Number(!!r?.weather.pm)) / 2,
    lost: r?.timeLost.reason ? 1 : 0,
    equipment: r?.equipment.length ? 1 : 0,
    materials: r?.materials.length ? 1 : 0,
    workforce: complete.workforce ? 1 : 0,
    wip: complete.wip ? 1 : 0,
    visitors: r?.visitors.trim() ? 1 : 0,
    instructions: r?.instructions.trim() ? 1 : 0,
    toolbox: r?.toolbox?.topic ? 1 : 0,
    photos: photosCount > 0 ? 1 : 0,
    recorded: complete.recorded ? 1 : 0,
  };
  const isDone = (key: keyof typeof sectionProgress) => sectionProgress[key] === 1;
  const scrollTo = (id: string) => {
    setOpen((o) => ({ ...o, [id]: true }));
    window.setTimeout(() => {
      const el = document.getElementById(id);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.classList.remove("pulse-target");
      window.setTimeout(() => el.classList.add("pulse-target"), 60);
    }, 80);
  };

  /* ---- audit-aware PDF creation ---- */
  const missingCriticalSections = useCallback((): { id: string; label: string }[] => {
    if (!r) return [];
    const missing: { id: string; label: string }[] = [];
    if (!r.project.trim()) missing.push({ id: "sec-project", label: "Project" });
    if (!r.site.trim()) missing.push({ id: "sec-project", label: "Site" });
    if (!r.weather.am || !r.weather.pm) missing.push({ id: "sec-weather", label: "Weather" });
    if (r.workforce.a.length + r.workforce.b.length === 0) {
      missing.push({ id: "sec-workforce", label: "Workforce" });
    }
    if (!r.wip.trim()) missing.push({ id: "sec-wip", label: "Work in progress" });
    return missing;
  }, [r]);

  const doCreatePdf = async () => {
    if (!r) return;
    setRecordedError(false);
    setPdfError(null);
    setPdfWarning(null);
    setBuilding(true);
    try {
      // Lazy-load pdfmake + embedded fonts so first paint stays small. If the
      // chunk is stale or missing, recovery saves first, then reloads once.
      const { buildPdf } = await importWithRecovery(
        () => import("../pdf/build"),
        flushNow
      );
      const photos = await db.photos.where("reportId").equals(r.id).toArray();
      await bumpMemo("recordedby", r.recordedBy);
      if (r.project) await bumpMemo("project", r.project);
      if (r.site) await bumpMemo("site", r.site);
      for (const e of r.equipment) await bumpMemo("equipment", e.name, { hours: e.hours });
      for (const m of r.materials) await bumpMemo("material", m.name, { qty: m.qty, unit: m.unit });
      for (const p of [...r.workforce.a, ...r.workforce.b]) {
        await bumpMemo("person", p.name);
        await bumpMemo("trade", p.role);
      }

      /* Stamp the time BEFORE rendering so the first PDF prints it too. */
      const withStamp: Report = {
        ...r,
        recordedAt: r.recordedAt ?? Date.now(),
        syncState: r.syncState === "draft" ? "saved" : r.syncState,
      };
      const out = await buildPdf(withStamp, photos);
      setR(withStamp);
      await saveReportContent(withStamp, { syncState: withStamp.syncState });
      pdfBlobRef.current = out.blob;
      withTransition(() => setPdfSheet({ name: out.name, bytes: out.bytes, pages: out.pages }));
      tick();
      // The report is queued for the mock upload; try now if we are online.
      await flushNow();
    } catch (err) {
      setPdfError(
        err instanceof Error ? err.message : "Could not create the PDF. Try again."
      );
    } finally {
      setBuilding(false);
    }
  };

  const createPdf = () => {
    if (!r?.recordedBy.trim()) {
      setRecordedError(true);
      scrollTo("sec-recorded");
      return;
    }
    setRecordedError(false);
    const missing = missingCriticalSections();
    if (missing.length > 0 && !pdfWarning) {
      setPdfWarning(missing.map((m) => m.label));
      scrollTo(missing[0]!.id);
      return;
    }
    void doCreatePdf();
  };
  const pdfBlobRef = useRef<Blob | null>(null);

  /* Active-section highlight for the completeness chips (6.5). */
  useEffect(() => {
    if (mode !== "ready") return;
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveSection(visible[0].target.id);
      },
      { rootMargin: "-140px 0px -45% 0px", threshold: [0, 0.25] }
    );
    for (const id of SECTION_IDS) {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    }
    return () => io.disconnect();
  }, [mode, r?.id]);

  /* The bottom actions wait for the end of the report, so the bar never covers
     a section while it is being filled in. */
  const endRef = useRef<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = useState(false);
  useEffect(() => {
    const el = endRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setAtEnd(!!entry?.isIntersecting), {
      /* Show the bar when the end marker reaches the viewport edge. A negative
         bottom margin hid it at maximum scroll once the footer grew: the 1px
         marker sat inside the 8px cut and the user could not scroll further. */
      rootMargin: "0px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, [mode, r?.id]);

  /* photos + rows publish undo actions on a custom event */
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        key: number;
        msg: string;
        perform: () => void | Promise<void>;
      };
      showUndo({
        key: d.key,
        msg: d.msg,
        fn: () => {
          void d.perform();
          clearUndo();
        },
      });
    };
    window.addEventListener("diary-undo", handler);
    return () => window.removeEventListener("diary-undo", handler);
  }, []);

  const pdfFileName = () =>
    (pdfSheet?.name ?? "site-diary.pdf").replace(/[\\/:*?"<>|]+/g, "-");

  const savePdf = () => {
    const blob = pdfBlobRef.current;
    if (!blob) return;
    const name = pdfFileName();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    a.style.display = "none";
    /* iOS Safari ignores clicks on detached anchors and can ignore downloads
       for blob URLs, so the anchor must be in the document and a new tab is a
       safe second path to the PDF viewer / share sheet. */
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (/iPad|iPhone|iPod/.test(navigator.userAgent)) {
      window.open(url, "_blank", "noopener");
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const sharePdf = async () => {
    const blob = pdfBlobRef.current;
    if (!blob) return;
    const name = pdfFileName();
    try {
      const file = new File([blob], name, { type: "application/pdf" });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: name });
        return;
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      /* Some mobile browsers expose share but refuse PDF files; fall through
         to Save to phone instead of leaving the user with an error only. */
    }
    savePdf();
  };

  /* ==================== render ==================== */
  if (mode === "loading")
    return (
      <div className="max-w-3xl mx-auto">
        <div className="p-6 text-sm" style={{ color: "var(--muted)" }}>
          <p role="status">Loading diary…</p>
        </div>
      </div>
    );

  if (mode === "missing" || !r) {
    return (
      <div className="max-w-3xl mx-auto p-4">
        <div className="card p-4" id="newday-card">
          <h2
            className="font-display text-2xl mb-1"
            tabIndex={-1}
            data-screen-heading
          >
            Report not found
          </h2>
          <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
            This report is no longer on this phone. It may have been deleted.
          </p>
          <button
            type="button"
            className="chip"
            data-testid="all-reports"
            onClick={goAllReports}
          >
            ← All reports
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto">
      <ReportBar report={r} onBack={goAllReports} />
      <div className="sr-only" role="status" aria-live="polite" data-testid="save-status">
        {saveStatus}
      </div>
      {saveError && (
        <div
          role="alert"
          data-testid="persist-failure"
          className="fixed left-3 right-3 z-50 p-3 rounded-xl shadow-lg flex items-center gap-3"
          style={{
            top: "calc(var(--header-h, 96px) + 56px)",
            background: "var(--band)",
            color: "var(--on-band)",
          }}
        >
          <Icon name="warning" size={20} />
          <span className="text-sm font-semibold flex-1">{saveError}</span>
        </div>
      )}

      {/* sticky summary strip, directly under the report bar */}
      <div
        className="summary-strip sticky z-30"
        style={{ top: "calc(var(--header-h, 96px) + 56px)" }}
        data-testid="summary-strip"
      >
        <div className="px-3 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="metric whitespace-nowrap inline-flex items-center gap-2">
            People <b className="num"><span key={summary.people} className="roll">{summary.people}</span></b>
            <span className="badge-named" data-testid="named-count">{summary.named} Named</span>
            {summary.unnamed > 0 && (
              <span className="badge-named" data-testid="unnamed-count">{summary.unnamed} Unnamed</span>
            )}
          </span>
          <SummaryNum label="Equipment" value={summary.hours} hrs />
          <SummaryNum label="Deliveries" value={summary.deliveries} />
          <SummaryNum label="Time lost" value={summary.lost} hrs />
          <span
            className="ml-auto whitespace-nowrap text-xs inline-flex items-center gap-1 shrink-0"
            data-testid="sync-state"
            data-state={syncState}
          >
            <Icon
              name={
                syncState === "uploaded"
                  ? "cloudDone"
                  : syncState === "uploading"
                    ? "cloudUploading"
                    : "cloudSaved"
              }
              size={16}
            />
            {syncState === "uploaded"
              ? "Uploaded"
              : syncState === "uploading"
                ? "Uploading"
                : "Saved on phone"}
          </span>
        </div>
      </div>

      {r.isSample && (
        <div className="px-4 pt-3 flex items-center gap-3 flex-wrap">
          <span className="ribbon-sample">SAMPLE DATA</span>
          <span className="text-xs" style={{ color: "var(--muted)" }}>
            Fictional sample report. Any new day you start is clean.
          </span>
          <button
            type="button"
            data-testid="delete-sample"
            style={{
              borderRadius: 12,
              background: "var(--surface)",
              color: "var(--text)",
              border: "1px solid var(--rule)",
            }}
            className="chip font-display text-base"
            onClick={deleteSample}
          >
            Delete sample report
          </button>
        </div>
      )}

      <div className="px-3 pt-2 flex flex-col gap-3 pb-28">
        {(assistantEnabled() || canSubmitDiary) && (
          <div className="flex items-center gap-2 flex-wrap justify-end">
            {canSubmitDiary && (
              <button
                type="button"
                className="chip"
                data-testid="diary-submit"
                disabled={submitBusy}
                onClick={() => void submitToOffice()}
              >
                {submitBusy ? "Submitting…" : "Submit to office"}
              </button>
            )}
            {assistantEnabled() && (
              <button
                type="button"
                className="chip"
                data-testid="diary-assistant"
                onClick={() => setAssistantOpen(true)}
              >
                Assistant
              </button>
            )}
          </div>
        )}
        {submitNote && (
          <p
            className="text-sm"
            role={submitNote.kind === "error" ? "alert" : "status"}
            data-testid="diary-submit-note"
            data-state={submitNote.kind}
            style={{ color: submitNote.kind === "error" ? "var(--text)" : "var(--muted)" }}
          >
            {submitNote.text}
          </p>
        )}
        {/* 1. Project / Site / Day / Date -------------------------------- */}
        <SectionCard
          id="sec-project"
          title="Project / Date"
          icon="calendar"
          summary={compact([r.project, r.site])}
          done={isDone("project")}
          progress={sectionProgress.project}
          open={open["sec-project"]}
          onToggle={() => toggle(open, setOpen, "sec-project")}
        >
          <div className="flex flex-col gap-3">
            <MemoInput
              kind="project"
              label="Project"
              value={r.project}
              suggestions={ranked(projMemo)}
              onChange={(v) => updateSlot({ project: v })}
            />
            <div className="flex flex-col gap-1">
              <span className="text-sm font-semibold" style={{ color: "var(--muted)" }}>
                Site
              </span>
              <SmartSiteInput
                value={r.site}
                suggestions={ranked(siteMemo)}
                onChange={(v) => updateSlot({ site: v })}
              />
              {slotNote && (
                <p className="text-sm" role="status" data-testid="slot-note">
                  {slotNote}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-sm font-semibold" style={{ color: "var(--muted)" }}>
                Shift
              </span>
              <RadioChips
                label="Shift"
                value={normaliseShift(r.shift)}
                options={SHIFT_OPTIONS}
                onChange={(s) => updateSlot({ shift: s })}
              />
            </div>
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Day: <b style={{ color: "var(--text)" }}>{fmtDay(r.date)}</b> · {fmtDate(r.date)} ·{" "}
              {shiftLabel(r.shift)}
            </p>
            <DateNav
              date={r.date}
              onChangeDate={(d) => updateSlot({ date: d })}
              onOpenDate={(d) => openDateLanding(d)}
            />
          </div>
        </SectionCard>

        {/* 2. Weather ------------------------------------------------------ */}
        <SectionCard
          id="sec-weather"
          title="Weather"
          icon="partly"
          summary={<WeatherSummary weather={r.weather} />}
          done={isDone("weather")}
          progress={sectionProgress.weather}
          open={open["sec-weather"]}
          onToggle={() => toggle(open, setOpen, "sec-weather")}
        >
          <WeatherPicker
            label="A.M."
            value={r.weather.am}
            onChange={(v) => update({ weather: { ...r.weather, am: v } })}
          />
          <div className="h-3" />
          <WeatherPicker
            label="P.M."
            value={r.weather.pm}
            pulse={!r.weather.pm && isPM()}
            onChange={(v) => update({ weather: { ...r.weather, pm: v } })}
          />
        </SectionCard>

        {/* 3. Time lost ---------------------------------------------------- */}
        <SectionCard
          id="sec-lost"
          title="Time lost"
          icon="clock"
          summary={
            r.timeLost.reason
              ? `${lossLabel(r.timeLost.reason)} · ${r.timeLost.reason === "none" ? "0 h" : fmtHours(r.timeLost.hours)}`
              : "—"
          }
          done={isDone("lost")}
          progress={sectionProgress.lost}
          open={open["sec-lost"]}
          onToggle={() => toggle(open, setOpen, "sec-lost")}
        >
          <ReasonPicker
            value={r.timeLost.reason}
            onPick={(reason: LossKey) =>
              update({ timeLost: { reason, hours: reason === "none" ? 0 : r.timeLost.hours || 1 } })
            }
          />
          {r.timeLost.reason && r.timeLost.reason !== "none" && (
            <div className="mt-3">
              <span className="font-display text-lg">Hours</span>
              <TapeSlider
                label="Time lost hours"
                args={{
                  min: 0,
                  max: 24,
                  step: 0.5,
                  value: r.timeLost.hours,
                  unit: "h",
                  onChange: (v) => update({ timeLost: { ...r.timeLost, hours: v } }),
                }}
              />
            </div>
          )}
        </SectionCard>

        {/* 4. Equipment ---------------------------------------------------- */}
        <SectionCard
          id="sec-equipment"
          title="Equipment on site"
          icon="roller"
          summary={r.equipment.length ? `${r.equipment.length} machines · ${fmtHours(r.equipment.reduce((n, e) => n + e.hours, 0))}` : "—"}
          done={isDone("equipment")}
          progress={sectionProgress.equipment}
          open={open["sec-equipment"]}
          onToggle={() => toggle(open, setOpen, "sec-equipment")}
        >
          <ChipRow
            chips={eqCatalogue.filter((v) => !r.equipment.some((e) => e.name === v))}
            onPick={(name) => withTransition(() => addEquipmentRow(name))}
            onOther={() => setOtherSheet("equipment")}
          />
          <div className="mt-3 flex flex-col gap-2">
            {r.equipment.map((e) => (
              <EquipmentRowView
                key={e.id}
                row={e}
                onHours={setEquipmentHours}
                onDelete={removeEquipment}
              />
            ))}
          </div>
        </SectionCard>

        {/* 5. Materials ---------------------------------------------------- */}
        <SectionCard
          id="sec-materials"
          title="Materials delivered"
          icon="matAsphalt"
          summary={r.materials.length ? `${r.materials.length} deliveries` : "—"}
          done={isDone("materials")}
          progress={sectionProgress.materials}
          open={open["sec-materials"]}
          onToggle={() => toggle(open, setOpen, "sec-materials")}
        >
          <ChipRow
            chips={matCatalogue.filter((v) => !r.materials.some((m) => m.name === v))}
            onPick={(name) => withTransition(() => addMaterialRow(name))}
            onOther={() => setOtherSheet("material")}
          />
          <div className="mt-3 flex flex-col gap-2">
            {r.materials.map((m) => (
              <div key={m.id} className="row-vt card p-2" style={{ borderColor: "var(--rule)" }}>
                <div className="flex items-center gap-2 mb-1">
                  <b className="flex-1">{m.name}</b>
                  <button
                    type="button"
                    aria-label={`Remove ${m.name}`}
                    className="btn-56"
                    onClick={() => withTransition(() => deleteRow("materials", m.id))}
                  >
                    <Icon name="trash" size={18} />
                  </button>
                </div>
                <QtyStepper
                  qty={m.qty}
                  unit={m.unit}
                  units={UNITS}
                  onQty={(v) =>
                    update((old) => ({
                      materials: old.materials.map((row) =>
                        row.id === m.id ? { ...row, qty: v } : row
                      ),
                    }))
                  }
                  onUnit={(u) =>
                    update((old) => ({
                      materials: old.materials.map((row) =>
                        row.id === m.id ? { ...row, unit: u as Unit } : row
                      ),
                    }))
                  }
                />
                {renderStockLink(m)}
              </div>
            ))}
          </div>
        </SectionCard>

        {/* 6. Workforce ---------------------------------------------------- */}
        <SectionCard
          id="sec-workforce"
          title="Workforce"
          icon="users"
          summary={
            summary.unnamed > 0
              ? `${summary.named} named · ${summary.unnamed} unnamed`
              : `${summary.people} on site`
          }
          done={isDone("workforce")}
          progress={sectionProgress.workforce}
          open={open["sec-workforce"]}
          onToggle={() => toggle(open, setOpen, "sec-workforce")}
        >
          <WorkforceSection
            workforce={r.workforce}
            roleCatalogue={tradeCatalogue}
            nameSuggestions={personSuggestions}
            onAddPerson={(grp, name, role) =>
              withTransition(() => addPerson(grp, name, role))
            }
            onEditPerson={(grp, id, name, role) =>
              withTransition(() => editPerson(grp, id, name, role))
            }
            onDeletePerson={(grp, id) =>
              withTransition(() => deletePerson(grp, id))
            }
            onGroups={(groups) =>
              update((old) => ({ workforce: { ...old.workforce, groups } }))
            }
          />
        </SectionCard>

        {/* 7. Work in progress --------------------------------------------- */}
        <SectionCard
          id="sec-wip"
          title="Work in progress"
          icon="grader"
          summary={r.wip.trim() ? firstLine(r.wip) : "—"}
          done={isDone("wip")}
          progress={sectionProgress.wip}
          open={open["sec-wip"]}
          onToggle={() => toggle(open, setOpen, "sec-wip")}
        >
          <Lined
            label="Work in progress"
            value={r.wip}
            onChange={(v) => update({ wip: v })}
            chips={wipChips}
            lines={3}
          />
          <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
            Tip: your phone keyboard's own dictation mic works offline.
          </p>
        </SectionCard>

        {/* 8. Visitors ------------------------------------------------------ */}
        <SectionCard
          id="sec-visitors"
          title="Visitors"
          icon="user"
          summary={r.visitors.trim() ? firstLine(r.visitors) : "—"}
          done={isDone("visitors")}
          progress={sectionProgress.visitors}
          open={open["sec-visitors"]}
          onToggle={() => toggle(open, setOpen, "sec-visitors")}
        >
          <Lined
            label="Visitors"
            value={r.visitors}
            onChange={(v) => update({ visitors: v })}
            chips={visitorChips}
            onChip={(chip) => stampTime(r.visitors, chip)}
            lines={2}
          />
        </SectionCard>

        {/* 9. Instructions -------------------------------------------------- */}
        <SectionCard
          id="sec-instructions"
          title="Instructions"
          icon="warning"
          summary={r.instructions.trim() ? firstLine(r.instructions) : "—"}
          done={isDone("instructions")}
          progress={sectionProgress.instructions}
          open={open["sec-instructions"]}
          onToggle={() => toggle(open, setOpen, "sec-instructions")}
        >
          <Lined
            label="Instructions"
            value={r.instructions}
            onChange={(v) => update({ instructions: v })}
            chips={instrChips}
            lines={2}
          />
        </SectionCard>

        {/* 10. Toolbox talk -------------------------------------------------- */}
        <SectionCard
          id="sec-toolbox"
          title="Toolbox talk"
          icon="users"
          summary={r.toolbox?.topic ? r.toolbox.topic : "—"}
          done={isDone("toolbox")}
          progress={sectionProgress.toolbox}
          open={open["sec-toolbox"]}
          onToggle={() => toggle(open, setOpen, "sec-toolbox")}
        >
          <ToolboxSection
            toolbox={r.toolbox}
            people={[...r.workforce.a, ...r.workforce.b]}
            onChange={(toolbox) => update({ toolbox })}
            onOpenWorkforce={() => scrollTo("sec-workforce")}
          />
        </SectionCard>

        {/* 11. Photos -------------------------------------------------------- */}
        <SectionCard
          id="sec-photos"
          title="Photos"
          icon="camera"
          summary={photosCount > 0 ? `${photosCount} photos` : "—"}
          done={isDone("photos")}
          progress={sectionProgress.photos}
          open={open["sec-photos"]}
          onToggle={() => toggle(open, setOpen, "sec-photos")}
        >
          <PhotoSection reportId={r.id} />
        </SectionCard>

        {/* 12. Recorded by (blank at the bottom right, like the paper form) --- */}
        <SectionCard
          id="sec-recorded"
          title="Recorded by"
          icon="user"
          summary={r.recordedBy ? r.recordedBy : "required"}
          done={isDone("recorded")}
          progress={sectionProgress.recorded}
          open={open["sec-recorded"]}
          onToggle={() => toggle(open, setOpen, "sec-recorded")}
          tone={recordedError ? "alert" : undefined}
        >
          {recName && (
            <div className="mb-2">
              <button type="button" className="chip" onClick={() => update({ recordedBy: recName })}>
                Use {recName}?
              </button>
            </div>
          )}
          <label htmlFor="rec-by" className="font-display text-lg block mb-1">
            Recorded by
          </label>
          <input
            id="rec-by"
            data-testid="recorded-by"
            type="text"
            value={r.recordedBy}
            onChange={(e) => {
              update({ recordedBy: e.target.value });
              if (e.target.value.trim()) setRecordedError(false);
            }}
            onBlur={() => r.recordedBy.trim() && bumpMemo("recordedby", r.recordedBy.trim())}
            className="btn-56 w-full px-4 text-left"
            placeholder="Type your name…"
          />
          {recordedError && (
            <p className="flex items-center gap-2 mt-2 font-semibold" role="alert">
              <Icon name="warning" size={18} /> Recorded by is required before the PDF can be
              created.
            </p>
          )}
          <p className="text-sm mt-2" style={{ color: "var(--muted)" }}>
            {r.recordedAt ? `Recorded ${fmtFull(r.date)} at ${fmtTime(r.recordedAt)}` : ""}
          </p>
        </SectionCard>
      </div>

      {/* ===== end-of-report marker + sticky action bar (6.5) ===== */}
      <div ref={endRef} data-testid="report-end" aria-hidden className="h-1 w-full" />
      <div
        className="fixed left-0 right-0 z-40 p-2 px-3"
        data-testid="action-bar"
        data-open={atEnd ? "true" : "false"}
        style={{
          bottom: 0,
          paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 8px)",
          background: "var(--surface)",
          borderTop: "1px solid var(--rule)",
          transform: atEnd ? "translateY(0)" : "translateY(110%)",
          visibility: atEnd ? "visible" : "hidden",
          transition: "transform 160ms ease-out",
        }}
      >
        <div className="max-w-3xl mx-auto flex items-stretch gap-2">
          <button
            type="button"
            data-testid="create-pdf"
            disabled={building}
            className="flex-1 font-display text-xl"
            style={{
              minHeight: 56,
              borderRadius: 14,
              background: "var(--accent)",
              color: "var(--on-accent)",
              border: 0,
              opacity: building ? 0.7 : 1,
            }}
            onClick={() => void createPdf()}
          >
            {building ? "Building…" : "Create PDF"}
          </button>
          <button
            type="button"
            data-testid="jump-to-section"
            aria-label="More report options"
            aria-haspopup="dialog"
            className="btn-56 shrink-0"
            style={{
              width: 56,
              borderRadius: 14,
              background: "var(--surface)",
              color: "var(--text)",
              border: "1px solid var(--rule)",
            }}
            onClick={() => {
              tick();
              setJumpOpen(true);
            }}
          >
            <Icon name="list" size={22} />
          </button>
        </div>
      </div>

      {/* ===== PDF warning sheet ===== */}
      <SheetWrap
        opened={pdfWarning !== null}
        onClosed={() => setPdfWarning(null)}
        label="Report incomplete"
      >
        {pdfWarning !== null && (
          <>
            <span className="inline-flex items-center gap-2 mb-2 text-sm font-semibold" data-testid="pdf-warning">
              <Icon name="warning" size={18} /> Some sections are empty
            </span>
            <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
              This PDF will be created without: {" "}
              <b style={{ color: "var(--text)" }}>{pdfWarning.join(", ")}</b>.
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
              data-testid="pdf-warning-create"
              onClick={() => void doCreatePdf()}
            >
              Create PDF anyway
            </button>
            <button
              type="button"
              className="chip w-full justify-center"
              data-testid="pdf-warning-review"
              onClick={() => {
                const missing = missingCriticalSections();
                if (missing[0]) scrollTo(missing[0].id);
                setPdfWarning(null);
              }}
            >
              Review missing sections
            </button>
          </>
        )}
      </SheetWrap>

      {/* ===== Jump to section sheet ===== */}
      <SheetWrap opened={jumpOpen} onClosed={() => setJumpOpen(false)} label="Jump to section">
        {jumpOpen && (
          <div className="flex flex-col gap-1">
            {[
              { id: "sec-project", label: "Project / Date", done: isDone("project") },
              { id: "sec-weather", label: "Weather", done: complete.weather },
              { id: "sec-lost", label: "Time lost", done: isDone("lost") },
              { id: "sec-equipment", label: "Equipment", done: isDone("equipment") },
              { id: "sec-materials", label: "Materials", done: isDone("materials") },
              { id: "sec-workforce", label: "Workforce", done: complete.workforce },
              { id: "sec-wip", label: "Work in progress", done: complete.wip },
              { id: "sec-visitors", label: "Visitors", done: isDone("visitors") },
              { id: "sec-instructions", label: "Instructions", done: isDone("instructions") },
              { id: "sec-toolbox", label: "Toolbox talk", done: isDone("toolbox") },
              { id: "sec-photos", label: "Photos", done: isDone("photos") },
              { id: "sec-recorded", label: "Recorded by", done: complete.recorded },
            ].map((sec) => (
              <button
                key={sec.id}
                type="button"
                className="btn-56 w-full px-4 text-left justify-between"
                onClick={() => {
                  setJumpOpen(false);
                  scrollTo(sec.id);
                }}
              >
                <span>{sec.label}</span>
                <span className="inline-flex items-center gap-2">
                  {activeSection === sec.id && (
                    <span className="text-xs" style={{ color: "var(--muted)" }}>Current</span>
                  )}
                  {sec.done ? (
                    <Icon name="check" size={16} />
                  ) : (
                    <span
                      aria-hidden
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 999,
                        border: "2px solid currentColor",
                        display: "inline-block",
                      }}
                    />
                  )}
                </span>
              </button>
            ))}
            <button
              type="button"
              className="btn-56 w-full px-4 justify-center mt-2"
              data-testid="leave-report"
              style={{ border: "1px solid var(--rule)" }}
              onClick={() => {
                setJumpOpen(false);
                goAllReports();
              }}
            >
              ← Leave this report
            </button>
          </div>
        )}
      </SheetWrap>

      <AssistantSheet
        opened={assistantOpen}
        onClosed={closeAssistant}
        noteText={r.wip}
        onUseNote={useAssistantNote}
      />

      {/* ===== PDF result sheet ===== */}
      <SheetWrap opened={!!pdfSheet} onClosed={() => setPdfSheet(null)} label="Report ready">
        {pdfSheet && (
          <>
            <span
              className="inline-flex items-center gap-2 mb-2 text-sm font-semibold"
              data-testid="pdf-state"
            >
              <Icon name="check" size={18} /> {syncState === "uploaded" ? "Uploaded" : syncState === "uploading" ? "Uploading" : "Saved on phone"}
            </span>
            <span className="font-display text-xl block mb-1 break-all">{pdfSheet.name}</span>
            <span className="text-sm block mb-3" style={{ color: "var(--muted)" }}>
              {fmtBytes(pdfSheet.bytes)} · {pdfSheet.pages} page{pdfSheet.pages === 1 ? "" : "s"}
            </span>
            {typeof navigator.share === "function" && (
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
                onClick={() => void sharePdf()}
              >
                Share / Send
              </button>
            )}
            <button type="button" className="chip w-full justify-center" onClick={savePdf}>
              Save to phone
            </button>
          </>
        )}
      </SheetWrap>

      {/* ===== Take from stock: Issue sheet pre-linked to this diary ===== */}
      {takeStock && (
        <MovementSheet
          opened
          onClosed={() => setTakeStock(null)}
          type="issue"
          item={takeStock.item}
          location={takeStock.location}
          onHand={balanceFor(takeStock.item.id, takeStock.location.id)}
          locations={(stockLocations ?? []).filter((l) => l.active)}
          reportId={r?.id}
          initialQty={takeStock.qty}
        />
      )}

      {/* ===== Other… sheets ===== */}
      <OtherSheet
        opened={otherSheet !== null}
        onClosed={() => setOtherSheet(null)}
        title={
          otherSheet === "equipment"
            ? "Other equipment"
            : otherSheet === "material"
              ? "Other material"
              : "Other visitor"
        }
        initial=""
        onDone={(v) => {
          if (otherSheet === "equipment") addEquipmentRow(v);
          if (otherSheet === "material") addMaterialRow(v);
          if (otherSheet === "visitor") update((old) => ({ visitors: stampTime(old.visitors, v) }));
        }}
      />

      {pdfError && (
        <div
          role="alert"
          data-testid="pdf-error"
          className="fixed left-3 right-3 z-50 p-3 rounded-xl shadow-lg flex items-center gap-3"
          style={{
            bottom: "calc(env(safe-area-inset-bottom, 0px) + 84px)",
            background: "var(--band)",
            color: "var(--on-band)",
          }}
        >
          <Icon name="warning" size={20} />
          <span className="text-sm font-semibold flex-1">{pdfError}</span>
          <button
            type="button"
            className="font-display text-lg"
            style={{ color: "var(--accent)" }}
            onClick={() => setPdfError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ===== Slot clash sheet: one active report per (site, date, shift) ===== */}
      <SheetWrap
        opened={!!clash}
        onClosed={() => setClash(null)}
        label="Report already exists"
      >
        {clash && (
          <div data-testid="slot-clash">
            <span className="font-display text-2xl block mb-2">Report already exists</span>
            <p className="font-semibold mb-1">
              {clash.site.trim() || "This site"} already has a{" "}
              {normaliseShift(clash.shift)} report for {fmtDate(clash.date)}
            </p>
            <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
              One active report per site, date and shift. Open the existing report,
              keep the old name, or change the shift to night.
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
              data-testid="slot-clash-open"
              onClick={() => {
                const id = clash.existingId;
                setClash(null);
                openReport(id);
              }}
            >
              Open existing
            </button>
            {normaliseShift(clash.shift) === "day" && (
              <button
                type="button"
                className="chip w-full justify-center mb-2"
                data-testid="slot-clash-night"
                onClick={() => {
                  const c = clash;
                  setClash(null);
                  updateSlot({
                    project: c.project,
                    site: c.site,
                    date: c.date,
                    shift: "night",
                  });
                }}
              >
                Use night shift
              </button>
            )}
            <button
              type="button"
              className="chip w-full justify-center"
              data-testid="slot-clash-keep"
              onClick={() => setClash(null)}
            >
              Keep old name
            </button>
          </div>
        )}
      </SheetWrap>
    </div>
  );
}

/* Memoised so dragging one ruler does not re-render the other rows. */
const EquipmentRowView = memo(function EquipmentRowView({
  row,
  onHours,
  onDelete,
}: {
  row: EquipmentRow;
  onHours: (id: string, v: number) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div className="row-vt card p-2" style={{ borderColor: "var(--rule)" }}>
      <div className="flex items-center gap-2 mb-1">
        <Icon name={equipmentIcon(row.name)} size={20} duo />
        <b className="flex-1">{row.name}</b>
        <button
          type="button"
          aria-label={`Remove ${row.name}`}
          className="btn-56"
          onClick={() => onDelete(row.id)}
        >
          <Icon name="trash" size={18} />
        </button>
      </div>
      <TapeSlider
        label={`${row.name} hours`}
        args={{
          min: 0,
          max: 24,
          step: 0.5,
          value: row.hours,
          unit: "h",
          onChange: (v) => onHours(row.id, v),
        }}
      />
    </div>
  );
});

/* equipment default hours by name (seed batch) */
function defaultHours(name: string): number {
  const map: Record<string, number> = {
    Paver: 8,
    "Roller (steel drum)": 8,
    "Roller (pneumatic)": 6,
    "Milling machine": 8,
    Grader: 8,
    Excavator: 8,
    Backhoe: 8,
    "Tipper truck": 8,
    "Water bowser": 6,
    Compactor: 4,
    Bobcat: 8,
    "Concrete mixer": 6,
    Generator: 8,
  };
  return map[name] ?? 8;
}

/* Time-lost reason picker (radiogroup of chips with icon + word). */
function ReasonPicker({
  value,
  onPick,
}: {
  value: LossKey | null;
  onPick: (k: LossKey) => void;
}) {
  const checked = LOSS_LABELS.findIndex((x) => x.key === value);
  const tabStop = checked >= 0 ? checked : 0;
  const move = (index: number, delta: number) => {
    const next = (index + delta + LOSS_LABELS.length) % LOSS_LABELS.length;
    onPick(LOSS_LABELS[next].key);
    requestAnimationFrame(() => {
      document.getElementById(`loss-${LOSS_LABELS[next].key}`)?.focus();
    });
  };
  return (
    <div role="radiogroup" aria-label="Reason for time lost" className="flex gap-2 flex-wrap">
      {LOSS_LABELS.map((item, index) => (
        <button
          key={item.key}
          id={`loss-${item.key}`}
          type="button"
          role="radio"
          aria-checked={value === item.key}
          tabIndex={index === tabStop ? 0 : -1}
          className="chip"
          onClick={() => {
            tick();
            onPick(item.key);
          }}
          onKeyDown={(e) => {
            const delta =
              e.key === "ArrowRight" || e.key === "ArrowDown"
                ? 1
                : e.key === "ArrowLeft" || e.key === "ArrowUp"
                  ? -1
                  : 0;
            if (!delta) return;
            e.preventDefault();
            move(index, delta);
          }}
        >
          <Icon name={item.icon} size={20} duo />
          {item.label}
        </button>
      ))}
    </div>
  );
}

/* equipment icon by name */
function equipmentIcon(name: string): string {
  const map: Record<string, string> = {
    paver: "paver",
    roller: "roller",
    tipper: "tipper",
    "milling machine": "miller",
    miller: "miller",
    grader: "grader",
    excavator: "excavator",
    backhoe: "backhoe",
    "water bowser": "bowser",
    bowser: "bowser",
    compactor: "roller",
    bobcat: "bobcat",
    "concrete mixer": "mixer",
    mixer: "mixer",
    generator: "generator",
    crane: "crane",
    "tipper truck": "tipper",
  };
  return map[name.trim().toLowerCase()] ?? "eqOther";
}

function usePhotosCount(reportId: string) {
  const n = useLiveQuery(() => db.photos.where("reportId").equals(reportId).count(), [reportId], 0);
  return n ?? 0;
}
