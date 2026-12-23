/* Stock status pill: text + icon + colour, never colour alone. */
import { Icon } from "../icons";
import { STATUS_LABEL, type StockStatus } from "./ledger";

export function StatusPill({ status }: { status: StockStatus }) {
  const label = STATUS_LABEL[status];
  const background =
    status === "out"
      ? "var(--band)"
      : status === "low"
        ? "var(--accent)"
        : "var(--field)";
  const color =
    status === "out"
      ? "var(--on-band)"
      : status === "low"
        ? "var(--on-accent)"
        : "var(--text)";
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold"
      data-testid="stock-status"
      data-status={status}
      style={{
        background,
        color,
        border: status === "ok" ? "1px solid var(--rule)" : "1px solid transparent",
        whiteSpace: "nowrap",
      }}
    >
      <Icon name={status === "ok" ? "check" : "warning"} size={14} />
      {label}
    </span>
  );
}
