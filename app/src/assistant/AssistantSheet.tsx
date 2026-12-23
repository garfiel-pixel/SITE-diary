/* Rules assistant sheet (A1, gate G23). L0 only: three buttons, each answered
   from the same dashboard snapshot as Overview. No model API is referenced
   here; the sheet reads the local tables and works offline. */
import { memo, useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, todayISO, type Report } from "../db";
import type {
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "../register/types";
import { buildDashboard } from "../register/selectors";
import { SheetWrap } from "../components/SheetWrap";
import {
  ASSISTANT_NOTE,
  L0_ACTIONS,
  runAssistantAction,
  type AssistantActionId,
} from "./router";

interface AssistantData {
  items: StockItem[];
  locations: StockLocation[];
  levels: StockLevel[];
  balances: StockBalance[];
  movements: StockMovement[];
  counts: StockCount[];
  reports: Report[];
}

/* Memoised: while closed it skips re-renders of the screen behind it (pass a
   stable onClosed, e.g. a useCallback). */
export const AssistantSheet = memo(function AssistantSheet({
  opened,
  onClosed,
}: {
  opened: boolean;
  onClosed: () => void;
}) {
  // Only read the tables while the sheet is open: a closed assistant adds no
  // live queries or dashboard work to the screen behind it.
  const data = useLiveQuery<AssistantData | undefined>(async () => {
    if (!opened) return undefined;
    const [items, locations, levels, balances, movements, counts, reports] =
      await Promise.all([
        db.stockItems.toArray(),
        db.stockLocations.toArray(),
        db.stockLevels.toArray(),
        db.stockBalances.toArray(),
        db.stockMovements.toArray(),
        db.stockCounts.toArray(),
        db.reports.toArray(),
      ]);
    return { items, locations, levels, balances, movements, counts, reports };
  }, [opened]);

  const [answerId, setAnswerId] = useState<AssistantActionId | null>(null);

  useEffect(() => {
    if (!opened) setAnswerId(null);
  }, [opened]);

  const today = todayISO();
  const snap = useMemo(
    () =>
      data
        ? buildDashboard({
            items: data.items,
            locations: data.locations,
            levels: data.levels,
            balances: data.balances,
            movements: data.movements,
            counts: data.counts,
            reports: data.reports,
            today,
            now: Date.now(),
          })
        : null,
    [data, today]
  );

  // Recomputed from the live snapshot so an open answer updates when stock
  // or diaries change underneath it.
  const answer = answerId && snap ? runAssistantAction(answerId, snap) : null;

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Assistant">
      <div className="flex items-baseline justify-between gap-2 mb-1">
        <span className="font-display text-2xl">Assistant</span>
        <span
          className="text-xs"
          data-testid="assistant-mode"
          style={{ color: "var(--muted)" }}
        >
          Rules · offline
        </span>
      </div>
      <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
        What do you need?
      </p>

      <div className="flex flex-col gap-2 mb-3">
        {L0_ACTIONS.map((action) => (
          <button
            key={action.id}
            type="button"
            className="chip w-full justify-center"
            data-testid={`assistant-action-${action.id}`}
            aria-pressed={answerId === action.id}
            onClick={() => setAnswerId(action.id)}
          >
            {action.label}
          </button>
        ))}
      </div>

      {snap === null ? (
        <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
          Loading numbers…
        </p>
      ) : answer ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="assistant-answer"
          data-action={answer.id}
          className="p-3"
          style={{
            border: "1px solid var(--rule)",
            borderRadius: 12,
            background: "var(--field)",
          }}
        >
          <pre
            data-testid="assistant-answer-text"
            className="text-sm"
            style={{
              margin: 0,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontFamily: "inherit",
              color: "var(--text)",
            }}
          >
            {answer.text}
          </pre>
        </div>
      ) : (
        <p
          className="text-sm"
          data-testid="assistant-hint"
          style={{ color: "var(--muted)" }}
        >
          Pick a question. Every answer is built from the numbers on this phone.
        </p>
      )}

      <p
        className="text-xs mt-2"
        data-testid="assistant-note"
        style={{ color: "var(--muted)" }}
      >
        {ASSISTANT_NOTE}
      </p>
    </SheetWrap>
  );
});
