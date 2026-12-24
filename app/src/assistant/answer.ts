/* Grounded answers (G32). Pure: no model API, no Dexie, no DOM.
   Facts are built from the same dashboard snapshot the Overview renders, and
   every number in a model reply must appear in those facts. A reply that
   invents a number, refuses, runs long or comes back empty is discarded and
   the rules answer is shown instead. */
import type { DashboardSnapshot } from "../register/selectors.ts";
import { describeVariance } from "../register/selectors.ts";
import { askAssistant, type AskAnswer } from "./router.ts";

/** Longest model reply accepted for a chat answer. */
export const MAX_ANSWER_CHARS = 600;

/** Read-only facts block sent to the model with a chat question. Every
    number a legitimate answer can mention comes from here. */
export function buildFacts(snapshot: DashboardSnapshot): string {
  const variance = describeVariance(snapshot.variance30, snapshot.lastCount).sentence;
  const meta = snapshot.diaries.meta.trim();
  const diaries = meta
    ? `${snapshot.diaries.sentence.replace(/\.$/, "")}. ${meta}${/[.!?]$/.test(meta) ? "" : "."}`
    : snapshot.diaries.sentence;
  const stock = [
    ...snapshot.cards.map((c) => c.sentence),
    ...snapshot.okLocations.map((o) => o.sentence),
  ];
  const lines = [
    `Briefing: ${snapshot.briefing}`,
    `Order list: ${snapshot.orderList.text.replace(/\n+/g, " | ")}`,
    `Variance: ${variance}`,
    `Diaries: ${diaries}`,
    `Stock: ${stock.join(" ") || "No stock lines."}`,
    `Totals: ${snapshot.totals.lowOrOut} low or out; ${snapshot.totals.attention} need attention; ${snapshot.totals.locations} locations; ${snapshot.totals.items} items.`,
  ];
  return lines.join("\n");
}

/** Numeric tokens in text, in order. Handles decimals, thousands commas and
    a leading sign (ASCII or typographic minus). */
export function numbersInText(text: string): string[] {
  const out: string[] = [];
  const re = /[-−–+]?\d+(?:[.,]\d+)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[0]);
  return out;
}

function canonicalNumber(token: string): string {
  const cleaned = token.replace(/[−–]/g, "-").replace(/,/g, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return cleaned;
  return String(n);
}

/** True when every number in the answer appears in the facts. */
export function isGrounded(answer: string, facts: string): boolean {
  const allowed = new Set(numbersInText(facts).map(canonicalNumber));
  for (const token of numbersInText(answer)) {
    if (!allowed.has(canonicalNumber(token))) return false;
  }
  return true;
}

/** Refusals and guesses are never better than the rules answer. */
const REFUSAL =
  /\b(i don'?t know|i do not know|cannot answer|can'?t answer|unable to answer|not sure|no information|i don'?t have|i do not have|as an ai|language model)\b/i;

/** Spelled-out quantities bypass the numeric guard, so they are rejected. */
const NUMBER_WORD =
  /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million)\b/i;

export interface FinalAnswer {
  answer: AskAnswer;
  /** True when the model reply was accepted; false means rules fallback. */
  usedModel: boolean;
}

/** Accept a model reply only when it is short, non-refusing and grounded in
    the facts; otherwise return the exact rules answer for the question. */
export function finaliseAnswer(
  modelText: string,
  question: string,
  snapshot: DashboardSnapshot,
  facts: string = buildFacts(snapshot)
): FinalAnswer {
  const rule = askAssistant(question, snapshot);
  const text = modelText.trim().replace(/\s+\n/g, "\n");
  const ok =
    text.length > 0 &&
    text.length <= MAX_ANSWER_CHARS &&
    !REFUSAL.test(text) &&
    !NUMBER_WORD.test(text) &&
    isGrounded(text, facts);
  if (!ok) return { answer: rule, usedModel: false };
  return {
    answer: {
      intent: rule.intent === "unclear" ? "model" : rule.intent,
      title: rule.intent === "unclear" ? "Answer" : rule.title,
      text,
    },
    usedModel: true,
  };
}

/** A conversation turn whose answer was validated against a specific facts
    block. Model turns carry that block so a later render can tell whether
    the live snapshot still matches what the model was checked against. */
export interface GroundedTurn {
  answer: AskAnswer;
  source: "model" | "rules";
  factsKey?: string;
}

/** Validate a model reply against the live snapshot; falls back to the exact
    rules answer from that same snapshot. */
export function groundModelTurn(
  modelText: string,
  question: string,
  snapshot: DashboardSnapshot
): GroundedTurn {
  const facts = buildFacts(snapshot);
  const fin = finaliseAnswer(modelText, question, snapshot, facts);
  return fin.usedModel
    ? { answer: fin.answer, source: "model", factsKey: facts }
    : { answer: fin.answer, source: "rules" };
}

/** True when a model turn was checked against the same live facts; rules
    turns are always recomputed from the live snapshot and need no key. */
export function turnMatchesSnapshot(
  turn: { source: "model" | "rules"; factsKey?: string },
  snapshot: DashboardSnapshot
): boolean {
  if (turn.source !== "model") return true;
  return turn.factsKey !== undefined && turn.factsKey === buildFacts(snapshot);
}
