/* Item detail — one stock item at one location: on-hand, status, thresholds
   and the running ledger (in / out / balance after every movement). The
   movement list is read-only: corrections are reversal rows, never edits. */
import { useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../db";
import type {
  StockBalance,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "./types";
import { goRegister } from "../lib/route";
import { fmtQty, fmtQtyUnit, fmtShortDate, levelLine } from "./format";
import { checkReversible, runningBalances, stockStatus } from "./ledger";
import { StatusPill } from "./StatusPill";
import { EditItemSheet } from "./EditItemSheet";
import { OpeningSheet } from "./OpeningSheet";
import { MovementSheet, type QuickMovementType } from "./MovementSheet";
import { CountSheet } from "./CountSheet";
import { ReverseSheet } from "./ReverseSheet";

const TYPE_LABEL: Record<StockMovement["type"], string> = {
  opening: "Opening stock",
  receipt: "Delivery",
  issue: "Issue",
  return: "Return",
  transfer_out: "Transfer out",
  transfer_in: "Transfer in",
  adjustment: "Adjustment",
  reversal: "Reversal",
};

interface ItemData {
  item: StockItem | undefined;
  location: StockLocation | undefined;
  level: StockLevel | undefined;
  balance: StockBalance | undefined;
  movements: StockMovement[];
  locations: StockLocation[];
}

export function ItemDetail({
  itemId,
  locationId,
}: {
  itemId: string;
  locationId: string;
}) {
  const data = useLiveQuery<ItemData | undefined>(async () => {
    const [item, location, level, balance, movements, locations] = await Promise.all([
      db.stockItems.get(itemId),
      db.stockLocations.get(locationId),
      db.stockLevels.where("[itemId+locationId]").equals([itemId, locationId]).first(),
      db.stockBalances.get([itemId, locationId]),
      db.stockMovements
        .where("[itemId+locationId]")
        .equals([itemId, locationId])
        .toArray(),
      db.stockLocations.toArray(),
    ]);
    return { item, location, level, balance, movements, locations };
  }, [itemId, locationId]);

  const [editOpen, setEditOpen] = useState(false);
  const [openingOpen, setOpeningOpen] = useState(false);
  const [moveType, setMoveType] = useState<QuickMovementType | null>(null);
  const [countOpen, setCountOpen] = useState(false);
  const [reverseTarget, setReverseTarget] = useState<StockMovement | null>(null);

  const rows = useMemo(
    () => (data ? runningBalances(data.movements).reverse() : []),
    [data]
  );

  if (data === undefined) {
    return (
      <div
        role="status"
        className="max-w-3xl mx-auto p-6 text-sm"
        style={{ color: "var(--muted)" }}
      >
        Loading item…
      </div>
    );
  }

  const { item, location, level, balance, movements, locations } = data;
  if (!item || !location) {
    return (
      <section className="max-w-3xl mx-auto" style={{ padding: "12px 12px 80px" }}>
        <button
          type="button"
          className="chip mb-3"
          data-testid="item-back"
          onClick={goRegister}
        >
          ← Register
        </button>
        <h2
          data-screen-heading
          tabIndex={-1}
          className="font-display text-2xl"
          style={{ color: "var(--ink)" }}
        >
          Item not found
        </h2>
        <p className="text-sm mt-2" style={{ color: "var(--muted)" }}>
          This item or location is no longer on this phone. Go back to the register.
        </p>
      </section>
    );
  }

  const onHand = balance?.onHand ?? 0;
  const reorderLevel = level?.reorderLevel ?? 0;
  const targetQty = level?.targetQty ?? 0;
  const status = stockStatus(onHand, reorderLevel);

  return (
    <section
      aria-labelledby="item-heading"
      className="max-w-3xl mx-auto"
      style={{ padding: "12px 12px 80px", color: "var(--ink)" }}
    >
      <div className="flex items-center gap-3 mb-3">
        <button
          type="button"
          className="chip shrink-0"
          data-testid="item-back"
          onClick={goRegister}
        >
          ← Register
        </button>
        <span className="text-sm min-w-0 break-words" style={{ color: "var(--muted)" }}>
          {location.name} · {location.kind}
        </span>
      </div>

      <div className="flex items-start justify-between gap-3 mb-1">
        <h2
          id="item-heading"
          tabIndex={-1}
          data-screen-heading
          className="font-display text-2xl break-words min-w-0"
          style={{ color: "var(--ink)" }}
        >
          {item.name}
        </h2>
        <span className="flex items-center gap-2 shrink-0 pt-1">
          {item.isSample && (
            <span
              className="px-2 py-0.5 rounded-full text-xs font-semibold"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              Sample
            </span>
          )}
          {!item.active && (
            <span
              className="px-2 py-0.5 rounded-full text-xs font-semibold"
              style={{
                background: "var(--field)",
                color: "var(--text)",
                border: "1px solid var(--rule)",
              }}
            >
              Inactive
            </span>
          )}
        </span>
      </div>

      <div
        className="p-4 mb-4"
        style={{
          border: "1px solid var(--rule)",
          borderRadius: 12,
          background: "var(--surface)",
        }}
      >
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <span
            className="font-display text-4xl tabular-nums"
            data-testid="item-onhand"
          >
            {fmtQtyUnit(onHand, item.unit)}
          </span>
          <StatusPill status={status} />
        </div>
        <p className="text-sm mt-1" style={{ color: "var(--muted)" }}>
          On hand at {location.name}
        </p>
        <p className="text-sm mt-2 tabular-nums">
          {levelLine(reorderLevel, targetQty)}
        </p>
        {level?.supplier ? (
          <p className="text-sm mt-1" style={{ color: "var(--muted)" }}>
            Supplier: {level.supplier}
          </p>
        ) : null}
        <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
          Unit: {item.unit}
          {item.category ? ` · ${item.category}` : ""}
        </p>
      </div>

      <div className="flex gap-2 flex-wrap mb-5">
        {movements.length === 0 && (
          <button
            type="button"
            className="chip"
            style={{
              background: "var(--accent)",
              color: "var(--on-accent)",
              borderColor: "transparent",
            }}
            data-testid="item-add-opening"
            onClick={() => setOpeningOpen(true)}
          >
            + Opening stock
          </button>
        )}
        <button
          type="button"
          className="chip"
          style={{
            background: "var(--accent)",
            color: "var(--on-accent)",
            borderColor: "transparent",
          }}
          data-testid="item-delivery"
          onClick={() => setMoveType("receipt")}
        >
          + Delivery
        </button>
        <button
          type="button"
          className="chip"
          data-testid="item-issue"
          onClick={() => setMoveType("issue")}
        >
          − Issue
        </button>
        <button
          type="button"
          className="chip"
          data-testid="item-return"
          onClick={() => setMoveType("return")}
        >
          + Return
        </button>
        <button
          type="button"
          className="chip"
          data-testid="item-adjust"
          onClick={() => setMoveType("adjustment")}
        >
          Adjust
        </button>
        <button
          type="button"
          className="chip"
          data-testid="item-move"
          onClick={() => setMoveType("transfer")}
        >
          Move
        </button>
        <button
          type="button"
          className="chip"
          data-testid="item-count"
          onClick={() => setCountOpen(true)}
        >
          Count stock
        </button>
        <button
          type="button"
          className="chip"
          data-testid="item-edit"
          onClick={() => setEditOpen(true)}
        >
          Edit item
        </button>
      </div>

      <h3 className="font-display text-xl mb-2">Running ledger</h3>
      <div
        role="region"
        aria-label="Running ledger"
        data-testid="item-ledger"
        style={{
          border: "1px solid var(--rule)",
          borderRadius: 12,
          background: "var(--surface)",
          overflow: "hidden",
        }}
      >
        {rows.length === 0 ? (
          <p
            className="text-sm"
            data-testid="item-ledger-empty"
            style={{ color: "var(--muted)", padding: "16px 12px" }}
          >
            No movements yet. Add opening stock to start the ledger.
          </p>
        ) : (
          rows.map(({ movement, delta, balance: running }) => {
            const extra = [
              movement.reference,
              movement.party,
              movement.note,
              movement.reason,
            ]
              .filter(Boolean)
              .join(" · ");
            const rev = checkReversible(movement, movements, "probe");
            const canReverse = rev.ok || rev.reason === "reason_required";
            return (
              <div
                key={movement.id}
                data-testid={`ledger-row-${movement.id}`}
                data-type={movement.type}
                style={{
                  padding: "10px 12px",
                  borderBottom: "1px solid var(--rule)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-sm">
                    {TYPE_LABEL[movement.type]}
                  </span>
                  <span className="text-xs" style={{ color: "var(--muted)" }}>
                    {fmtShortDate(movement.date)}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 mt-1 text-sm tabular-nums">
                  <span>
                    In{" "}
                    <strong>
                      {delta > 0 ? `+${fmtQty(delta)} ${movement.unit}` : "—"}
                    </strong>
                  </span>
                  <span>
                    Out{" "}
                    <strong>
                      {delta < 0 ? `${fmtQty(-delta)} ${movement.unit}` : "—"}
                    </strong>
                  </span>
                  <span className="text-right">
                    Balance{" "}
                    <strong>
                      {fmtQty(running)} {movement.unit}
                    </strong>
                  </span>
                </div>
                {extra && (
                  <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
                    {extra}
                  </p>
                )}
                {canReverse && (
                  <div className="flex justify-end mt-2">
                    <button
                      type="button"
                      className="chip"
                      data-testid={`ledger-reverse-${movement.id}`}
                      onClick={() => setReverseTarget(movement)}
                    >
                      Reverse
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <p className="mt-4 text-sm" style={{ color: "var(--muted)" }}>
        Movements are append-only. A mistake is corrected with a reversal, never by
        editing an old row.
      </p>

      <EditItemSheet
        opened={editOpen}
        onClosed={() => setEditOpen(false)}
        onRemoved={goRegister}
        item={item}
        locationId={locationId}
        level={level}
      />
      <OpeningSheet
        opened={openingOpen}
        onClosed={() => setOpeningOpen(false)}
        item={item}
        locationId={locationId}
      />
      {moveType && (
        <MovementSheet
          opened
          onClosed={() => setMoveType(null)}
          type={moveType}
          item={item}
          location={location}
          onHand={onHand}
          locations={locations}
        />
      )}
      {countOpen && (
        <CountSheet
          opened
          onClosed={() => setCountOpen(false)}
          location={location}
        />
      )}
      {reverseTarget && (
        <ReverseSheet
          opened
          onClosed={() => setReverseTarget(null)}
          movement={reverseTarget}
          unit={item.unit}
        />
      )}
    </section>
  );
}
