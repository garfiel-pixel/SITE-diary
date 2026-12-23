/* Shared assistant types that are safe to import from any module (no model
   API, no Dexie, no DOM). */
export type ModelAvailability = "available" | "downloadable" | "downloading" | "unavailable";
