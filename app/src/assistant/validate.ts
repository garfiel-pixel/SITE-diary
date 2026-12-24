/* Movement draft validation (A2, gate G24). A draft — from the model or the
   rules parser — must match a fixed shape and resolve to an existing active
   item and location, a positive quantity that appears in the note, and the
   item's own unit. Anything else is rejected with a reason; nothing is
   guessed or auto-corrected. Pure: no Dexie, no DOM. */

export type DraftType = "receipt" | "issue" | "return";

export const DRAFT_TYPES: readonly DraftType[] = ["receipt", "issue", "return"];

export const DRAFT_TYPE_LABEL: Record<DraftType, string> = {
  receipt: "Delivery",
  issue: "Issue",
  return: "Return",
};

export interface MovementDraft {
  type: DraftType;
  itemId: string;
  itemName: string;
  unit: string;
  qty: number;
  locationId: string;
  locationName: string;
}

export interface DraftCatalogue {
  items: readonly { id: string; name: string; unit: string; active: boolean }[];
  locations: readonly { id: string; name: string; active: boolean }[];
}

export type DraftFailReason =
  | "invalid_json"
  | "invalid_shape"
  | "bad_type"
  | "bad_qty"
  | "unknown_item"
  | "unknown_location"
  | "unit_mismatch"
  | "quantity_mismatch";

export type DraftResult =
  | { ok: true; draft: MovementDraft }
  | { ok: false; reason: DraftFailReason };

const MAX_QTY = 1_000_000;

/** Common ways people and models write a unit, mapped to the catalogue
    spelling. Only spelling variants of the same unit are accepted — a
    different unit (tonnes for a bags item) is still a mismatch. */
const UNIT_ALIAS: Record<string, string> = {
  bag: "bags",
  bags: "bags",
  tonne: "tonnes",
  tonnes: "tonnes",
  ton: "tonnes",
  tons: "tonnes",
  load: "loads",
  loads: "loads",
  pc: "pcs",
  pcs: "pcs",
  piece: "pcs",
  pieces: "pcs",
  length: "lengths",
  lengths: "lengths",
  "m3": "m\u00b3",
  "m\u00b3": "m\u00b3",
  gal: "gal",
  gallon: "gal",
  gallons: "gal",
  roll: "rolls",
  rolls: "rolls",
  kg: "kg",
  kgs: "kg",
  kilo: "kg",
  kilos: "kg",
};

/** Catalogue spelling for a unit token, or "" when it is not a known unit. */
export function normaliseUnit(unit: string): string {
  const key = unit.trim().toLowerCase();
  return UNIT_ALIAS[key] ?? "";
}

/** Unit key for comparison: catalogue spelling, else the trimmed lowercase text. */
function unitKey(unit: string): string {
  return normaliseUnit(unit) || unit.trim().toLowerCase();
}

function roundQty(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

/** Numbers written in the note, e.g. "received 40 bags" → [40]. */
export function numbersInNote(note: string): number[] {
  const out: number[] = [];
  for (const m of note.matchAll(/\d+(?:\.\d+)?/g)) {
    const n = Number(m[0]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** Check a parsed value against the note and the live catalogue. */
export function validateMovementDraft(
  value: unknown,
  note: string,
  catalogue: DraftCatalogue
): DraftResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "invalid_shape" };
  }
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.type !== "string" ||
    typeof raw.item !== "string" ||
    typeof raw.location !== "string" ||
    (typeof raw.qty !== "number" && typeof raw.qty !== "string")
  ) {
    return { ok: false, reason: "invalid_shape" };
  }
  const type = raw.type.trim().toLowerCase();
  if (!DRAFT_TYPES.includes(type as DraftType)) {
    return { ok: false, reason: "bad_type" };
  }
  const qty = roundQty(Number(raw.qty));
  if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) {
    return { ok: false, reason: "bad_qty" };
  }

  // The quantity must be a number the note actually contains — the model may
  // not invent or alter an amount.
  const written = numbersInNote(note);
  if (!written.some((n) => Math.abs(n - qty) < 1e-6)) {
    return { ok: false, reason: "quantity_mismatch" };
  }

  const itemName = raw.item.trim().toLowerCase();
  const item = catalogue.items.find(
    (i) => i.active && i.name.trim().toLowerCase() === itemName
  );
  if (!item) return { ok: false, reason: "unknown_item" };

  const locationName = raw.location.trim().toLowerCase();
  const location = catalogue.locations.find(
    (l) => l.active && l.name.trim().toLowerCase() === locationName
  );
  if (!location) return { ok: false, reason: "unknown_location" };

  const unit = typeof raw.unit === "string" ? unitKey(raw.unit) : "";
  if (typeof raw.unit === "string" && raw.unit.trim() && unit !== unitKey(item.unit)) {
    return { ok: false, reason: "unit_mismatch" };
  }

  return {
    ok: true,
    draft: {
      type: type as DraftType,
      itemId: item.id,
      itemName: item.name,
      unit: item.unit,
      qty,
      locationId: location.id,
      locationName: location.name,
    },
  };
}

/** Parse model text as JSON, then validate it. */
export function parseMovementDraft(
  raw: string,
  note: string,
  catalogue: DraftCatalogue
): DraftResult {
  let value: unknown;
  try {
    value = JSON.parse(raw.trim());
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  return validateMovementDraft(value, note, catalogue);
}

/** Human wording for a rejected draft. */
export function draftFailText(reason: DraftFailReason | "unclear"): string {
  if (reason === "invalid_json") return "The model did not return a readable draft.";
  if (reason === "quantity_mismatch") return "The model's quantity did not match the note.";
  if (reason === "unknown_item") return "The model named an item that is not in the stock list.";
  if (reason === "unknown_location") return "The model named a location that is not in the stock list.";
  if (reason === "unit_mismatch") return "The model used a unit the item does not use.";
  if (reason === "bad_qty") return "The model's quantity was not a positive amount.";
  if (reason === "bad_type") return "The model picked an unsupported movement type.";
  return "That note could not be read.";
}
