/* Rules assistant (L0) — each button maps to one pure action whose answer is
   read straight from the dashboard snapshot built by register/selectors.ts.
   No model, no network, no free-form chat: this module never phrases or
   computes a number, so the assistant cannot say anything the dashboard
   would not say. */
import type { DashboardSnapshot } from "../register/selectors.ts";
import { describeVariance } from "../register/selectors.ts";

export type AssistantActionId = "briefing" | "order" | "variance";

export interface AssistantAction {
  id: AssistantActionId;
  label: string;
}

/** The L0 actions, in the order the sheet shows them. */
export const L0_ACTIONS: readonly AssistantAction[] = [
  { id: "briefing", label: "Today’s briefing" },
  { id: "order", label: "What to order?" },
  { id: "variance", label: "Explain variance" },
];

export const ASSISTANT_NOTE = "Built from live numbers, not generated guesses.";

export interface AssistantAnswer {
  id: AssistantActionId;
  title: string;
  /** Exact selector output for this action — never rewritten. */
  text: string;
  /** The same dashboard snapshot Overview renders, returned unchanged. */
  snapshot: DashboardSnapshot;
}

export function runAssistantAction(
  id: AssistantActionId,
  snapshot: DashboardSnapshot
): AssistantAnswer {
  if (id === "order") {
    return {
      id,
      title: "What to order?",
      text: snapshot.orderList.text,
      snapshot,
    };
  }
  if (id === "variance") {
    return {
      id,
      title: "Explain variance",
      text: describeVariance(snapshot.variance30, snapshot.lastCount).sentence,
      snapshot,
    };
  }
  return {
    id: "briefing",
    title: "Today’s briefing",
    text: snapshot.briefing,
    snapshot,
  };
}
