import { SlidersHorizontal } from 'lucide-react';

interface OptionsChipProps {
  /** Highlight the chip when some option differs from the default. */
  customized?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onClick: () => void;
}

/** Composer footer icon button that opens the Options sheet. */
export function OptionsChip({ customized = false, disabled = false, ariaLabel = 'Options', onClick }: OptionsChipProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      title="Options"
      className={`rounded-full h-9 shrink-0 inline-flex items-center px-2 transition-colors hover:bg-white/[0.06] active:scale-95 disabled:opacity-50 ${
        customized ? 'text-[#f4f4f5]' : 'text-zinc-400'
      }`}
    >
      <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
    </button>
  );
}
