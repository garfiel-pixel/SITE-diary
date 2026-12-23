/* Register home — location chips, one row per item at a location with
   on-hand, unit, status pill and a Sample badge. Read-only: it never
   computes stock arithmetic itself (balances come from the ledger cache and
   status from register/ledger.ts). */
import { useCallback, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { assistantEnabled } from "../config";
import { AssistantSheet } from "../assistant/AssistantSheet";
import { db } from "../db";
import type { StockBalance, StockItem, StockLevel, StockLocation } from "./types";
import { deleteSampleRegister, stockStatus } from "./ledger";
import { goHome, openCloud, openRecovery, openRegisterItem, openVarianceReport } from "../lib/route";
import { fmtQtyUnit, levelLine } from "./format";
import { StatusPill } from "./StatusPill";
import { AddItemSheet } from "./AddItemSheet";
import { AddLocationSheet } from "./AddLocationSheet";
import { CountSheet } from "./CountSheet";
import { MovementSheet, type QuickMovementType } from "./MovementSheet";

interface RegisterData {
  locations: StockLocation[];
  items: StockItem[];
  levels: StockLevel[];
  balances: StockBalance[];
}

export function RegisterHome() {
  const data = useLiveQuery<RegisterData | undefined>(async () => {
    const [locations, items, levels, balances] = await Promise.all([
      db.stockLocations.toArray(),
      db.stockItems.toArray(),
      db.stockLevels.toArray(),
      db.stockBalances.toArray(),
    ]);
    return { locations, items, levels, balances };
  }, []);

  const [locId, setLocId] = useState<string | "all">("all");
  const [addItemOpen, setAddItemOpen] = useState(false);
  const [addLocOpen, setAddLocOpen] = useState(false);
  const [confirmSample, setConfirmSample] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [countOpen, setCountOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const closeAssistant = useCallback(() => setAssistantOpen(false), []);
  const [move, setMove] = useState<{
    type: QuickMovementType;
    item: StockItem;
    location: StockLocation;
    onHand: number;
  } | null>(null);

  const locations = useMemo(
    () =>
      (data?.locations ?? [])
        .filter((l) => l.active)
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name)),
    [data]
  );
  const itemsById = useMemo(
    () => new Map((data?.items ?? []).map((i) => [i.id, i])),
    [data]
  );
  const locById = useMemo(
    () => new Map((data?.locations ?? []).map((l) => [l.id, l])),
    [data]
  );
  const balanceOf = useMemo(
    () =>
      new Map(
        (data?.balances ?? []).map((b) => [`${b.itemId}|${b.locationId}`, b.onHand])
      ),
    [data]
  );

  const cards = useMemo(() => {
    const list = (data?.levels ?? [])
      .filter((level) => level.active)
      .map((level) => {
        const item = itemsById.get(level.itemId);
        const location = locById.get(level.locationId);
        if (!item || !item.active || !location || !location.active) return null;
        const onHand = balanceOf.get(`${item.id}|${location.id}`) ?? 0;
        return {
          item,
          location,
          level,
          onHand,
          status: stockStatus(onHand, level.reorderLevel),
        };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);
    list.sort(
      (a, b) =>
        a.location.name.localeCompare(b.location.name) ||
        a.item.name.localeCompare(b.item.name)
    );
    return list;
  }, [data, itemsById, locById, balanceOf]);

  const activeLocId =
    locId === "all" || locations.some((l) => l.id === locId) ? locId : "all";
  const visible = cards.filter(
    (c) => activeLocId === "all" || c.location.id === activeLocId
  );
  const hasSample =
    (data?.locations ?? []).some((l) => l.isSample) ||
    (data?.items ?? []).some((i) => i.isSample);
  const hasLocations = locations.length > 0;
  const countLocation =
    activeLocId === "all"
      ? locations[0]
      : locations.find((l) => l.id === activeLocId) ?? locations[0];

  const removeSample = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await deleteSampleRegister();
      setConfirmSample(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section
      aria-labelledby="register-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 12px 80px", color: "var(--ink)" }}
    >
      <div className="flex items-center gap-3 mb-3">
        <button
          type="button"
          className="chip shrink-0"
          data-testid="register-back"
          onClick={goHome}
        >
          ← Home
        </button>
        <h2
          id="register-heading"
          tabIndex={-1}
          data-screen-heading
          className="font-display text-2xl"
          style={{ color: "var(--ink)" }}
        >
          Stock register
        </h2>
      </div>

      <div className="flex gap-2 flex-wrap mb-4">
        <button
          type="button"
          className="chip"
          style={{
            background: "var(--accent)",
            color: "var(--on-accent)",
            borderColor: "transparent",
          }}
          data-testid="register-add-item"
          onClick={() => setAddItemOpen(true)}
        >
          + Add item
        </button>
        <button
          type="button"
          className="chip"
          data-testid="register-add-location"
          onClick={() => setAddLocOpen(true)}
        >
          Add location
        </button>
        <button
          type="button"
          className="chip"
          data-testid="register-count"
          disabled={!countLocation}
          onClick={() => setCountOpen(true)}
        >
          Count stock
        </button>
        <button
          type="button"
          className="chip"
          data-testid="register-variance"
          onClick={openVarianceReport}
        >
          Variance report
        </button>
        <button
          type="button"
          className="chip"
          data-testid="register-recovery"
          onClick={openRecovery}
        >
          Handover &amp; recovery
        </button>
        <button
          type="button"
          className="chip"
          data-testid="register-cloud"
          onClick={openCloud}
        >
          Sync &amp; team
        </button>
        {assistantEnabled() && (
          <button
            type="button"
            className="chip"
            data-testid="register-assistant"
            onClick={() => setAssistantOpen(true)}
          >
            Assistant
          </button>
        )}
      </div>

      {hasSample && (
        <div
          data-testid="register-sample-banner"
          className="mb-4 p-3"
          style={{
            border: "1px dashed var(--rule)",
            borderRadius: 12,
            background: "var(--field)",
          }}
        >
          <p className="text-sm">
            <strong>Sample stock</strong> — badged SAMPLE and left out of real totals.
          </p>
          {confirmSample ? (
            <div className="flex gap-2 flex-wrap mt-2">
              <button
                type="button"
                className="chip"
                data-testid="register-delete-sample-confirm"
                disabled={deleting}
                style={{
                  background: "var(--band)",
                  color: "var(--on-band)",
                  borderColor: "transparent",
                }}
                onClick={() => void removeSample()}
              >
                Delete sample stock
              </button>
              <button
                type="button"
                className="chip"
                data-testid="register-delete-sample-cancel"
                onClick={() => setConfirmSample(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="chip mt-2"
              data-testid="register-delete-sample"
              onClick={() => setConfirmSample(true)}
            >
              Delete sample data
            </button>
          )}
        </div>
      )}

      <div
        className="flex gap-2 flex-wrap mb-4"
        role="group"
        aria-label="Filter by location"
      >
        <button
          type="button"
          className={`chip ${activeLocId === "all" ? "on" : ""}`}
          aria-pressed={activeLocId === "all"}
          data-testid="register-loc-all"
          onClick={() => setLocId("all")}
        >
          All locations
        </button>
        {locations.map((loc) => (
          <button
            key={loc.id}
            type="button"
            className={`chip ${activeLocId === loc.id ? "on" : ""}`}
            aria-pressed={activeLocId === loc.id}
            data-testid={`register-loc-${loc.id}`}
            onClick={() => setLocId(loc.id)}
          >
            {loc.name}
          </button>
        ))}
      </div>

      {data === undefined ? (
        <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
          Loading stock…
        </p>
      ) : visible.length === 0 ? (
        <div
          data-testid="register-empty"
          className="p-4"
          style={{
            border: "1px solid var(--rule)",
            borderRadius: 12,
            background: "var(--surface)",
          }}
        >
          <p className="font-semibold mb-1">No stock tracked yet.</p>
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            {hasLocations
              ? "Tap Add item to add cement at Site X or any item you keep on site."
              : "Tap Add location to create Site X or a yard, then Add item to track stock there."}
          </p>
        </div>
      ) : (
        <div
          role="region"
          aria-label="Stock items"
          data-testid="register-list"
          style={{
            border: "1px solid var(--rule)",
            borderRadius: 12,
            background: "var(--surface)",
            overflow: "hidden",
          }}
        >
          {visible.map(({ item, location, level, onHand, status }) => (
            <div
              key={`${item.id}:${location.id}`}
              style={{ borderBottom: "1px solid var(--rule)" }}
            >
              <button
                type="button"
                className="w-full text-left"
                style={{
                  display: "block",
                  minHeight: 56,
                  padding: "12px 14px 8px",
                  border: 0,
                  background: "transparent",
                  color: "var(--text)",
                }}
                data-testid={`register-item-${item.id}-${location.id}`}
                data-item-id={item.id}
                data-location-id={location.id}
                onClick={() => openRegisterItem(item.id, location.id)}
              >
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-base break-words">
                        {item.name}
                      </span>
                      {item.isSample && (
                        <span
                          className="px-2 py-0.5 rounded-full text-xs font-semibold"
                          style={{
                            background: "var(--accent)",
                            color: "var(--on-accent)",
                          }}
                        >
                          Sample
                        </span>
                      )}
                    </span>
                    <span
                      className="text-sm mt-0.5 block"
                      style={{ color: "var(--muted)" }}
                    >
                      {location.name} · {location.kind}
                    </span>
                    <span className="text-base mt-1 block tabular-nums font-semibold">
                      {fmtQtyUnit(onHand, item.unit)} on hand
                    </span>
                    <span
                      className="text-xs mt-0.5 block"
                      style={{ color: "var(--muted)" }}
                    >
                      {levelLine(level.reorderLevel, level.targetQty)}
                    </span>
                  </span>
                  <span className="shrink-0 pt-0.5">
                    <StatusPill status={status} />
                  </span>
                </span>
              </button>
              <div className="flex gap-2 px-3 pb-3">
                <button
                  type="button"
                  className="chip flex-1 justify-center"
                  data-testid={`register-issue-${item.id}-${location.id}`}
                  onClick={() => setMove({ type: "issue", item, location, onHand })}
                >
                  − Issue
                </button>
                <button
                  type="button"
                  className="chip flex-1 justify-center"
                  data-testid={`register-delivery-${item.id}-${location.id}`}
                  onClick={() => setMove({ type: "receipt", item, location, onHand })}
                >
                  + Delivery
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <p className="mt-4 text-sm" style={{ color: "var(--muted)" }}>
        On hand is calculated from movements. Every change is a movement row, never
        an edit to the balance.
      </p>

      <AddItemSheet opened={addItemOpen} onClosed={() => setAddItemOpen(false)} />
      <AddLocationSheet opened={addLocOpen} onClosed={() => setAddLocOpen(false)} />
      {countOpen && countLocation && (
        <CountSheet
          opened
          onClosed={() => setCountOpen(false)}
          location={countLocation}
        />
      )}
      {move && (
        <MovementSheet
          opened
          onClosed={() => setMove(null)}
          type={move.type}
          item={move.item}
          location={move.location}
          onHand={move.onHand}
          locations={locations}
        />
      )}
      <AssistantSheet opened={assistantOpen} onClosed={closeAssistant} />
    </section>
  );
}
