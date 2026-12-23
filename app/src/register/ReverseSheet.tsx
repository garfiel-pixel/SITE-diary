/* Reverse sheet — a posted mistake is corrected with a reversal row and a
   reason; the original row stays in the ledger. */
import { useEffect, useState } from "react";
import type { StockMovement } from "./types";
import { reverseMovement, type LedgerFailReason } from "./ledger";
import { fmtQty, fmtShortDate } from "./format";
import { SheetWrap, closeSheet } from "../components/SheetWrap";
import { Icon } from "../icons";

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

const QUICK_REASONS = [
  "Entry mistake",
  "Wrong quantity",
  "Wrong item",
  "Duplicate",
];

function message(reason: LedgerFailReason, onHand?: number, unit?: string): string {
  switch (reason) {
    case "reason_required":
      return "Enter a reason for the reversal.";
    case "already_reversed":
      return "This row was already reversed.";
    case "cannot_reverse_reversal":
      return "A reversal cannot be reversed. Post a new movement instead.";
    case "cannot_reverse_count_adjustment":
      return "A count-generated adjustment is corrected with a new count, not a reversal.";
    case "opening_not_only_movement":
      return "Opening stock can only be reversed while it is the only movement.";
    case "negative_stock":
      return `That reversal would make stock negative (${fmtQty(onHand ?? 0)} ${unit ?? ""} on hand).`;
    default:
      return "Could not reverse the movement.";
  }
}

export function ReverseSheet({
  opened,
  onClosed,
  movement,
  unit,
}: {
  opened: boolean;
  onClosed: () => void;
  movement: StockMovement;
  unit: string;
}) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    setReason("");
    setError(null);
    setBusy(false);
  }, [opened, movement.id]);

  const save = async () => {
    if (busy) return;
    if (!reason.trim()) {
      setError("Enter a reason for the reversal.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await reverseMovement({
        movementId: movement.id,
        reason,
      });
      if (res.ok) {
        closeSheet(onClosed);
        return;
      }
      setError(message(res.reason, res.onHand, unit));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Reverse movement">
      <span className="font-display text-2xl block mb-1">Reverse movement</span>
      <p className="text-sm mb-3" data-testid="reverse-summary">
        {TYPE_LABEL[movement.type]} · {fmtQty(movement.qty)} {unit} ·{" "}
        {fmtShortDate(movement.date)}
      </p>
      <div className="flex flex-col gap-3">
        <div>
          <span className="font-display text-lg block mb-1">Quick reasons</span>
          <div className="flex gap-2 flex-wrap" role="group" aria-label="Quick reasons">
            {QUICK_REASONS.map((r) => (
              <button
                key={r}
                type="button"
                className={`chip ${reason === r ? "on" : ""}`}
                aria-pressed={reason === r}
                data-testid={`reverse-chip-${r.toLowerCase().replace(/\s+/g, "-")}`}
                onClick={() => {
                  setReason(r);
                  setError(null);
                }}
              >
                {r}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label htmlFor="reverse-reason" className="font-display text-lg block mb-1">
            Reason (required)
          </label>
          <input
            id="reverse-reason"
            type="text"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setError(null);
            }}
            className="btn-56 w-full px-4 text-left"
            placeholder="Why is this being reversed?"
            data-testid="reverse-reason"
            autoComplete="off"
          />
        </div>
        {error && (
          <p
            role="alert"
            className="flex items-start gap-2 font-semibold"
            data-testid="reverse-error"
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
          data-testid="reverse-save"
          disabled={busy}
          onClick={() => void save()}
        >
          Reverse movement
        </button>
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          The original row stays in the ledger; a reversal row is added with the
          opposite effect.
        </p>
      </div>
    </SheetWrap>
  );
}
