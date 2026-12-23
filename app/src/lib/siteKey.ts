/* Deterministic site key for the report slot (siteKey, date, shift).
   Text normaliser, not fuzzy matching: casing, spacing, punctuation and "&"
   cannot split one site; a typo still creates a new site until the cloud
   registry exists. Rules are versioned; never silently change them. */

export type Shift = "day" | "night";

export const SITE_KEY_VERSION = 1;
export const UNASSIGNED_SITE_KEY = "__unassigned__";
export const SHIFTS: readonly Shift[] = ["day", "night"];

function normalisePart(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeSiteKey(project: string, site: string): string {
  const p = normalisePart(project);
  const s = normalisePart(site);
  if (!p && !s) return UNASSIGNED_SITE_KEY;
  return `${p}::${s}`;
}

export function normaliseShift(value: unknown): Shift {
  return value === "night" ? "night" : "day";
}

/** Day shift sorts before night shift on the same date. */
export function shiftRank(shift: unknown): number {
  return normaliseShift(shift) === "night" ? 1 : 0;
}

export function shiftLabel(shift: unknown): string {
  return normaliseShift(shift) === "night" ? "Night shift" : "Day shift";
}
