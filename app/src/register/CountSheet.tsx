/* Stock count sheet — snapshots system expected quantities and the location
   movement cursor when opened, shows a live variance per line, requires a
   reason for every non-zero line and posts the count plus one adjustment per
   difference in one transaction. A movement made while the count is open
   changes the cursor and blocks a stale post with "recount or review". */
import { useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../db";
import type {
  CountVarianceReason,
  StockCount,
  StockItem,
  StockLocation,
} from "./types";
import {
  COUNT_REASONS,
  COUNT_STALE_MESSAGE,
  REASON_LABEL,
  cancelCount,
  postCount,
  startCount,
  varianceOf,
} from "./ledger";
import { fmtQty, fmtShortDate, fmtSigned } from "./format";
import { SheetWrap, closeSheet } from "../components/SheetWrap";
import { Icon } from "../icons";

export function CountSheet({
  opened,
  onClosed,
  location,
}: {
  opened: boolean;
  onClosed: () => void;
  location: StockLocation;
}) {
  const items = useLiveQuery(() => db.stockItems.toArray(), [], [] as StockItem[]);
  const [count, setCount] = useState<StockCount | null>(null);
  const countRef = useRef<StockCount | null>(null);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<
    Record<string, CountVarianceReason | undefined>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);

  const applyCount = (c: StockCount | null) => {
    countRef.current = c;
    setCount(c);
  };

  const begin = async () => {
    setStarting(true);
    setError(null);
    setStale(false);
    setBusy(false);
    setReasons({});
    try {
      const prev = countRef.current;
      if (prev && prev.status === "draft") await cancelCount(prev.id);
      const res = await startCount({ locationId: location.id });
      if (!res.ok) {
        applyCount(null);
        setError("Could not start the count.");
        return;
      }
      applyCount(res.count);
      const init: Record<string, string> = {};
      for (const line of res.count.lines) init[line.itemId] = String(line.expected);
      setCounted(init);
    } finally {
      setStarting(false);
    }
  };

  useEffect(() => {
    if (!opened) return;
    void begin();
    // Only restart when the sheet opens for a location.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, location.id]);

  useEffect(() => {
    return () => {
      const c = countRef.current;
      if (c && c.status === "draft") void cancelCount(c.id);
    };
  }, []);

  const close = () => {
    const c = countRef.current;
    if (c && c.status === "draft") void cancelCount(c.id);
    onClosed();
  };

  const itemsById = new Map(items.map((i) => [i.id, i]));
  const lines = count?.lines ?? [];

  const varianceFor = (itemId: string, expected: number): number | null => {
    const raw = counted[itemId] ?? "";
    if (raw.trim() === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return null;
    return varianceOf(n, expected);
  };

  const post = async () => {
    if (busy || !count || count.status !== "draft") return;
    const payload: {
      itemId: string;
      counted: number;
      reason?: CountVarianceReason | null;
    }[] = [];
    for (const line of lines) {
      const raw = counted[line.itemId] ?? "";
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n) || n < 0) {
        setError("Enter a counted quantity for every item.");
        return;
      }
      const variance = varianceOf(n, line.expected);
      const reason = reasons[line.itemId] ?? null;
      if (variance !== 0 && !reason) {
        const name = itemsById.get(line.itemId)?.name ?? "item";
        setError(`Choose a reason for the difference on ${name}.`);
        return;
      }
      payload.push({ itemId: line.itemId, counted: n, reason });
    }
    setBusy(true);
    setError(null);
    try {
      const res = await postCount({ countId: count.id, lines: payload });
      if (res.ok) {
        applyCount(res.count);
        closeSheet(onClosed);
        return;
      }
      if (res.reason === "count_stale") {
        setStale(true);
        setError(COUNT_STALE_MESSAGE);
      } else if (res.reason === "reason_required") {
        setError("Choose a reason for every difference.");
      } else if (res.reason === "duplicate_client_id" || res.reason === "already_posted") {
        setError("This count was already posted. Nothing was added twice.");
      } else if (res.reason === "negative_stock") {
        setError("That count would make stock negative. Recount or review.");
      } else {
        setError("Could not post the count.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetWrap opened={opened} onClosed={close} label="Stock count">
      <span className="font-display text-2xl block mb-1">
        Stock count · {location.name}
      </span>
      <p className="text-sm mb-3" style={{ color: "var(--muted)" }}>
        {count ? fmtShortDate(count.date) : "Starting…"} · expected is a snapshot
        from when this count started
      </p>

      {starting && !count && (
        <p role="status" className="text-sm" style={{ color: "var(--muted)" }}>
          Starting count…
        </p>
      )}

      {count && lines.length === 0 && (
        <p className="text-sm mb-3" data-testid="count-empty">
          No stock items at this location yet. Add an item in the register first.
        </p>
      )}

      <div className="flex flex-col gap-3">
        {lines.map((line) => {
          const item = itemsById.get(line.itemId);
          const name = item?.name ?? "Item";
          const unit = item?.unit ?? "pcs";
          const variance = varianceFor(line.itemId, line.expected);
          const reason = reasons[line.itemId];
          return (
            <div
              key={line.itemId}
              data-testid={`count-line-${line.itemId}`}
              style={{
                border: "1px solid var(--rule)",
                borderRadius: 12,
                padding: "12px 14px",
                background: "var(--field)",
              }}
            >
              <p className="font-semibold text-base">{name}</p>
              <p
                className="text-sm tabular-nums"
                data-testid={`count-expected-${line.itemId}`}
                style={{ color: "var(--muted)" }}
              >
                System expected {fmtQty(line.expected)} {unit}
              </p>
              <label
                htmlFor={`count-input-${line.itemId}`}
                className="text-sm block mt-2 mb-1"
              >
                Counted on site ({unit})
              </label>
              <input
                id={`count-input-${line.itemId}`}
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                value={counted[line.itemId] ?? ""}
                onChange={(e) => {
                  setCounted((prev) => ({ ...prev, [line.itemId]: e.target.value }));
                  setError(null);
                }}
                className="btn-56 w-full px-4 text-left tabular-nums"
                data-testid={`count-input-${line.itemId}`}
              />
              <p
                className="text-base font-semibold mt-2 tabular-nums flex items-center gap-2"
                data-testid={`count-variance-${line.itemId}`}
                data-variance={variance === null ? "" : String(variance)}
              >
                {variance === null ? (
                  "Enter a count"
                ) : (
                  <>
                    {variance !== 0 && <Icon name="warning" size={18} />}
                    Variance {fmtSigned(variance)} {unit}
                  </>
                )}
              </p>
              {variance !== null && variance !== 0 && (
                <div className="mt-2">
                  <span className="text-sm font-semibold block mb-1">
                    Reason for the difference (required)
                  </span>
                  <div
                    className="flex gap-2 flex-wrap"
                    role="group"
                    aria-label={`Reason for ${name} difference`}
                  >
                    {COUNT_REASONS.map((code) => (
                      <button
                        key={code}
                        type="button"
                        className={`chip ${reason === code ? "on" : ""}`}
                        aria-pressed={reason === code}
                        data-testid={`count-reason-${line.itemId}-${code}`}
                        onClick={() => {
                          setReasons((prev) => ({ ...prev, [line.itemId]: code }));
                          setError(null);
                        }}
                      >
                        {REASON_LABEL[code]}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {error && (
          <div role="alert" data-testid="count-error">
            <p className="flex items-start gap-2 font-semibold">
              <Icon name="warning" size={18} /> <span>{error}</span>
            </p>
            {stale && (
              <button
                type="button"
                className="chip mt-2"
                data-testid="count-recount"
                onClick={() => void begin()}
              >
                Recount now
              </button>
            )}
          </div>
        )}

        {count && lines.length > 0 && (
          <button
            type="button"
            className="w-full font-display text-xl"
            style={{
              minHeight: 64,
              borderRadius: 14,
              background: "var(--accent)",
              color: "var(--on-accent)",
              border: 0,
              opacity: busy ? 0.7 : 1,
            }}
            data-testid="count-post"
            disabled={busy}
            onClick={() => void post()}
          >
            Post count
          </button>
        )}
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          Posting writes one adjustment row per item that differs and locks the
          count. A posted count is never silently changed.
        </p>
      </div>
    </SheetWrap>
  );
}
