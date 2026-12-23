/* Quick movement sheet — Delivery, Issue, Return, Adjust or Move for one item
   at one location. The common path is three taps: open the sheet, tap a qty
   chip (1 / 5 / 10 / 40), tap Save. Typing is only needed for other amounts
   or optional reference/note details. A fresh unsynced movement can be undone
   for 6 seconds from the snackbar; after that a reversal is used. */
import { useEffect, useState } from "react";
import { todayISO } from "../db";
import type { StockItem, StockLocation } from "./types";
import {
  recordMovement,
  recordTransfer,
  undoUnsyncedMovement,
  type LedgerFailReason,
} from "./ledger";
import { fmtQty } from "./format";
import { SheetWrap, closeSheet } from "../components/SheetWrap";
import { Icon } from "../icons";
import { showUndo, clearUndo, clearUndoIf } from "../components/undo";

export type QuickMovementType =
  | "receipt"
  | "issue"
  | "return"
  | "adjustment"
  | "transfer";

const COPY: Record<
  QuickMovementType,
  { title: string; verb: string; sign: string }
> = {
  receipt: { title: "Delivery", verb: "Save delivery", sign: "+" },
  issue: { title: "Issue", verb: "Save issue", sign: "−" },
  return: { title: "Return", verb: "Save return", sign: "+" },
  adjustment: { title: "Adjust", verb: "Save adjustment", sign: "±" },
  transfer: { title: "Move", verb: "Save transfer", sign: "→" },
};

const QTY_CHIPS = [1, 5, 10, 40] as const;

const ADJUST_REASONS: { value: string; label: string }[] = [
  { value: "wastage", label: "Wastage" },
  { value: "unrecorded_use", label: "Unrecorded use" },
  { value: "counting_error", label: "Counting error" },
  { value: "other", label: "Other" },
];

const PAD_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "⌫"];

