/* Opening stock sheet — one opening movement per item + location. */
import { useEffect, useState } from "react";
import { todayISO } from "../db";
import { recordMovement, type LedgerFailReason } from "./ledger";
import type { StockItem } from "./types";
import { SheetWrap } from "../components/SheetWrap";
import { Icon } from "../icons";

function message(reason: LedgerFailReason): string {
  switch (reason) {
    case "invalid_qty":
      return "Enter a quantity above 0.";
    case "opening_exists":
      return "Opening stock is already recorded for this item at this location.";
    case "negative_stock":
      return "That would make stock negative.";
    default:
      return "Could not save opening stock.";
  }
}

export function OpeningSheet({
  opened,
  onClosed,
  item,
  locationId,
}: {
  opened: boolean;
  onClosed: () => void;
  item: StockItem;
  locationId: string;
}) {
  const [qty, setQty] = useState("");
  const [date, setDate] = useState(todayISO());
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    setQty("");
    setDate(todayISO());
    setReference("");
    setError(null);
    setBusy(false);
  }, [opened]);

  const save = async () => {
    if (busy) return;
    const n = Number(qty);
    if (!Number.isFinite(n) || n <= 0) {
      setError("Enter a quantity above 0.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await recordMovement({
        itemId: item.id,
        locationId,
        type: "opening",
        qty: n,
        date,
        reference,
      });
      if (res.ok) onClosed();
      else setError(message(res.reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Opening stock">
      <span className="font-display text-2xl block mb-3">
        Opening stock · {item.name}
      </span>
      <div className="flex flex-col gap-3">
        <div>
          <label htmlFor="opening-qty" className="font-display text-lg block mb-1">
            Opening quantity ({item.unit})
          </label>
          <input
            id="opening-qty"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={qty}
            onChange={(e) => {
              setQty(e.target.value);
              setError(null);
            }}
            className="btn-56 w-full px-4 text-left tabular-nums"
            placeholder="0"
            data-testid="opening-qty"
          />
        </div>
        <div>
          <label htmlFor="opening-date" className="font-display text-lg block mb-1">
            Date
          </label>
          <input
            id="opening-date"
            type="date"
            value={date}
            onChange={(e) => e.target.value && setDate(e.target.value)}
            className="btn-56 w-full px-4"
            data-testid="opening-date"
          />
        </div>
        <div>
          <label htmlFor="opening-reference" className="font-display text-lg block mb-1">
            Reference (optional)
          </label>
          <input
            id="opening-reference"
            type="text"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            className="btn-56 w-full px-4 text-left"
            data-testid="opening-reference"
            autoComplete="off"
          />
        </div>
        {error && (
          <p
            role="alert"
            className="flex items-center gap-2 font-semibold"
            data-testid="opening-error"
          >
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
          data-testid="opening-save"
          disabled={busy}
          onClick={() => void save()}
        >
          Save opening stock
        </button>
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          Opening stock is recorded once per item at a location.
        </p>
      </div>
    </SheetWrap>
  );
}
