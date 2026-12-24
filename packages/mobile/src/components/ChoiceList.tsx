import { Check } from 'lucide-react';

export interface Choice<T extends string> {
  value: T;
  label: string;
}

/** Single-choice list: one row per option, accent check on the selected one. */
export function ChoiceList<T extends string>({
  label,
  value,
  options,
  disabled,
  onSelect,
}: {
  label: string;
  value: T | null | undefined;
  options: ReadonlyArray<Choice<T>>;
  disabled?: boolean;
  onSelect: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="divide-y divide-white/[0.05]">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          disabled={disabled}
          onClick={() => onSelect(o.value)}
          className="w-full flex items-center justify-between gap-3 py-2 text-left text-xs text-zinc-200 disabled:opacity-50"
        >
          <span className="min-w-0 truncate">{o.label}</span>
          {value === o.value && <Check className="w-4 h-4 text-accent shrink-0" />}
        </button>
      ))}
    </div>
  );
}
