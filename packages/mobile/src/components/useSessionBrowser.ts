import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionBrowserStatus } from '@tillr/shared';
import type { TillrClient } from '../api/client';

export interface SessionBrowser {
  /** Null until the daemon answered for the current chat. */
  status: SessionBrowserStatus | null;
  busy: boolean;
  error: string | null;
  setEnabled: (enabled: boolean) => void;
  dismissError: () => void;
  /** Re-reads the status; call after a stream reconnect. */
  refresh: () => void;
  /** Feeds a live `browser_status` event of the current chat. */
  applyLive: (status: SessionBrowserStatus) => void;
}

interface State {
  sessionId: string;
  status: SessionBrowserStatus | null;
  busy: boolean;
  error: string | null;
}

/**
 * Browser grant of one chat. Live events and PUT results are newer than any GET still in flight,
 * and nothing is applied to a chat other than the one it was requested for.
 */
export function useSessionBrowser(client: TillrClient, sessionId: string): SessionBrowser {
  const empty: State = { sessionId, status: null, busy: false, error: null };
  const [state, setState] = useState<State>(empty);
  const current = useRef(sessionId);
  current.current = sessionId;
  const version = useRef(0);
  const reads = useRef(0);
  const writing = useRef(new Set<string>());

  const patch = useCallback(
    (changes: Partial<State>) => {
      if (current.current !== sessionId) return;
      setState((previous) => ({
        ...(previous.sessionId === sessionId
          ? previous
          : { sessionId, status: null, busy: writing.current.has(sessionId), error: null }),
        ...changes,
      }));
    },
    [sessionId],
  );

  const refresh = useCallback(() => {
    if (typeof client.getSessionBrowser !== 'function') return;
    const startVersion = version.current;
    const read = ++reads.current;
    const stale = () => version.current !== startVersion || reads.current !== read;
    client.getSessionBrowser(sessionId).then(
      (status) => {
        if (!stale()) patch({ status });
      },
      // A failed read keeps what is known; the next reconnect or event updates it.
      () => {},
    );
  }, [client, sessionId, patch]);

  useEffect(() => {
    // Forget the previous chat, also when coming back to it later.
    setState((previous) =>
      previous.sessionId === sessionId
        ? previous
        : { sessionId, status: null, busy: writing.current.has(sessionId), error: null },
    );
    refresh();
  }, [sessionId, refresh]);

  const applyLive = useCallback(
    (status: SessionBrowserStatus) => {
      if (current.current !== sessionId) return;
      version.current++;
      patch({ status });
    },
    [sessionId, patch],
  );

  const setEnabled = useCallback(
    (enabled: boolean) => {
      if (writing.current.has(sessionId)) return;
      writing.current.add(sessionId);
      patch({ busy: true, error: null });
      const startVersion = version.current;
      client
        .setSessionBrowser(sessionId, enabled)
        .then(
          (status) => {
            // A live event received meanwhile is at least as new as this answer.
            if (current.current !== sessionId || version.current !== startVersion) return;
            version.current++;
            patch({ status });
          },
          (err: Error) => {
            patch({ error: err.message || 'Failed to change the Browser setting' });
            if (current.current === sessionId) refresh();
          },
        )
        .finally(() => {
          writing.current.delete(sessionId);
          patch({ busy: false });
        });
    },
    [client, sessionId, patch, refresh],
  );

  const dismissError = useCallback(() => patch({ error: null }), [patch]);

  const shown = state.sessionId === sessionId ? state : empty;
  return {
    status: shown.status,
    busy: shown.busy,
    error: shown.error,
    setEnabled,
    dismissError,
    refresh,
    applyLive,
  };
}
