/* Add item sheet — one item, one unit, one location, optional opening stock
   and thresholds. Creating the item, its level and its opening movement runs
   in one ledger transaction. */
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, todayISO } from "../db";
import { UNITS, type Unit } from "../config";
import { createItem, type LedgerFailReason } from "./ledger";
import type { StockLocation } from "./types";
import { SheetWrap } from "../components/SheetWrap";
import { Icon } from "../icons";

function message(reason: LedgerFailReason): string {
  switch (reason) {
    case "invalid_name":
      return "Enter an item name.";
    case "location_not_found":
      return "Choose a location.";
    case "invalid_unit":
      return "Choose a unit.";
    case "invalid_qty":
      return "Opening stock must be 0 or more.";
    case "invalid_level":
      return "Levels must be 0 or more.";
    case "unit_mismatch":
      return "An item with this name uses a different unit. One unit per item.";
    case "level_exists":
      return "This item already has a level at that location.";
    case "duplicate_item":
      return "That name belongs to sample stock. Delete sample data or pick another name.";
    default:
      return "Could not save the item.";
  }
}

function num(value: string): number {
  return value.trim() === "" ? 0 : Number(value);
}

export function AddItemSheet({
  opened,
  onClosed,
}: {
  opened: boolean;
  onClosed: () => void;
}) {
  const locations = useLiveQuery(
    () => db.stockLocations.toArray(),
    [],
    [] as StockLocation[]
  );
  const activeLocations = locations
    .filter((l) => l.active)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));

  const [name, setName] = useState("");
  const [unit, setUnit] = useState<Unit>("bags");
  const [category, setCategory] = useState("Material");
  const [locationId, setLocationId] = useState("");
  const [opening, setOpening] = useState("0");
  const [reorder, setReorder] = useState("0");
  const [target, setTarget] = useState("0");
  const [supplier, setSupplier] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    setName("");
    setUnit("bags");
    setCategory("Material");
    setLocationId("");
    setOpening("0");
    setReorder("0");
    setTarget("0");
    setSupplier("");
    setError(null);
    setBusy(false);
  }, [opened]);

  useEffect(() => {
    if (!opened) return;
    if (!locationId && activeLocations.length > 0) {
      setLocationId(activeLocations[0]!.id);
    }
  }, [opened, locationId, activeLocations]);

  const save = async () => {
    if (busy) return;
    if (!name.trim()) {
      setError("Enter an item name.");
      return;
    }
    if (!locationId) {
      setError("Choose a location. Add a location first if the list is empty.");
      return;
    }
    const openingQty = num(opening);
    const reorderLevel = num(reorder);
    const targetQty = num(target);
    if (!Number.isFinite(openingQty) || openingQty < 0) {
      setError("Opening stock must be 0 or more.");
      return;
    }
    if (
      !Number.isFinite(reorderLevel) ||
      !Number.isFinite(targetQty) ||
      reorderLevel < 0 ||
      targetQty < 0
    ) {
      setError("Levels must be 0 or more.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await createItem({
        name,
        unit,
        category,
        locationId,
        openingQty,
        openingDate: todayISO(),
        reorderLevel,
        targetQty,
        supplier,
      });
      if (res.ok) {
        onClosed();
      } else {
        setError(message(res.reason));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Add item">
      <span className="font-display text-2xl block mb-3">Add item</span>
      <div className="flex flex-col gap-3">
        <div>
          <label htmlFor="add-item-name" className="font-display text-lg block mb-1">
            Item name
          </label>
          <input
            id="add-item-name"
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            className="btn-56 w-full px-4 text-left"
            placeholder="e.g. Cement"
            data-testid="add-item-name"
            autoComplete="off"
          />
        </div>

        <div className="flex gap-3 flex-wrap">
          <div className="min-w-0 flex-1">
            <label htmlFor="add-item-unit" className="font-display text-lg block mb-1">
              Unit
            </label>
            <select
              id="add-item-unit"
              value={unit}
              onChange={(e) => setUnit(e.target.value as Unit)}
              className="btn-56 w-full px-4 text-left"
              data-testid="add-item-unit"
            >
              {UNITS.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0 flex-1">
            <label htmlFor="add-item-category" className="font-display text-lg block mb-1">
              Category
            </label>
            <select
              id="add-item-category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="btn-56 w-full px-4 text-left"
              data-testid="add-item-category"
            >
              {["Material", "Consumable", "Tool", "Other"].map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="text-xs -mt-2" style={{ color: "var(--muted)" }}>
          One unit per item. It locks once a movement exists.
        </p>

        <div>
          <span className="font-display text-lg block mb-1">Location</span>
          {activeLocations.length === 0 ? (
            <p className="text-sm" data-testid="add-item-no-locations">
              No locations yet. Close this sheet and tap Add location first.
            </p>
          ) : (
            <div className="flex gap-2 flex-wrap" role="group" aria-label="Location">
              {activeLocations.map((loc) => (
                <button
                  key={loc.id}
                  type="button"
                  className={`chip ${locationId === loc.id ? "on" : ""}`}
                  aria-pressed={locationId === loc.id}
                  data-testid={`add-item-loc-${loc.id}`}
                  onClick={() => {
                    setLocationId(loc.id);
                    setError(null);
                  }}
                >
                  {loc.name}
                </button>
              ))}
            </div>
          )}
        </div>

        <div>
          <label htmlFor="add-item-opening" className="font-display text-lg block mb-1">
            Opening stock (optional)
          </label>
          <input
            id="add-item-opening"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={opening}
            onChange={(e) => setOpening(e.target.value)}
            className="btn-56 w-full px-4 text-left tabular-nums"
            data-testid="add-item-opening"
          />
          <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
            Counted when the item is added. Leave 0 to add opening stock later.
          </p>
        </div>

        <div className="flex gap-3 flex-wrap">
          <div className="min-w-0 flex-1">
            <label htmlFor="add-item-reorder" className="font-display text-lg block mb-1">
              Reorder level
            </label>
            <input
              id="add-item-reorder"
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              value={reorder}
              onChange={(e) => setReorder(e.target.value)}
              className="btn-56 w-full px-4 text-left tabular-nums"
              data-testid="add-item-reorder"
            />
          </div>
          <div className="min-w-0 flex-1">
            <label htmlFor="add-item-target" className="font-display text-lg block mb-1">
              Order up to
            </label>
            <input
              id="add-item-target"
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="btn-56 w-full px-4 text-left tabular-nums"
              data-testid="add-item-target"
            />
          </div>
        </div>
        <p className="text-xs -mt-2" style={{ color: "var(--muted)" }}>
          0 reorder level means no alert yet.
        </p>

        <div>
          <label htmlFor="add-item-supplier" className="font-display text-lg block mb-1">
            Supplier (optional)
          </label>
          <input
            id="add-item-supplier"
            type="text"
            value={supplier}
            onChange={(e) => setSupplier(e.target.value)}
            className="btn-56 w-full px-4 text-left"
            data-testid="add-item-supplier"
            autoComplete="off"
          />
        </div>

        {error && (
          <p
            role="alert"
            className="flex items-center gap-2 font-semibold"
            data-testid="add-item-error"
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
          data-testid="add-item-save"
          disabled={busy}
          onClick={() => void save()}
        >
          Save item
        </button>
      </div>
    </SheetWrap>
  );
}
