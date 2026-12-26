import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';

/** Overflow menu next to "Send now", holding the interrupting "Stop & send". */
export function SendOptionsMenu({ onStopAndSend, compact = false, disabled = false }: {
  onStopAndSend: () => void;
  compact?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-label="More send options"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        className={`${compact ? 'w-8 h-8' : 'w-10 h-10'} rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-50`}
      >
        <MoreHorizontal className="w-4 h-4" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 bottom-full mb-1 z-30 min-w-40 rounded-xl border border-white/[0.1] bg-[#1b1b1e] p-1 shadow-xl">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onStopAndSend();
            }}
            className="w-full min-h-10 rounded-lg px-3 py-2 text-left text-xs text-zinc-100 whitespace-nowrap hover:bg-white/[0.06]"
          >
            Stop &amp; send
          </button>
        </div>
      )}
    </div>
  );
}
