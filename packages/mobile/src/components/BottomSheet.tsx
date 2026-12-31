import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

// Open sheets, topmost last: Escape closes only the topmost one (stacked sheets).
const openSheets: symbol[] = [];

export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  headerRight?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  bodyClassName?: string;
}

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  headerRight,
  footer,
  children,
  bodyClassName = '',
}: BottomSheetProps) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });

    const token = Symbol('sheet');
    openSheets.push(token);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openSheets[openSheets.length - 1] === token) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const idx = openSheets.indexOf(token);
      if (idx >= 0) openSheets.splice(idx, 1);
      if (prevFocus?.isConnected) {
        prevFocus.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      data-testid="bottom-sheet-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-t-card bg-surface border-t border-default flex flex-col max-h-[85dvh] safe-bottom shadow-2xl outline-none"
      >
        <div className="shrink-0 pt-2.5 pb-1 flex justify-center">
          <div className="w-10 h-1 rounded-full bg-accent-soft" />
        </div>

        <div className="shrink-0 flex items-center justify-between gap-3 px-5 pt-2 pb-3 border-b border-default">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-primary truncate">{title}</h2>
            {subtitle && (
              <p className="text-xs text-muted truncate mt-0.5">{subtitle}</p>
            )}
          </div>
          <div className="shrink-0 flex items-center gap-1.5">
            {headerRight}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="w-9 h-9 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className={`min-h-0 flex-1 overflow-y-auto px-5 py-4 ${bodyClassName}`.trim()}>
          {children}
        </div>

        {footer && (
          <div className="shrink-0 px-5 pt-3 pb-4 border-t border-default bg-surface">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
