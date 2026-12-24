/* Conversation state helpers (G32). Pure: no model API, no Dexie, no DOM.
   Keeps a short, bounded history so the on-device model gets recent context
   without growing the prompt without limit. */

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  text: string;
}

/** Most recent turns sent back to the model. */
export const MAX_HISTORY_TURNS = 6;

/** Character budget for the history block (question + answer text). */
export const MAX_HISTORY_CHARS = 2000;

export interface TurnLike {
  question: string;
  answer: string;
}

/** Keep the newest complete turns within the turn and character budgets.
    The newest turn is always kept, even if it alone is longer than the cap. */
export function recentTurns<T extends TurnLike>(
  turns: readonly T[],
  maxTurns: number = MAX_HISTORY_TURNS,
  maxChars: number = MAX_HISTORY_CHARS
): T[] {
  const out: T[] = [];
  let chars = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (out.length >= maxTurns) break;
    const size = turn.question.length + turn.answer.length;
    if (out.length > 0 && chars + size > maxChars) break;
    out.unshift(turn);
    chars += size;
  }
  return out;
}

/** Flatten kept turns into user/assistant messages, oldest first. */
export function toMessages(turns: readonly TurnLike[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const turn of turns) {
    out.push({ role: "user", text: turn.question });
    out.push({ role: "assistant", text: turn.answer });
  }
  return out;
}

/** Format history for the prompt. Empty history yields an empty string. */
export function formatHistory(messages: readonly ChatMessage[]): string {
  return messages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text}`).join("\n");
}
