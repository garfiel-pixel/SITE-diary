/* Single source of truth for brand + demo config. Nothing here is
   duplicated elsewhere. Motto/contact details are client-supplied and are
   NOT independently verified. */

export const CONFIG = {
  company: "Pave-Con Ltd",
  tagline: "Paving & Construction",
  formTitle: "Masterbuilders - Site Diary",
  motto: "CHOOSE WISELY... BUILD WITH CONFIDENCE",
  contact: {
    address: "Lot 1 Dunsinane Hatfield P.O., Manchester, Jamaica W.I.",
    phone: "[876] 625-7283",
    email: "info@paveconja.com",
  },
  contactNote: "Supplied by the client, not independently verified.",
  activation: { exampleCode: "PAVECON-DEMO", storeKey: "activation" },
  brand: { yellow: "#FCE501" }, // measured median of logo yellow pixels
  owner: {
    handle: "garfiel-pixel",
    githubUrl: "https://github.com/garfiel-pixel",
    repoUrl: "https://github.com/garfiel-pixel/SITE-diary",
  },
  features: {
    weatherSuggest: false,
    dictation: false,
    haptics: true,
    register: true,
    dashboard: true,
    assistant: "rules" as AssistantMode,
  },
} as const;

export type AssistantMode = "off" | "rules" | "on-device";

/** Optional runtime override of features.assistant (field testing / kill
 *  switch without a rebuild). Only the three known values are accepted. */
export const ASSISTANT_FLAG_KEY = "pavecon.assistant.mode";

export function assistantMode(): AssistantMode {
  try {
    const raw = globalThis.localStorage?.getItem(ASSISTANT_FLAG_KEY);
    if (raw === "off" || raw === "rules" || raw === "on-device") return raw;
  } catch {
    /* storage unavailable: use the compiled flag */
  }
  return CONFIG.features.assistant;
}

/** Entry points and sheets call this so switching the flag to "off" hides
 *  every assistant control immediately (kill switch). */
export function assistantEnabled(mode: AssistantMode = assistantMode()): boolean {
  return mode !== "off";
}

export type WeatherKey =
  | "clear"
  | "partly"
  | "overcast"
  | "showers"
  | "heavy"
  | "storm";

export type LossKey =
  | "none"
  | "rain"
  | "breakdown"
  | "materials"
  | "utilities"
  | "access"
  | "other";

export type Unit =
  | "tonnes"
  | "bags"
  | "loads"
  | "pcs"
  | "lengths"
  | "m³"
  | "gal"
  | "rolls"
  | "kg";

/** The one stock unit list, shared by the item form and the ledger guard. */
export const UNITS: readonly Unit[] = [
  "bags",
  "tonnes",
  "loads",
  "pcs",
  "lengths",
  "m³",
  "gal",
  "rolls",
  "kg",
];

