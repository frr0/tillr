import { Globe, X } from 'lucide-react';
import type { SessionBrowser } from './useSessionBrowser';

/** Browser activity of the chat, shown above the composer. */
export function BrowserBar({ browser }: { browser: SessionBrowser }) {
  const { status, busy, error, setEnabled, dismissError } = browser;
  const active = status?.active;
  const waitingForSite = status?.waitingForSite;
  const disconnected = Boolean(status?.enabled && !status.connected);
  if (!active && !waitingForSite && !disconnected && !error) return null;

  return (
    <section
      aria-label="Browser status"
      className="mx-3 mb-2 space-y-1.5 rounded-card border border-default bg-surface px-3.5 py-2 text-xs text-body"
    >
      {active && (
        <div className="flex items-center justify-between gap-3">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-primary">
            <Globe className="w-3.5 h-3.5 shrink-0 text-muted" />
            <span className="min-w-0 break-all">
              {active.site ? `Browser: ${active.site}` : 'Browser active'}
            </span>
          </span>
          <button
            type="button"
            aria-label="Stop browser control"
            disabled={busy}
            onClick={() => setEnabled(false)}
            className="min-h-11 shrink-0 rounded-full border border-danger/30 bg-danger/15 px-4 text-sm font-medium text-danger disabled:opacity-60"
          >
            Stop
          </button>
        </div>
      )}
      {waitingForSite && (
        <p role="status" className="break-words [overflow-wrap:anywhere] text-body dot before:bg-warning">
          Click Allow in Chrome on the computer to open {waitingForSite}.
        </p>
      )}
      {disconnected && <p className="text-dim">Chrome not connected</p>}
      {error && (
        <div className="flex items-center justify-between gap-2">
          <p role="alert" className="min-w-0 break-words text-danger">
            {error}
          </p>
          <button
            type="button"
            aria-label="Dismiss browser error"
            onClick={dismissError}
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center text-dim"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </section>
  );
}
