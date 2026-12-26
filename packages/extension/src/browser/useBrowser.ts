import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionBrowserStatus } from '@tillr/shared';
import type { TillrClient } from '@tillr/shared/client';
import type { Card, Choice } from './controller';
import { initialPanelState, PANEL_PORT, type PanelMessage, type PanelState } from './port';
import { sitePatterns } from './urlRules';

const RECONNECT_MS = 250;
const OUTDATED = 'The daemon must be updated to use the browser.';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const failureOf = (err: unknown) =>
  (err as { status?: number } | null)?.status === 404 ? OUTDATED : messageOf(err);

/** A view of the browser tools, which live in the service worker and outlast the panel. */
export function useBrowser(client: TillrClient) {
  const [state, setState] = useState<PanelState>(initialPanelState);
  const [error, setError] = useState<string | null>(null);
  /** Card for which Chrome's dialog is open here. */
  const [asking, setAsking] = useState<number | null>(null);
  const port = useRef<chrome.runtime.Port | null>(null);
  const status = useRef(state.status);
  status.current = state.status;

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const next = chrome.runtime.connect({ name: PANEL_PORT });
      port.current = next;
      next.onMessage.addListener((raw) => {
        const message = raw as { type?: string; state?: PanelState };
        if (!closed && message.type === 'state' && message.state) setState(message.state);
      });
      // The worker was stopped: connecting starts it again.
      next.onDisconnect.addListener(() => {
        if (closed) return;
        port.current = null;
        setState(initialPanelState);
        timer = setTimeout(connect, RECONNECT_MS);
      });
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      port.current?.disconnect();
      port.current = null;
    };
  }, []);

  const post = useCallback((message: PanelMessage): boolean => {
    try {
      port.current?.postMessage(message);
      return port.current !== null;
    } catch {
      return false;
    }
  }, []);

  const respond = useCallback(
    (sessionId: string, card: Card, choice: Choice) => {
      const answer = { type: 'respond' as const, sessionId, cardId: card.id, choice };
      if (card.kind === 'action' || choice === 'deny') return void post(answer);
      // Straight from the click: Chrome only shows its prompt during a user gesture.
      const request = chrome.permissions.request({ origins: sitePatterns(card.site) });
      setAsking(card.id);
      post({ type: 'asking', sessionId, cardId: card.id });
      const report = (error?: string) => {
        setAsking((id) => (id === card.id ? null : id));
        post({ ...answer, site: card.site, ...(error ? { error: error.slice(0, 500) } : {}) });
      };
      void request.then(
        () => report(),
        (err) => report(messageOf(err) || 'Request failed'),
      );
    },
    [post],
  );

  /** Stops the chat here at once; the daemon turns the grant off. */
  const stop = useCallback(
    (sessionId: string) => {
      setError(null);
      const sent = post({ type: 'stop', sessionId });
      if (sent && status.current === 'connected') return;
      void client
        .setSessionBrowser(sessionId, false)
        .catch((err) => setError(`Could not turn the browser off in the daemon: ${failureOf(err)}`));
    },
    [client, post],
  );

  const share = useCallback(
    async (sessionId: string) => {
      // This window's tab: the worker has no window of its own.
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id !== undefined) post({ type: 'share', sessionId, tabId: tab.id });
    },
    [post],
  );

  return { state, error, asking, post, respond, stop, share };
}

/** The Browser grant of the shown chat, kept current by the events of its stream. */
export function useBrowserGrant(client: TillrClient, sessionId: string | null, event: SessionBrowserStatus | undefined) {
  const [grant, setGrant] = useState<{ sessionId: string; status?: SessionBrowserStatus; error?: string } | null>(null);
  const events = useRef(0);
  const active = useRef(sessionId);
  active.current = sessionId;

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const before = events.current;
    client.getSessionBrowser(sessionId).then(
      (status) => {
        // An event that arrived meanwhile is newer.
        if (!cancelled && events.current === before) setGrant({ sessionId, status });
      },
      (err) => {
        if (!cancelled) setGrant({ sessionId, error: failureOf(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, sessionId]);

  useEffect(() => {
    if (!sessionId || !event) return;
    events.current++;
    setGrant({ sessionId, status: event });
  }, [sessionId, event]);

  const set = useCallback(
    async (enabled: boolean) => {
      if (!sessionId) return;
      try {
        const status = await client.setSessionBrowser(sessionId, enabled);
        // Another chat may be shown by now.
        if (active.current === sessionId) setGrant({ sessionId, status });
      } catch (err) {
        if (active.current === sessionId) setGrant((current) => ({ sessionId, status: current?.status, error: failureOf(err) }));
      }
    },
    [client, sessionId],
  );

  const shown = grant?.sessionId === sessionId ? grant : null;
  return { status: shown?.status, error: shown?.error, set };
}
