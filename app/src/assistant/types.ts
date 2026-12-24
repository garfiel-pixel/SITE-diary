/* Shared assistant types that are safe to import from any module (no model
   API, no Dexie, no DOM). */
export type ModelAvailability = "available" | "downloadable" | "downloading" | "unavailable";

export interface ModelCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ChatMessageInput {
  role: "user" | "assistant";
  text: string;
}

/** The contract every assistant model backend implements. The Prompt API
    adapter in model.ts is the shipped backend; a self-hosted or cloud adapter
    can be swapped behind this interface without touching the sheet, guard,
    validator or rules router. */
export interface ModelBackend {
  probe(): Promise<ModelAvailability>;
  prepare(options?: {
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
  }): Promise<boolean>;
  tidy(text: string, options?: ModelCallOptions): Promise<string>;
  summarise(text: string, options?: ModelCallOptions): Promise<string>;
  draftMovement(
    note: string,
    catalogue: import("./context.ts").MinimalCatalogue,
    options?: ModelCallOptions
  ): Promise<string>;
  chat(
    question: string,
    facts: string,
    history: readonly ChatMessageInput[],
    options?: ModelCallOptions
  ): Promise<string>;
  /** Keep the session alive while the sheet is open. */
  retain(): void;
  destroy(): Promise<void>;
}
