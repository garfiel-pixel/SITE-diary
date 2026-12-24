/* L0 note parser (A2, gate G24; extended in G30) — the rules fallback when
   the model is not available or its answer fails validation. Only fixed
   patterns are understood ("+40 cement Site X", "received 10 bags cement at
   Site X", "took 4 pcs blocks from Yard"); everything else is "unclear" and
   the user is pointed at the movement sheet. The result is always a draft
   and goes through the same validator as model output. Pure: no Dexie, no
   DOM. */
import {
  normaliseUnit,
  validateMovementDraft,
  type DraftCatalogue,
  type DraftFailReason,
  type DraftResult,
  type DraftType,
} from "./validate.ts";

export type NoteParseResult = DraftResult | { ok: false; reason: DraftFailReason | "unclear" };

const VERB_TYPE: Record<string, DraftType> = {
  received: "receipt",
  receive: "receipt",
  receiving: "receipt",
  delivery: "receipt",
  delivered: "receipt",
  deliver: "receipt",
  got: "receipt",
  arrived: "receipt",
  issue: "issue",
  issued: "issue",
  issuing: "issue",
  use: "issue",
  used: "issue",
  using: "issue",
  took: "issue",
  taken: "issue",
  take: "issue",
  consumed: "issue",
  consume: "issue",
  removed: "issue",
  remove: "issue",
  sent: "issue",
  send: "issue",
  return: "return",
  returned: "return",
  returning: "return",
};

/** Collapse spacing and drop trailing sentence punctuation so
    "received 40 bags cement at Site X." reads the same as without the dot. */
function cleanNote(note: string): string {
  return note
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;:!?]+$/g, "")
    .trim();
}

/** Parse one fixed-pattern note into a validated draft. */
export function parseNoteDraft(note: string, catalogue: DraftCatalogue): NoteParseResult {
  const text = cleanNote(note);
  if (!text) return { ok: false, reason: "unclear" };

  let type: DraftType | null = null;
  let rest = "";

  // Pattern 1: leading sign — "+40 cement Site X" / "−5 bags cement at Site X".
  const signed = /^([+\-\u2212])\s*(\d+(?:\.\d+)?)\s*(.*)$/.exec(text);
  if (signed) {
    type = signed[1] === "+" ? "receipt" : "issue";
    rest = `${signed[2]} ${signed[3] ?? ""}`.trim();
  } else {
    // Pattern 2: leading verb — "received 40 bags cement at Site X".
    const verb = /^([a-zA-Z]+)\s+(\d+(?:\.\d+)?)\s*(.*)$/.exec(text);
    if (verb && VERB_TYPE[verb[1]!.toLowerCase()]) {
      type = VERB_TYPE[verb[1]!.toLowerCase()]!;
      rest = `${verb[2]} ${verb[3] ?? ""}`.trim();
    }
  }
  if (!type) return { ok: false, reason: "unclear" };

  const qtyMatch = /^(\d+(?:\.\d+)?)\s*(.*)$/.exec(rest);
  if (!qtyMatch) return { ok: false, reason: "unclear" };
  const qty = Number(qtyMatch[1]);
  let tail = qtyMatch[2]!.trim();

  // Optional unit right after the number ("bags", "bag", "tonnes", "m3"…).
  let unit: string | undefined;
  const unitMatch = /^([a-zA-Z0-9\u00b3]+)\s+(.*)$/.exec(tail);
  if (unitMatch) {
    const candidate = normaliseUnit(unitMatch[1]!);
    if (candidate) {
      unit = candidate;
      tail = unitMatch[2]!.trim();
    }
  }

  // Optional "of" after the unit: "40 bags of cement at Site X".
  tail = tail.replace(/^of\s+/i, "").trim();

  // Split "<item> at|to|from|into <location>", or fall back to an item-name prefix.
  let itemName = "";
  let locationName = "";
  const at = /^(.*?)\s+(?:at|to|from|into)\s+(.+)$/i.exec(tail);
  if (at) {
    itemName = at[1]!.trim();
    locationName = at[2]!.trim();
  } else {
    const item = catalogue.items
      .filter((i) => i.active)
      .slice()
      .sort((a, b) => b.name.length - a.name.length)
      .find((i) => tail.toLowerCase().startsWith(i.name.trim().toLowerCase() + " "));
    if (item) {
      itemName = tail.slice(0, item.name.length).trim();
      locationName = tail.slice(item.name.length).trim();
    }
  }
  if (!itemName || !locationName) return { ok: false, reason: "unclear" };

  const result = validateMovementDraft(
    { type, item: itemName, qty, unit, location: locationName },
    text,
    catalogue
  );
  // Any validation failure (unknown item/location, unit or quantity) is
  // reported as "unclear" from the rules parser: it simply does not guess.
  if (!result.ok) return { ok: false, reason: "unclear" };
  return result;
}
