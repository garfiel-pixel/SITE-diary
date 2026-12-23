/* Minimal context for the on-device model (A2, gate G24). Only the text
   being handled and the active item names, units and location names the
   validator needs. No photos, no full report, no worker names. Pure. */
import type { DraftCatalogue } from "./validate.ts";
import { MAX_INPUT_CHARS } from "./guard.ts";

export interface MinimalCatalogue {
  items: { name: string; unit: string }[];
  locations: { name: string }[];
}

/** Cut and trim user text before it reaches the model. */
export function capInput(text: string, max: number = MAX_INPUT_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max).trimEnd();
}

/** Smallest catalogue a movement draft needs: names and units only. */
export function buildMinimalCatalogue(catalogue: DraftCatalogue): MinimalCatalogue {
  return {
    items: catalogue.items
      .filter((i) => i.active)
      .map((i) => ({ name: i.name, unit: i.unit })),
    locations: catalogue.locations.filter((l) => l.active).map((l) => ({ name: l.name })),
  };
}
