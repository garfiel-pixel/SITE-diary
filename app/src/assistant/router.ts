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

/* ---- free-form questions answered from the same snapshot (G30) ----------
   The typed question is classified by keywords only. Every answer is either
   a selector sentence from the snapshot or a short pointer to the register;
   this module never formats stock wording or computes a number itself. */

export type AskIntent = "order" | "variance" | "diaries" | "briefing" | "stock" | "help" | "unclear" | "model";

export interface AskAnswer {
  intent: AskIntent;
  title: string;
  /** Selector text (or a short help pointer) — never a generated guess. */
  text: string;
}

export const ASK_EXAMPLES: readonly string[] = [
  "What is low at Site X?",
  "What should I order?",
  "What did we do today?",
  "Explain variance",
];

const ASK_HELP = [
  "I answer from the numbers on this phone — no network, no guesses.",
  "Ask about stock at a site or an item (“How much cement is left?”), what to order, count variance, or today’s diaries.",
  `For example: ${ASK_EXAMPLES.join(" · ")}`,
].join(" ");

function normWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function hasWord(text: string, word: string): boolean {
  return ` ${text} `.includes(` ${word} `);
}

function hasStem(text: string, stem: string): boolean {
  return text.split(" ").some((w) => w.length > 0 && w.startsWith(stem));
}

/** True when the question names this label (case, spacing and punctuation
    free, with a simple singular/plural match: "blocks" matches "Blocks"). */
function mentions(q: string, label: string): boolean {
  const n = normWords(label);
  if (!n) return false;
  const variants = [n];
  if (n.endsWith("s") && n.length > 3) variants.push(n.slice(0, -1));
  else variants.push(`${n}s`);
  return variants.some((v) => hasWord(q, v));
}

function locationNamesIn(snapshot: DashboardSnapshot): string[] {
  const list: string[] = [];
  for (const c of snapshot.cards) if (!list.includes(c.locationName)) list.push(c.locationName);
  for (const o of snapshot.okLocations) if (!list.includes(o.locationName)) list.push(o.locationName);
  for (const g of snapshot.orderList.groups) if (!list.includes(g.locationName)) list.push(g.locationName);
  return list;
}

function itemNamesIn(snapshot: DashboardSnapshot): string[] {
  const list: string[] = [];
  for (const c of snapshot.cards) if (!list.includes(c.itemName)) list.push(c.itemName);
  return list;
}

function askStock(q: string, snapshot: DashboardSnapshot): AskAnswer | null {
  const locMatches = locationNamesIn(snapshot).filter((n) => mentions(q, n));
  const itemMatches = itemNamesIn(snapshot).filter((n) => mentions(q, n));
  const stockWords =
    hasWord(q, "stock") ||
    hasWord(q, "low") ||
    hasWord(q, "out") ||
    hasWord(q, "left") ||
    hasWord(q, "level") ||
    hasWord(q, "levels") ||
    hasWord(q, "shortage") ||
    hasWord(q, "have") ||
    hasWord(q, "much") ||
    hasWord(q, "running") ||
    hasWord(q, "remaining") ||
    hasWord(q, "remain") ||
    hasWord(q, "available") ||
    hasWord(q, "status");
  if (locMatches.length === 0 && itemMatches.length === 0) {
    if (!stockWords) return null;
    const all = snapshot.cards
      .map((c) => c.sentence)
      .concat(snapshot.okLocations.map((o) => o.sentence));
    return {
      intent: "stock",
      title: "Stock check",
      text: all.length
        ? all.join("\n")
        : "No stock levels are set up yet. Add an item in the register first.",
    };
  }
  let cards = snapshot.cards;
  if (locMatches.length) cards = cards.filter((c) => locMatches.includes(c.locationName));
  if (itemMatches.length) cards = cards.filter((c) => itemMatches.includes(c.itemName));
  const texts = cards.map((c) => c.sentence);
  if (texts.length === 0 && locMatches.length && itemMatches.length === 0) {
    for (const o of snapshot.okLocations) {
      if (locMatches.includes(o.locationName)) texts.push(o.sentence);
    }
  }
  const what = [
    ...(itemMatches.length ? [itemMatches.join(", ")] : []),
    ...(locMatches.length ? [locMatches.join(", ")] : []),
  ].join(" at ");
  if (texts.length === 0) {
    return {
      intent: "stock",
      title: `Stock — ${what}`,
      text: `No low or out stock line for ${what} right now.`,
    };
  }
  return { intent: "stock", title: `Stock — ${what}`, text: texts.join("\n") };
}

