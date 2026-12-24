/* Diary ↔ register link helpers (R4, G22). Pure functions so node --test can
   load them directly; the diary screen owns all Dexie reads and writes.

   A diary material row is a note, never a stock event. When it matches an
   active stock item (by stockItemId, or by name + unit for rows written
   before the link existed) the diary offers a “Take from stock” chip. Saving
   that Issue sheet is the only thing that moves stock. */

import { fmtQty } from "../register/format.ts";

export interface LinkItem {
  id: string;
  name: string;
  unit: string;
  active: boolean;
}

export interface LinkLocation {
  id: string;
  name: string;
  active: boolean;
  isSample: boolean;
  siteKey?: string;
}

export interface LinkMovement {
  id: string;
  type: string;
  itemId: string;
  reportId?: string;
  qty: number;
  unit: string;
  createdAt: number;
  reversesId?: string;
}

export interface LinkRow {
  name: string;
  unit: string;
  stockItemId?: string;
}

const norm = (s: string) => s.trim().toLowerCase();

/** Active stock item for a diary material row, or undefined when the row is
    just a diary note (unknown name, different unit, or deactivated item). */
export function matchStockItem<T extends LinkItem>(
  row: LinkRow,
  items: readonly T[]
): T | undefined {
  const active = items.filter((i) => i.active);
  if (row.stockItemId) {
    return active.find((i) => i.id === row.stockItemId && i.unit === row.unit);
  }
  return active.find((i) => norm(i.name) === norm(row.name) && i.unit === row.unit);
}

/** Stock location to issue from for a diary site: a real location sharing the
    diary's siteKey first, then a sample one on that site, then the first real
    location, then any active location. The Issue sheet always names the
    location it will take from. */
export function pickLocation<T extends LinkLocation>(
  locations: readonly T[],
  siteKey: string | undefined
): T | undefined {
  const active = locations.filter((l) => l.active);
  if (siteKey) {
    const sameSite = active.filter((l) => l.siteKey === siteKey);
    const real = sameSite.find((l) => !l.isSample);
    if (real) return real;
    if (sameSite.length) return sameSite[0];
  }
  return active.find((l) => !l.isSample) ?? active[0];
}

/** Cloud site (register location) for submitting a diary: an active real
    location sharing the diary's siteKey, else one whose name matches the
    diary's site text. Unlike pickLocation it never guesses another site. */
export function submitLocation<T extends LinkLocation>(
  locations: readonly T[],
  siteKey: string | undefined,
  siteName: string
): T | undefined {
  const active = locations.filter((l) => l.active && !l.isSample);
  if (siteKey) {
    const same = active.find((l) => l.siteKey === siteKey);
    if (same) return same;
  }
  const wanted = norm(siteName);
  if (!wanted) return undefined;
  return active.find((l) => norm(l.name) === wanted);
}

/** One-line stock status for a diary row, from movements already linked to
    this report. Reversing the issue restores stock and flips this line; the
    diary row itself is never edited. */
export function issueStatusText(
  movements: readonly LinkMovement[],
  itemId: string,
  reportId: string
): string | null {
  const issues = movements
    .filter((m) => m.type === "issue" && m.itemId === itemId && m.reportId === reportId)
    .sort((a, b) => b.createdAt - a.createdAt);
  const issue = issues[0];
  if (!issue) return null;
  const reversed = movements.some(
    (m) => m.type === "reversal" && m.reversesId === issue.id
  );
  if (reversed) return "Issue reversed — stock restored";
  return `Issued ${fmtQty(issue.qty)} ${issue.unit} from stock`;
}
