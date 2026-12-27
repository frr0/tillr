import type { EffortLevel } from '@tillr/shared';
import { Gauge } from 'lucide-react';
import { effortLabel } from '../effort';

interface EffortChipProps {
  effort?: EffortLevel;
  /** A running turn still uses another effort. */
  pending?: boolean;
  onCycle: () => void;
}

/** Composer footer chip: each tap moves to the next effort level. */
export function EffortChip({ effort, pending = false, onCycle }: EffortChipProps) {
  const label = effortLabel(effort);
  return (
    <button
      type="button"
      onClick={onCycle}
      aria-label={`Effort: ${label}`}
      title={pending ? 'Applies from the next turn' : undefined}
      className={`rounded-full h-9 shrink-0 inline-flex items-center gap-1 px-2 text-xs font-medium whitespace-nowrap transition-colors hover:bg-white/[0.06] active:scale-95 ${
        effort ? 'text-[#f4f4f5]' : 'text-zinc-400'
      }`}
    >
      <Gauge className="w-3.5 h-3.5 shrink-0" />
      <span>{pending ? `${label} •` : label}</span>
    </button>
  );
}
