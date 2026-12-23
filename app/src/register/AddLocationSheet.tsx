/* Add location sheet — a site, yard or store. Sites reuse the diary's site
   identity (normalizeSiteKey) so one naming model spans both ledgers. */
import { useEffect, useState } from "react";
import { createLocation, type LedgerFailReason } from "./ledger";
import type { LocationKind } from "./types";
import { SheetWrap } from "../components/SheetWrap";
import { RadioChips, type RadioChipOption } from "../components/RadioChips";
import { Icon } from "../icons";

const KIND_OPTIONS: readonly RadioChipOption<LocationKind>[] = [
  { value: "site", label: "Site", testId: "add-location-kind-site" },
  { value: "yard", label: "Yard", testId: "add-location-kind-yard" },
  { value: "store", label: "Store", testId: "add-location-kind-store" },
];

function message(reason: LedgerFailReason): string {
  switch (reason) {
    case "invalid_name":
      return "Enter a location name.";
    case "duplicate_location":
      return "A location with that name already exists. Pick it from the list.";
    case "invalid_kind":
      return "Choose site, yard or store.";
    default:
      return "Could not save the location.";
  }
}

export function AddLocationSheet({
  opened,
  onClosed,
}: {
  opened: boolean;
  onClosed: () => void;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<LocationKind>("site");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    setName("");
    setKind("site");
    setError(null);
    setBusy(false);
  }, [opened]);

  const save = async () => {
    if (busy) return;
    if (!name.trim()) {
      setError("Enter a location name.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await createLocation({ name, kind });
      if (res.ok) onClosed();
      else setError(message(res.reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Add location">
      <span className="font-display text-2xl block mb-3">Add location</span>
      <div className="flex flex-col gap-3">
        <div>
          <label htmlFor="add-location-name" className="font-display text-lg block mb-1">
            Location name
          </label>
          <input
            id="add-location-name"
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            className="btn-56 w-full px-4 text-left"
            placeholder="e.g. Site X or Yard"
            data-testid="add-location-name"
            autoComplete="off"
          />
        </div>
        <div>
          <span className="font-display text-lg block mb-1">Kind</span>
          <RadioChips
            label="Location kind"
            value={kind}
            options={KIND_OPTIONS}
            onChange={setKind}
          />
        </div>
        {error && (
          <p
            role="alert"
            className="flex items-center gap-2 font-semibold"
            data-testid="add-location-error"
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
          data-testid="add-location-save"
          disabled={busy}
          onClick={() => void save()}
        >
          Save location
        </button>
      </div>
    </SheetWrap>
  );
}
