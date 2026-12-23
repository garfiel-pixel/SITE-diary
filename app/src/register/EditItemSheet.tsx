/* Edit item + level sheet. The unit locks once any movement exists for the
   item; an item with no movements can be deleted, otherwise deactivated. */
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../db";
import { UNITS, type Unit } from "../config";
import {
  deleteItem,
  setItemActive,
  updateItemAndLevel,
  type LedgerFailReason,
} from "./ledger";
import type { StockItem, StockLevel } from "./types";
import { SheetWrap } from "../components/SheetWrap";
import { Icon } from "../icons";

function message(reason: LedgerFailReason): string {
  switch (reason) {
    case "invalid_name":
      return "Enter an item name.";
    case "invalid_unit":
      return "Choose a unit.";
    case "invalid_level":
      return "Levels must be 0 or more.";
    case "unit_locked":
      return "Unit is locked because movements exist for this item.";
    case "has_movements":
      return "This item has movements. Deactivate it instead of deleting.";
    default:
      return "Could not save the item.";
  }
}

export function EditItemSheet({
  opened,
  onClosed,
  onRemoved,
  item,
  locationId,
  level,
}: {
  opened: boolean;
  onClosed: () => void;
  onRemoved: () => void;
  item: StockItem;
  locationId: string;
  level: StockLevel | undefined;
}) {
  const movementCount = useLiveQuery(
    () => db.stockMovements.where("itemId").equals(item.id).count(),
    [item.id],
    0
  );
  const unitLocked = movementCount > 0;

  const [name, setName] = useState(item.name);
  const [category, setCategory] = useState(item.category);
  const [unit, setUnit] = useState<Unit>(item.unit);
  const [reorder, setReorder] = useState(String(level?.reorderLevel ?? 0));
  const [target, setTarget] = useState(String(level?.targetQty ?? 0));
  const [supplier, setSupplier] = useState(level?.supplier ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    setName(item.name);
    setCategory(item.category);
    setUnit(item.unit);
    setReorder(String(level?.reorderLevel ?? 0));
    setTarget(String(level?.targetQty ?? 0));
    setSupplier(level?.supplier ?? "");
    setError(null);
    setBusy(false);
  }, [opened, item, level]);

  const save = async () => {
    if (busy) return;
    if (!name.trim()) {
      setError("Enter an item name.");
      return;
    }
    const reorderLevel = reorder.trim() === "" ? 0 : Number(reorder);
    const targetQty = target.trim() === "" ? 0 : Number(target);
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
      const res = await updateItemAndLevel({
        itemId: item.id,
        locationId,
        name,
        category,
        unit,
        reorderLevel,
        targetQty,
        supplier,
      });
      if (res.ok) onClosed();
      else setError(message(res.reason));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (unitLocked) {
        const res = await setItemActive(item.id, false);
        if (res.ok) {
          onClosed();
          onRemoved();
        } else setError(message(res.reason));
      } else {
        const res = await deleteItem(item.id);
        if (res.ok) {
          onClosed();
          onRemoved();
        } else setError(message(res.reason));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Edit item">
      <span className="font-display text-2xl block mb-3">Edit item</span>
      <div className="flex flex-col gap-3">
        <div>
          <label htmlFor="edit-item-name" className="font-display text-lg block mb-1">
            Item name
          </label>
          <input
            id="edit-item-name"
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            className="btn-56 w-full px-4 text-left"
            data-testid="edit-item-name"
            autoComplete="off"
          />
        </div>

        <div className="flex gap-3 flex-wrap">
          <div className="min-w-0 flex-1">
            <label htmlFor="edit-item-unit" className="font-display text-lg block mb-1">
              Unit
            </label>
            <select
              id="edit-item-unit"
              value={unit}
              disabled={unitLocked}
              onChange={(e) => setUnit(e.target.value as Unit)}
              className="btn-56 w-full px-4 text-left"
              data-testid="edit-item-unit"
            >
              {UNITS.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0 flex-1">
            <label htmlFor="edit-item-category" className="font-display text-lg block mb-1">
              Category
            </label>
            <select
              id="edit-item-category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="btn-56 w-full px-4 text-left"
              data-testid="edit-item-category"
            >
              {["Material", "Consumable", "Tool", "Other"].map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        {unitLocked && (
          <p className="text-xs -mt-2" data-testid="edit-item-unit-lock" style={{ color: "var(--muted)" }}>
            Unit is locked because movements exist for this item.
          </p>
        )}

        <div className="flex gap-3 flex-wrap">
          <div className="min-w-0 flex-1">
            <label htmlFor="edit-item-reorder" className="font-display text-lg block mb-1">
              Reorder level
            </label>
            <input
              id="edit-item-reorder"
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              value={reorder}
              onChange={(e) => setReorder(e.target.value)}
              className="btn-56 w-full px-4 text-left tabular-nums"
              data-testid="edit-item-reorder"
            />
          </div>
          <div className="min-w-0 flex-1">
            <label htmlFor="edit-item-target" className="font-display text-lg block mb-1">
              Order up to
            </label>
            <input
              id="edit-item-target"
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="btn-56 w-full px-4 text-left tabular-nums"
              data-testid="edit-item-target"
            />
          </div>
        </div>

        <div>
          <label htmlFor="edit-item-supplier" className="font-display text-lg block mb-1">
            Supplier (optional)
          </label>
          <input
            id="edit-item-supplier"
            type="text"
            value={supplier}
            onChange={(e) => setSupplier(e.target.value)}
            className="btn-56 w-full px-4 text-left"
            data-testid="edit-item-supplier"
            autoComplete="off"
          />
        </div>

        {error && (
          <p
            role="alert"
            className="flex items-center gap-2 font-semibold"
            data-testid="edit-item-error"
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
          data-testid="edit-item-save"
          disabled={busy}
          onClick={() => void save()}
        >
          Save changes
        </button>

        <button
          type="button"
          className="chip w-full justify-center"
          data-testid={unitLocked ? "edit-item-deactivate" : "edit-item-delete"}
          disabled={busy}
          onClick={() => void remove()}
        >
          <Icon name="trash" size={16} />
          {unitLocked ? "Deactivate item" : "Delete item"}
        </button>
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          {unitLocked
            ? "An item with movements is deactivated, never deleted; its history stays readable."
            : "This item has no movements, so it can be deleted."}
        </p>
      </div>
    </SheetWrap>
  );
}
