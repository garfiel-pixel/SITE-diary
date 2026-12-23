/* Confirm draft card (A2, gate G24). Shows a movement draft — from the
   on-device model or the rules fallback — with its label, editable fields
   and an explicit Confirm & save button. Nothing reaches Dexie until the
   person taps Confirm; Discard leaves no trace. */
import { useState } from "react";
import { DRAFT_LABEL } from "./guard";
import {
  DRAFT_TYPES,
  DRAFT_TYPE_LABEL,
  type DraftCatalogue,
  type DraftType,
  type MovementDraft,
} from "./validate";
import { fmtQty } from "../register/format";

const SURFACE = {
  border: "1px solid var(--rule)",
  borderRadius: 12,
  background: "var(--field)",
} as const;

export function ConfirmDraft({
  draft,
  catalogue,
  busy,
  error,
  onConfirm,
  onDiscard,
  onChange,
}: {
  draft: MovementDraft;
  catalogue: DraftCatalogue;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onDiscard: () => void;
  onChange: (next: MovementDraft) => void;
}) {
  const [editing, setEditing] = useState(false);
  const items = catalogue.items.filter((i) => i.active);
  const locations = catalogue.locations.filter((l) => l.active);
  const qtyOk = Number.isFinite(draft.qty) && draft.qty > 0;

  return (
    <div data-testid="confirm-draft" className="p-3 mt-3" style={SURFACE}>
      <p
        className="text-xs font-semibold mb-2"
        data-testid="draft-label"
        style={{ color: "var(--muted)" }}
      >
        {DRAFT_LABEL}
      </p>

      {editing ? (
        <div className="flex flex-col gap-2 mb-3">
          <label className="text-sm font-semibold">
            Type
            <select
              data-testid="draft-type"
              className="min-h-[48px] w-full mt-1"
              value={draft.type}
              onChange={(e) =>
                onChange({ ...draft, type: e.target.value as DraftType })
              }
            >
              {DRAFT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {DRAFT_TYPE_LABEL[t]}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm font-semibold">
            Item
            <select
              data-testid="draft-item"
              className="min-h-[48px] w-full mt-1"
              value={draft.itemId}
              onChange={(e) => {
                const item = items.find((i) => i.id === e.target.value);
                if (item) onChange({ ...draft, itemId: item.id, itemName: item.name, unit: item.unit });
              }}
            >
              {items.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} ({i.unit})
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm font-semibold">
            Quantity ({draft.unit})
            <input
              data-testid="draft-qty"
              className="min-h-[48px] w-full mt-1 px-2"
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              value={Number.isFinite(draft.qty) ? draft.qty : ""}
              onChange={(e) => {
                const n = Number(e.target.value);
                onChange({ ...draft, qty: Number.isFinite(n) ? n : 0 });
              }}
            />
          </label>
          <label className="text-sm font-semibold">
            Location
            <select
              data-testid="draft-location"
              className="min-h-[48px] w-full mt-1"
              value={draft.locationId}
              onChange={(e) => {
                const loc = locations.find((l) => l.id === e.target.value);
                if (loc) onChange({ ...draft, locationId: loc.id, locationName: loc.name });
              }}
            >
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm mb-3">
          <dt style={{ color: "var(--muted)" }}>Type</dt>
          <dd data-testid="draft-view-type">{DRAFT_TYPE_LABEL[draft.type]}</dd>
          <dt style={{ color: "var(--muted)" }}>Item</dt>
          <dd data-testid="draft-view-item">{draft.itemName}</dd>
          <dt style={{ color: "var(--muted)" }}>Quantity</dt>
          <dd data-testid="draft-view-qty" className="tabular-nums">
            {fmtQty(draft.qty)} {draft.unit}
          </dd>
          <dt style={{ color: "var(--muted)" }}>Location</dt>
          <dd data-testid="draft-view-location">{draft.locationName}</dd>
        </dl>
      )}

      {error && (
        <p
          role="alert"
          data-testid="draft-error"
          className="text-sm mb-2"
          style={{ color: "var(--band)" }}
        >
          {error}
        </p>
      )}

      <div className="flex gap-2 flex-wrap">
        <button
          type="button"
          className="chip"
          data-testid="draft-edit"
          aria-pressed={editing}
          onClick={() => setEditing((v) => !v)}
        >
          {editing ? "Done editing" : "Edit"}
        </button>
        <button
          type="button"
          className="chip"
          data-testid="draft-confirm"
          disabled={busy || !qtyOk}
          style={{
            background: "var(--accent)",
            color: "var(--on-accent)",
            borderColor: "transparent",
          }}
          onClick={onConfirm}
        >
          {busy ? "Saving…" : "Confirm & save"}
        </button>
        <button
          type="button"
          className="chip"
          data-testid="draft-discard"
          disabled={busy}
          onClick={onDiscard}
        >
          Discard
        </button>
      </div>
      <p className="text-xs mt-2" style={{ color: "var(--muted)" }}>
        Nothing is saved until Confirm. Unclear items are asked, not guessed.
      </p>
    </div>
  );
}
