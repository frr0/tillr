import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useDismissLayer } from './layers';

/**
 * Full-page dialog with the same column, focus and Escape behaviour as Settings and BottomSheet.
 * `viewKey` identifies the inner view: changing it resets scroll and focus.
 */
export function FullPage({
  label,
  viewKey = '',
  onDismiss,
  header,
  toolbar,
  footer,
  children,
}: {
  label: string;
  viewKey?: string;
  onDismiss: () => void;
  header: ReactNode;
  /** Fixed row under the header, e.g. tabs. */
  toolbar?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDismissLayer(true, onDismiss);

  useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (prevFocus?.isConnected) prevFocus.focus();
    };
  }, []);

  useEffect(() => {
    const panel = panelRef.current;
    if (panel && (!panel.contains(document.activeElement) || document.activeElement === document.body)) {
      panel.focus({ preventScroll: true });
    }
  }, [viewKey]);

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="fixed inset-0 z-50 flex flex-col bg-base safe-top safe-bottom outline-none"
    >
      <div className="shrink-0 px-5 pt-4 pb-3">
        <div className="mx-auto flex w-full max-w-md items-center justify-between gap-2">{header}</div>
      </div>
      {toolbar && (
        <div className="shrink-0 border-b border-default px-5 pb-2">
          <div className="mx-auto w-full max-w-md">{toolbar}</div>
        </div>
      )}
      <div key={viewKey} className={`min-h-0 flex-1 overflow-y-auto px-5 pb-6 ${toolbar ? 'pt-4' : ''}`}>
        <div className="mx-auto w-full max-w-md space-y-5">{children}</div>
      </div>
      {footer && (
        <div className="shrink-0 border-t border-default px-5 py-2">
          <div className="mx-auto flex w-full max-w-md flex-wrap items-center justify-end gap-2">
            {footer}
          </div>
        </div>
      )}
    </div>
  );
}
