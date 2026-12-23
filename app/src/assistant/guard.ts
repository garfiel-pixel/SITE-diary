/* Assistant guardrails (A2, gate G24). One module for the policy: the flag
   check, input caps, timeout, the draft label and the fallback wording.
   Nothing here writes; components call it before offering or running a
   model action. */
import type { AssistantMode } from "../config.ts";

/** Inputs longer than this are cut before they reach the model. */
export const MAX_INPUT_CHARS = 1000;

/** A model call that takes longer than this is aborted and falls back. */
export const MODEL_TIMEOUT_MS = 20_000;

/** Generated text carries this label until the user accepts it. */
export const DRAFT_LABEL = "Draft from assistant";

/** The model path exists only when the flag is "on-device". "rules" and
 *  "off" keep the sheet at L0 (kill switch). */
export function modelEnabled(mode: AssistantMode): boolean {
  return mode === "on-device";
}

/** L1 buttons are offered only when the flag allows the model AND the
 *  runtime probe reports it ready. */
export function canOfferModel(mode: AssistantMode, availability: string): boolean {
  return modelEnabled(mode) && availability === "available";
}

/** Quiet message for a failed model call; the sheet stays usable at L0. */
export function fallbackMessage(code: string): string {
  if (code === "timeout") {
    return "The on-device model took too long — nothing changed. Try again or edit by hand.";
  }
  if (code === "aborted") return "";
  return "The on-device model could not answer — nothing changed. Try again or edit by hand.";
}
