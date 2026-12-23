/* Chip radiogroup: one roving tab stop (the checked chip) and arrow-key
   selection, matching the weather and reason pickers. */
import { useId, type KeyboardEvent } from "react";

export interface RadioChipOption<T extends string> {
  value: T;
  label: string;
  testId?: string;
}

export function RadioChips<T extends string>({
  label,
  value,
  options,
  onChange,
  className = "flex gap-2",
  itemClassName = "chip flex-1 justify-center",
}: {
  label: string;
  value: T;
  options: readonly RadioChipOption<T>[];
  onChange: (value: T) => void;
  className?: string;
  itemClassName?: string;
}) {
  const base = useId();
  const checked = options.findIndex((o) => o.value === value);
  const tabStop = checked >= 0 ? checked : 0;
  const idOf = (i: number) => `${base}-${i}`;
  const move = (index: number, delta: number) => {
    const next = (index + delta + options.length) % options.length;
    onChange(options[next]!.value);
    requestAnimationFrame(() => document.getElementById(idOf(next))?.focus());
  };
  return (
    <div role="radiogroup" aria-label={label} className={className}>
      {options.map((opt, index) => (
        <button
          key={opt.value}
          id={idOf(index)}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          tabIndex={index === tabStop ? 0 : -1}
          className={itemClassName}
          data-testid={opt.testId}
          onClick={() => onChange(opt.value)}
          onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
            const delta =
              e.key === "ArrowRight" || e.key === "ArrowDown"
                ? 1
                : e.key === "ArrowLeft" || e.key === "ArrowUp"
                  ? -1
                  : 0;
            if (!delta) return;
            e.preventDefault();
            move(index, delta);
          }}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
