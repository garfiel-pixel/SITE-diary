/* Overview — the field dashboard. A status band, one ranked "Needs
   attention" list, the order list with copy/share, quick actions, today's
   diaries and the 30-day variance line. Every sentence and number comes
   from register/selectors.ts; this component never computes stock
   arithmetic or formats its own stock wording. */
import { useCallback, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { assistantEnabled } from "../config";
import { db, todayISO, type Report } from "../db";
import type {
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "../register/types";
import {
  buildDashboard,
  describeVariance,
  type DashboardSnapshot,
  type SnippetTone,
} from "../register/selectors";
import {
  goHome,
  openRegister,
  openRegisterItem,
  openReport,
  openCloud,
  openVarianceReport,
} from "../lib/route";
import { fmtFull } from "../lib/format";
import { Icon } from "../icons";
import { CountSheet } from "../register/CountSheet";
import { NewReportSheet } from "../diary/NewReportSheet";
import { AssistantSheet } from "../assistant/AssistantSheet";

interface OverviewData {
  items: StockItem[];
  locations: StockLocation[];
  levels: StockLevel[];
  balances: StockBalance[];
  movements: StockMovement[];
  counts: StockCount[];
  reports: Report[];
}

function TonePill({ tone }: { tone: SnippetTone }) {
  const label =
    tone === "out"
      ? "Out"
      : tone === "low"
        ? "Low"
        : tone === "variance"
          ? "Variance"
          : "OK";
  const background =
    tone === "out"
      ? "var(--band)"
      : tone === "low"
        ? "var(--accent)"
        : "var(--field)";
  const color =
    tone === "out"
      ? "var(--on-band)"
      : tone === "low"
        ? "var(--on-accent)"
        : "var(--text)";
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold"
      data-testid="overview-tone"
      data-tone={tone}
      style={{
        background,
        color,
        border:
          tone === "out" || tone === "low"
            ? "1px solid transparent"
            : "1px solid var(--rule)",
        whiteSpace: "nowrap",
      }}
    >
      <Icon name={tone === "ok" ? "check" : "warning"} size={14} />
      {label}
    </span>
  );
}

/** Decorative left stripe on an attention row, keyed to the tone pill. */
function stripeFor(tone: SnippetTone): string {
  return tone === "out"
    ? "var(--text)"
    : tone === "low"
      ? "var(--accent)"
      : tone === "variance"
        ? "var(--muted)"
        : "var(--rule)";
}

const SURFACE = {
  border: "1px solid var(--rule)",
  borderRadius: 16,
  background: "var(--surface)",
} as const;

const ACTION_TILE = {
  flex: "1 1 calc(50% - 4px)",
  justifyContent: "flex-start",
  padding: "0 14px",
  fontSize: 16,
  background: "var(--field)",
} as const;

function SectionHead({ title, meta }: { title: string; meta?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 mb-2">
      <h3 className="font-display text-xl" style={{ color: "var(--ink)" }}>
        {title}
      </h3>
      {meta && (
        <span
          className="text-xs font-semibold tabular-nums"
          style={{ color: "var(--muted)" }}
        >
          {meta}
        </span>
      )}
    </div>
  );
}

/** At-a-glance band: three counts read straight from the snapshot totals. */
function KpiBand({ snap }: { snap: DashboardSnapshot }) {
  const stats = [
    {
      key: "attention",
      value: snap.totals.attention,
      label: snap.totals.attention === 1 ? "needs attention" : "need attention",
    },
    {
      key: "order",
      value: snap.orderList.count,
      label: snap.orderList.count === 1 ? "line to order" : "lines to order",
    },
    {
      key: "diaries",
      value: snap.diaries.count,
      label: snap.diaries.count === 1 ? "diary today" : "diaries today",
    },
  ];
  return (
    <div
      data-testid="overview-kpis"
      className="flex items-stretch mb-5"
      style={{
        background: "var(--band)",
        color: "var(--on-band)",
        border: "1px solid var(--rule)",
        borderRadius: 16,
        overflow: "hidden",
      }}
    >
      {stats.map((s, i) => (
        <div
          key={s.key}
          className="flex-1 min-w-0 px-3 py-3"
          style={{
            borderLeft: i === 0 ? "none" : "1px solid var(--rule)",
            textAlign: i === 0 ? "left" : "center",
          }}
        >
          <p
            className="font-display text-3xl leading-none tabular-nums"
            data-testid={`overview-kpi-${s.key}`}
          >
            {s.value}
          </p>
          <p
            className="text-[11px] font-semibold uppercase tracking-wide mt-1"
            style={{ opacity: 0.82 }}
          >
            {s.label}
          </p>
        </div>
      ))}
    </div>
  );
}

function VarianceCard({ snap }: { snap: DashboardSnapshot }) {
  const v = describeVariance(snap.variance30, snap.lastCount);
  return (
    <div data-testid="overview-variance-kpi" className="p-4" style={SURFACE}>
      <p className="text-2xl font-bold leading-tight tabular-nums">{v.headline}</p>
      <p className="text-sm mt-1" style={{ color: "var(--muted)" }}>
        {v.detail}
      </p>
      {v.lastCountLine && (
        <p
          className="text-xs mt-2 pt-2 tabular-nums"
          data-testid="overview-last-count"
          style={{ color: "var(--muted)", borderTop: "1px solid var(--rule)" }}
        >
          {v.lastCountLine}
        </p>
      )}
    </div>
  );
}

export function Overview() {
  const data = useLiveQuery<OverviewData | undefined>(async () => {
    const [items, locations, levels, balances, movements, counts, reports] =
      await Promise.all([
        db.stockItems.toArray(),
        db.stockLocations.toArray(),
        db.stockLevels.toArray(),
        db.stockBalances.toArray(),
        db.stockMovements.toArray(),
        db.stockCounts.toArray(),
        db.reports.toArray(),
      ]);
    return { items, locations, levels, balances, movements, counts, reports };
  }, []);

  const [copied, setCopied] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [countOpen, setCountOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const closeAssistant = useCallback(() => setAssistantOpen(false), []);

  const today = todayISO();
  const snap = useMemo(
    () =>
      data
        ? buildDashboard({
            items: data.items,
            locations: data.locations,
            levels: data.levels,
            balances: data.balances,
            movements: data.movements,
            counts: data.counts,
            reports: data.reports,
            today,
            now: Date.now(),
          })
        : null,
    [data, today]
  );

  // Count the first real location; on a fresh sample-only phone fall back to
  // the sample location so the quick action still opens the count sheet.
  const countLocation = useMemo(() => {
    const active = (data?.locations ?? [])
      .filter((l) => l.active)
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    return active.find((l) => !l.isSample) ?? active[0];
  }, [data]);

  const copyOrder = async () => {
    if (!snap) return;
    try {
      await navigator.clipboard.writeText(snap.orderList.text);
    } catch {
      /* clipboard unavailable; the text is still on screen to select */
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const shareOrder = async () => {
    if (!snap) return;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: "Order list", text: snap.orderList.text });
      } catch {
        /* the user dismissed the share sheet */
      }
      return;
    }
    await copyOrder();
  };

  return (
    <section
      aria-labelledby="overview-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 14px 96px", color: "var(--ink)" }}
    >
      <div className="flex items-center justify-between gap-2 mb-3">
        <button
          type="button"
          className="chip shrink-0"
          data-testid="overview-back"
          onClick={goHome}
        >
          ← Home
        </button>
        <button
          type="button"
          className="chip shrink-0"
          data-testid="overview-cloud"
          onClick={openCloud}
        >
          Sync &amp; team
        </button>
      </div>
      <div className="mb-4">
        <p
          className="text-xs font-semibold uppercase tracking-wide mb-0.5"
          style={{ color: "var(--muted)" }}
        >
          {fmtFull(today)}
        </p>
        <h2
          id="overview-heading"
          tabIndex={-1}
          data-screen-heading
          className="font-display text-4xl leading-none"
          style={{ color: "var(--ink)" }}
        >
          Overview
        </h2>
      </div>

      {snap === null ? (
        <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
          Loading overview…
        </p>
      ) : (
        <>
          <KpiBand snap={snap} />

          <SectionHead
            title="Needs attention"
            meta={
              snap.cards.length > 0
                ? `${snap.cards.length} ${snap.cards.length === 1 ? "item" : "items"}`
                : undefined
            }
          />
          {snap.cards.length === 0 && snap.okLocations.length === 0 ? (
            <div data-testid="overview-empty" className="p-4 mb-5" style={SURFACE}>
              <p className="font-semibold mb-1">
                No stock tracked yet — add cement at Site X.
              </p>
              <p className="text-sm" style={{ color: "var(--muted)" }}>
                Open the stock register to add a location and your first item.
              </p>
              <button
                type="button"
                className="chip mt-3"
                data-testid="overview-empty-register"
                onClick={openRegister}
              >
                Open stock register
              </button>
            </div>
          ) : (
            <div className="mb-5" style={{ ...SURFACE, overflow: "hidden" }}>
              {snap.cards.length === 0 ? (
                <div
                  data-testid="overview-all-stocked"
                  className="flex items-start gap-3"
                  style={{
                    padding: "14px 16px",
                    borderBottom:
                      snap.okLocations.length > 0 ? "1px solid var(--rule)" : "none",
                  }}
                >
                  <span
                    className="shrink-0 grid place-items-center"
                    aria-hidden="true"
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 999,
                      background: "var(--accent)",
                      color: "var(--on-accent)",
                    }}
                  >
                    <Icon name="check" size={20} />
                  </span>
                  <span className="min-w-0">
                    <p className="font-semibold">
                      All stocked. No item is at or below its reorder level.
                    </p>
                    <p
                      className="text-xs mt-1 tabular-nums"
                      style={{ color: "var(--muted)" }}
                    >
                      {snap.totals.locations}{" "}
                      {snap.totals.locations === 1 ? "location" : "locations"} ·{" "}
                      {snap.totals.items}{" "}
                      {snap.totals.items === 1 ? "item" : "items"} tracked
                    </p>
                  </span>
                </div>
              ) : (
                <div
                  role="region"
                  aria-label="Needs attention"
                  data-testid="overview-attention"
                >
                  {snap.cards.map((c, i) => (
                    <button
                      key={`${c.itemId}:${c.locationId}`}
                      type="button"
                      className="w-full text-left"
                      style={{
                        display: "flex",
                        alignItems: "stretch",
                        minHeight: 56,
                        padding: 0,
                        border: 0,
                        borderBottom:
                          i === snap.cards.length - 1 && snap.okLocations.length === 0
                            ? "none"
                            : "1px solid var(--rule)",
                        background: "transparent",
                        color: "var(--text)",
                      }}
                      data-testid={`overview-card-${c.itemId}-${c.locationId}`}
                      data-tone={c.tone}
                      onClick={() => openRegisterItem(c.itemId, c.locationId)}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 5,
                          flex: "none",
                          background: stripeFor(c.tone),
                        }}
                      />
                      <span
                        className="flex-1 min-w-0"
                        style={{ padding: "12px 14px" }}
                      >
                        <span className="flex items-start justify-between gap-2">
                          <span
                            className="text-base leading-snug min-w-0"
                            style={{ color: "var(--ink)" }}
                          >
                            {c.sentence}
                          </span>
                          <span className="shrink-0 pt-0.5 flex items-center gap-1">
                            {c.sample && (
                              <span
                                className="px-2 py-0.5 rounded-full text-xs font-semibold"
                                data-testid="overview-sample-badge"
                                style={{
                                  background: "var(--accent)",
                                  color: "var(--on-accent)",
                                }}
                              >
                                Sample
                              </span>
                            )}
                            <TonePill tone={c.tone} />
                          </span>
                        </span>
                        <span
                          className="text-xs mt-1 block tabular-nums"
                          style={{ color: "var(--muted)" }}
                        >
                          {c.meta}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {snap.okLocations.map((o, i) => (
                <div
                  key={o.locationId}
                  data-testid={`overview-ok-${o.locationId}`}
                  className="flex items-start gap-2"
                  style={{
                    padding: "12px 14px",
                    borderTop:
                      snap.cards.length === 0 && i === 0
                        ? "none"
                        : "1px solid var(--rule)",
                    borderBottom:
                      i === snap.okLocations.length - 1
                        ? "none"
                        : "1px solid var(--rule)",
                  }}
                >
                  <span className="shrink-0 pt-0.5">
                    <TonePill tone="ok" />
                  </span>
                  <p className="text-sm min-w-0">{o.sentence}</p>
                </div>
              ))}
            </div>
          )}

          {snap.cards.some((c) => c.sample) && (
            <p
              className="text-xs mb-5"
              data-testid="overview-sample-note"
              style={{ color: "var(--muted)" }}
            >
              Sample stock is badged SAMPLE and left out of the order list.
            </p>
          )}

          <SectionHead
            title="Order list"
            meta={
              snap.orderList.count === 0
                ? "Nothing to order"
                : `${snap.orderList.count} ${snap.orderList.count === 1 ? "line" : "lines"}`
            }
          />
          <div className="mb-2" style={{ ...SURFACE, overflow: "hidden" }}>
            <pre
              data-testid="overview-order-text"
              className="text-sm"
              style={{
                margin: 0,
                padding: "14px 16px",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                fontFamily: "inherit",
                color: "var(--text)",
                background: "var(--field)",
                borderBottom: "1px solid var(--rule)",
              }}
            >
              {snap.orderList.text}
            </pre>
            <div className="flex gap-2 flex-wrap p-3">
              <button
                type="button"
                className="chip justify-center flex-1"
                style={{
                  minHeight: 56,
                  background: "var(--accent)",
                  color: "var(--on-accent)",
                  borderColor: "transparent",
                }}
                data-testid="overview-copy-order"
                onClick={() => void copyOrder()}
              >
                {copied ? "Copied" : "Copy order list"}
              </button>
              <button
                type="button"
                className="chip justify-center"
                style={{ minHeight: 56 }}
                data-testid="overview-share-order"
                onClick={() => void shareOrder()}
              >
                <Icon name="share" size={16} /> Share
              </button>
            </div>
          </div>
          <p className="text-xs mb-5" style={{ color: "var(--muted)" }}>
            Copy to WhatsApp or a supplier message. The app never places an order
            by itself.
          </p>

          <SectionHead title="Today" />
          <div data-testid="overview-today" className="p-4 mb-3" style={SURFACE}>
            <p className="font-semibold">{snap.diaries.sentence}</p>
            <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
              {snap.diaries.meta}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 mb-5" data-testid="overview-quick">
            <button
              type="button"
              className="btn-56"
              style={{
                ...ACTION_TILE,
                background: "var(--band)",
                color: "var(--on-band)",
                borderColor: "var(--rule)",
              }}
              data-testid="overview-new-diary"
              onClick={() => setNewOpen(true)}
            >
              <Icon name="plus" size={18} /> New diary
            </button>
            <button
              type="button"
              className="btn-56"
              style={ACTION_TILE}
              data-testid="overview-log-stock"
              onClick={openRegister}
            >
              <Icon name="pencil" size={18} /> Log stock
            </button>
            <button
              type="button"
              className="btn-56"
              style={ACTION_TILE}
              data-testid="overview-count-stock"
              onClick={() => {
                if (countLocation) setCountOpen(true);
                else openRegister();
              }}
            >
              <Icon name="check" size={18} /> Count stock
            </button>
            <button
              type="button"
              className="btn-56"
              style={ACTION_TILE}
              data-testid="overview-variance"
              onClick={openVarianceReport}
            >
              <Icon name="list" size={18} /> Variance report
            </button>
            {assistantEnabled() && (
              <button
                type="button"
                className="btn-56"
                style={ACTION_TILE}
                data-testid="overview-assistant"
                onClick={() => setAssistantOpen(true)}
              >
                Assistant
              </button>
            )}
          </div>

          <SectionHead title="Variance · 30 days" />
          <VarianceCard snap={snap} />
        </>
      )}

      <NewReportSheet
        opened={newOpen}
        onClosed={() => setNewOpen(false)}
        defaultDate={today}
        onCreated={(report) => openReport(report.id)}
        onOpenExisting={(id) => openReport(id)}
      />
      {countOpen && countLocation && (
        <CountSheet
          opened
          onClosed={() => setCountOpen(false)}
          location={countLocation}
        />
      )}
      <AssistantSheet opened={assistantOpen} onClosed={closeAssistant} />
    </section>
  );
}
