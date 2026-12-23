/* Register display helpers. Quantities use tabular numerals in the UI. */
import { isoToDate } from "../lib/format.ts";

const shortFmt = new Intl.DateTimeFormat("en-JM", {
  day: "numeric",
  month: "short",
});

export function fmtQty(n: number): string {
  const rounded = Math.round((n + Number.EPSILON) * 1000) / 1000;
  return String(rounded);
}

export function fmtShortDate(iso: string): string {
  return shortFmt.format(isoToDate(iso));
}

export function fmtSigned(n: number): string {
  if (n > 0) return `+${fmtQty(n)}`;
  if (n < 0) return `−${fmtQty(-n)}`;
  return "0";
}

export function fmtQtyUnit(qty: number, unit: string): string {
  return `${fmtQty(qty)} ${unit}`;
}

export function levelLine(reorderLevel: number, targetQty: number): string {
  if (reorderLevel <= 0) return "No reorder level yet";
  if (targetQty > 0) {
    return `Reorder at ${fmtQty(reorderLevel)} · order up to ${fmtQty(targetQty)}`;
  }
  return `Reorder at ${fmtQty(reorderLevel)} · no order-up-to quantity`;
}
