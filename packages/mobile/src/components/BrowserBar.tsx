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
      className="mx-3 mb-2 space-y-1.5 rounded-2xl border border-white/[0.08] bg-surface-card px-3.5 py-2 text-xs text-zinc-300"
    >
      {active && (
        <div className="flex items-center justify-between gap-3">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-zinc-100">
            <Globe className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
            <span className="min-w-0 break-all">
              {active.site ? `Browser: ${active.site}` : 'Browser active'}
            </span>
          </span>
          <button
            type="button"
            aria-label="Stop browser control"
            disabled={busy}
            onClick={() => setEnabled(false)}
            className="min-h-11 shrink-0 rounded-xl border border-red-400/30 bg-red-500/15 px-4 text-sm font-medium text-red-200 disabled:opacity-60"
          >
            Stop
          </button>
        </div>
      )}
      {waitingForSite && (
        <p role="status" className="break-words [overflow-wrap:anywhere] text-amber-300">
          Click Allow in Chrome on the computer to open {waitingForSite}.
        </p>
      )}
      {disconnected && <p className="text-zinc-500">Chrome not connected</p>}
      {error && (
        <div className="flex items-center justify-between gap-2">
          <p role="alert" className="min-w-0 break-words text-red-300">
            {error}
          </p>
          <button
            type="button"
            aria-label="Dismiss browser error"
            onClick={dismissError}
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center text-zinc-500"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </section>
  );
}