export function MovementSheet({
  opened,
  onClosed,
  type,
  item,
  location,
  onHand,
  locations,
  reportId,
  initialQty,
}: {
  opened: boolean;
  onClosed: () => void;
  type: QuickMovementType;
  item: StockItem;
  location: StockLocation;
  onHand: number;
  locations: StockLocation[];
  reportId?: string;
  initialQty?: number;
}) {
  const [qty, setQty] = useState("");
  const [mode, setMode] = useState<"chips" | "pad">("chips");
  const [date, setDate] = useState(todayISO());
  const [reference, setReference] = useState("");
  const [party, setParty] = useState("");
  const [note, setNote] = useState("");
  const [direction, setDirection] = useState<"in" | "out">("out");
  const [reason, setReason] = useState("");
  const [toLocationId, setToLocationId] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const otherLocations = locations.filter(
    (l) => l.active && l.id !== location.id
  );

  useEffect(() => {
    if (!opened) return;
    setQty(initialQty && initialQty > 0 ? String(initialQty) : "");
    setMode("chips");
    setDate(todayISO());
    setReference("");
    setParty("");
    setNote("");
    setDirection("out");
    setReason("");
    setToLocationId("");
    setDetailsOpen(false);
    setError(null);
    setBusy(false);
  }, [opened, type, item.id, location.id, initialQty]);

  const copy = COPY[type];
  const numericQty = Number(qty);
  const qtyValid = qty.trim() !== "" && Number.isFinite(numericQty) && numericQty > 0;

  const pressKey = (key: string) => {
    setError(null);
    setQty((prev) => {
      if (key === "⌫") return prev.slice(0, -1);
      if (key === ".") {
        if (prev.includes(".")) return prev;
        return prev === "" ? "0." : prev + ".";
      }
      if (prev === "0") return key;
      if (prev.length >= 8) return prev;
      return prev + key;
    });
  };

  const failText = (
    res: { reason: LedgerFailReason; onHand?: number },
    destinationName?: string
  ): string => {
    switch (res.reason) {
      case "negative_stock":
        return `Only ${fmtQty(res.onHand ?? onHand)} ${item.unit} recorded at ${location.name}. Count stock or record the delivery first.`;
      case "reason_required":
        return "Choose a reason for the adjustment.";
      case "note_required":
        return "Add a note for the return.";
      case "duplicate_client_id":
        return "That entry was already saved. Nothing was added twice.";
      case "same_location":
        return "Choose a different destination location.";
      default:
        return destinationName
          ? `Could not move stock to ${destinationName}.`
          : "Could not save the movement.";
    }
  };

  const save = async () => {
    if (busy) return;
    if (!qtyValid) {
      setError("Choose an amount first.");
      return;
    }
    if (type === "adjustment" && !reason) {
      setError("Choose a reason for the adjustment.");
      return;
    }
    if (type === "return" && !note.trim()) {
      setError("Add a note for the return.");
      return;
    }
    if (type === "transfer" && !toLocationId) {
      setError("Choose where the stock is going.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const destination = otherLocations.find((l) => l.id === toLocationId);
      if (type === "transfer") {
        const res = await recordTransfer({
          itemId: item.id,
          fromLocationId: location.id,
          toLocationId,
          qty: numericQty,
          date,
          reference,
          note,
          recordedBy: "",
        });
        if (!res.ok) {
          setError(failText(res, destination?.name));
          return;
        }
        const key = Date.now();
        showUndo({
          key,
          msg: `Moved ${fmtQty(numericQty)} ${item.unit} to ${destination?.name ?? "location"}`,
          fn: () => {
            void undoUnsyncedMovement(res.out.id).then((u) => {
              if (!u.ok && u.reason === "already_synced") {
                showUndo({
                  key: Date.now(),
                  msg: "Already synced — use Reverse instead",
                  fn: () => clearUndo(),
                });
                return;
              }
              clearUndo();
            });
          },
        });
        window.setTimeout(() => clearUndoIf(key), 6000);
        closeSheet(onClosed);
        return;
      }

      const res = await recordMovement({
        itemId: item.id,
        locationId: location.id,
        type,
        qty: numericQty,
        date,
        reference,
        party,
        note,
        reason: type === "adjustment" ? reason : undefined,
        direction: type === "adjustment" ? direction : undefined,
        reportId,
      });
      if (!res.ok) {
        setError(failText(res));
        return;
      }
      const key = Date.now();
      showUndo({
        key,
        msg: `${copy.title} saved · ${fmtQty(numericQty)} ${item.unit} at ${location.name}`,
        fn: () => {
          void undoUnsyncedMovement(res.movement.id).then((u) => {
            if (!u.ok && u.reason === "already_synced") {
              showUndo({
                key: Date.now(),
                msg: "Already synced — use Reverse instead",
                fn: () => clearUndo(),
              });
              return;
            }
            clearUndo();
          });
        },
      });
      window.setTimeout(() => clearUndoIf(key), 6000);
      closeSheet(onClosed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label={`${copy.title} stock`}>
      <span className="font-display text-2xl block mb-1">
        {copy.title} · {item.name}
      </span>
      <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
        {location.name} · {fmtQty(onHand)} {item.unit} on hand
      </p>
      {reportId && (
        <p
          className="text-sm mb-3"
          data-testid="move-linked-note"
          style={{ color: "var(--muted)" }}
        >
          Linked to this diary report. Saving issues stock; the diary row stays as written.
        </p>
      )}

      <div className="flex flex-col gap-3">
        {type === "transfer" && (
          <div>
            <span className="font-display text-lg block mb-1">Move to</span>
            {otherLocations.length === 0 ? (
              <p className="text-sm" data-testid="move-no-destination">
                No other location yet. Add a location in the register first.
              </p>
            ) : (
              <div className="flex gap-2 flex-wrap" role="group" aria-label="Destination location">
                {otherLocations.map((loc) => (
                  <button
                    key={loc.id}
                    type="button"
                    className={`chip ${toLocationId === loc.id ? "on" : ""}`}
                    aria-pressed={toLocationId === loc.id}
                    data-testid={`move-to-${loc.id}`}
                    onClick={() => {
                      setToLocationId(loc.id);
                      setError(null);
                    }}
                  >
                    {loc.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {type === "adjustment" && (
          <>
            <div>
              <span className="font-display text-lg block mb-1">Direction</span>
              <div className="flex gap-2" role="group" aria-label="Adjustment direction">
                <button
                  type="button"
                  className={`chip flex-1 justify-center ${direction === "out" ? "on" : ""}`}
                  aria-pressed={direction === "out"}
                  data-testid="move-dir-out"
                  onClick={() => setDirection("out")}
                >
                  − Remove
                </button>
                <button
                  type="button"
                  className={`chip flex-1 justify-center ${direction === "in" ? "on" : ""}`}
                  aria-pressed={direction === "in"}
                  data-testid="move-dir-in"
                  onClick={() => setDirection("in")}
                >
                  + Add
                </button>
              </div>
            </div>
            <div>
              <span className="font-display text-lg block mb-1">
                Reason (required)
              </span>
              <div className="flex gap-2 flex-wrap" role="group" aria-label="Adjustment reason">
                {ADJUST_REASONS.map((r) => (
                  <button
                    key={r.value}
                    type="button"
                    className={`chip ${reason === r.value ? "on" : ""}`}
                    aria-pressed={reason === r.value}
                    data-testid={`move-reason-${r.value}`}
                    onClick={() => {
                      setReason(r.value);
                      setError(null);
                    }}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        <div>
          <span className="font-display text-lg block mb-1">
            Amount ({item.unit})
          </span>
          <div className="flex gap-2 flex-wrap" role="group" aria-label="Quick amounts">
            {QTY_CHIPS.map((n) => (
              <button
                key={n}
                type="button"
                className={`chip flex-1 justify-center tabular-nums ${
                  qty === String(n) ? "on" : ""
                }`}
                aria-pressed={qty === String(n)}
                data-testid={`move-qty-${n}`}
                onClick={() => {
                  setQty(String(n));
                  setMode("chips");
                  setError(null);
                }}
              >
                {n}
              </button>
            ))}
            <button
              type="button"
              className={`chip flex-1 justify-center ${mode === "pad" ? "on" : ""}`}
              aria-pressed={mode === "pad"}
              data-testid="move-qty-other"
              onClick={() => {
                setMode("pad");
                setError(null);
              }}
            >
              Other
            </button>
          </div>
          <p
            className="font-display text-3xl mt-3 tabular-nums"
            data-testid="move-qty-display"
          >
            {qtyValid ? `${fmtQty(numericQty)} ${item.unit}` : "0 " + item.unit}
          </p>
          {mode === "pad" && (
            <div
              className="grid grid-cols-3 gap-2 mt-2"
              role="group"
              aria-label="Number pad"
              data-testid="move-numpad"
            >
              {PAD_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="btn-56 justify-center tabular-nums"
                  style={{ fontSize: 22 }}
                  aria-label={key === "⌫" ? "Backspace" : key}
                  data-testid={`move-key-${key}`}
                  onClick={() => pressKey(key)}
                >
                  {key}
                </button>
              ))}
            </div>
          )}
        </div>

        {type === "return" && (
          <div>
            <label htmlFor="move-note" className="font-display text-lg block mb-1">
              Note (required)
            </label>
            <input
              id="move-note"
              type="text"
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                setError(null);
              }}
              className="btn-56 w-full px-4 text-left"
              placeholder="e.g. unused bags returned"
              data-testid="move-note"
              autoComplete="off"
            />
          </div>
        )}

        <div>
          <button
            type="button"
            className="chip"
            aria-expanded={detailsOpen}
            data-testid="move-details-toggle"
            onClick={() => setDetailsOpen((v) => !v)}
          >
            {detailsOpen ? "Hide details" : "Add reference or note"}
          </button>
        </div>

        {detailsOpen && (
          <div className="flex flex-col gap-3">
            <div>
              <label htmlFor="move-date" className="font-display text-lg block mb-1">
                Date
              </label>
              <input
                id="move-date"
                type="date"
                value={date}
                onChange={(e) => e.target.value && setDate(e.target.value)}
                className="btn-56 w-full px-4"
                data-testid="move-date"
              />
            </div>
            {type === "receipt" && (
              <div>
                <label htmlFor="move-party" className="font-display text-lg block mb-1">
                  Supplier (optional)
                </label>
                <input
                  id="move-party"
                  type="text"
                  value={party}
                  onChange={(e) => setParty(e.target.value)}
                  className="btn-56 w-full px-4 text-left"
                  data-testid="move-party"
                  autoComplete="off"
                />
              </div>
            )}
            <div>
              <label htmlFor="move-reference" className="font-display text-lg block mb-1">
                Reference / docket (optional)
              </label>
              <input
                id="move-reference"
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                className="btn-56 w-full px-4 text-left"
                data-testid="move-reference"
                autoComplete="off"
              />
            </div>
            {type !== "return" && (
              <div>
                <label htmlFor="move-note-optional" className="font-display text-lg block mb-1">
                  Note (optional)
                </label>
                <input
                  id="move-note-optional"
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="btn-56 w-full px-4 text-left"
                  data-testid="move-note-optional"
                  autoComplete="off"
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="flex items-start gap-2 font-semibold"
            data-testid="move-error"
          >
            <Icon name="warning" size={18} /> <span>{error}</span>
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
          data-testid="move-save"
          disabled={busy}
          onClick={() => void save()}
        >
          {qtyValid ? `${copy.verb} · ${fmtQty(numericQty)} ${item.unit}` : copy.verb}
        </button>
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          Reference and note are optional. Undo is available for 6 seconds while
          the entry is unsynced.
        </p>
      </div>
    </SheetWrap>
  );
}