/** Answer a typed question from the live snapshot (rules only). */
export function askAssistant(question: string, snapshot: DashboardSnapshot): AskAnswer {
  const raw = question.replace(/\s+/g, " ").trim();
  const q = normWords(raw);
  if (!q) {
    return {
      intent: "unclear",
      title: "Ask",
      text: `Type a question about your site. Try: ${ASK_EXAMPLES.join(" · ")}`,
    };
  }
  if (
    hasWord(q, "help") ||
    hasWord(q, "commands") ||
    (hasWord(q, "what") && hasWord(q, "can") && (hasWord(q, "you") || hasWord(q, "i"))) ||
    (hasWord(q, "how") && hasWord(q, "ask"))
  ) {
    return { intent: "help", title: "What I can answer", text: ASK_HELP };
  }
  if (
    hasWord(q, "order") ||
    hasWord(q, "ordering") ||
    hasWord(q, "reorder") ||
    hasWord(q, "buy") ||
    hasWord(q, "purchase") ||
    hasWord(q, "restock")
  ) {
    const loc = locationNamesIn(snapshot).find((n) => mentions(q, n));
    if (loc) {
      const group = snapshot.orderList.groups.find((g) => g.locationName === loc);
      if (group) {
        return {
          intent: "order",
          title: `Order — ${loc}`,
          text: `${group.locationName}\n${group.lines.map((l) => l.text).join("\n")}`,
        };
      }
      if (snapshot.orderList.count === 0) {
        return { intent: "order", title: "What to order?", text: snapshot.orderList.text };
      }
      return { intent: "order", title: `Order — ${loc}`, text: `Nothing to order at ${loc}.` };
    }
    return { intent: "order", title: "What to order?", text: snapshot.orderList.text };
  }
  if (
    hasWord(q, "variance") ||
    hasWord(q, "variances") ||
    hasStem(q, "varian") ||
    hasStem(q, "discrepan") ||
    hasWord(q, "count") ||
    hasWord(q, "counts") ||
    hasWord(q, "counted") ||
    hasWord(q, "short") ||
    hasWord(q, "difference")
  ) {
    return {
      intent: "variance",
      title: "Explain variance",
      text: describeVariance(snapshot.variance30, snapshot.lastCount).sentence,
    };
  }
  if (
    hasWord(q, "diary") ||
    hasWord(q, "diaries") ||
    hasWord(q, "report") ||
    hasWord(q, "reports") ||
    hasWord(q, "draft") ||
    hasWord(q, "drafts") ||
    hasWord(q, "wip") ||
    (hasWord(q, "what") && hasWord(q, "did") && hasWord(q, "do")) ||
    (hasWord(q, "work") && (hasWord(q, "done") || hasWord(q, "today")))
  ) {
    const d = snapshot.diaries;
    const meta = d.meta.trim();
    const text = meta
      ? `${d.sentence.replace(/\.$/, "")}. ${meta}${/[.!?]$/.test(meta) ? "" : "."}`
      : d.sentence;
    return { intent: "diaries", title: "Diaries today", text };
  }
  if (
    hasWord(q, "brief") ||
    hasWord(q, "briefing") ||
    hasWord(q, "summary") ||
    hasStem(q, "summar") ||
    hasWord(q, "overview") ||
    hasWord(q, "today") ||
    hasWord(q, "happening") ||
    hasWord(q, "attention")
  ) {
    return { intent: "briefing", title: "Today’s briefing", text: snapshot.briefing };
  }
  const stock = askStock(q, snapshot);
  if (stock) return stock;
  return {
    intent: "unclear",
    title: "Ask",
    text: `I could not match that to the numbers on this phone. Try: ${ASK_EXAMPLES.join(" · ")}`,
  };
}
