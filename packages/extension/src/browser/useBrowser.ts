import { useCallback, useEffect, useRef, useState } from 'react';
import type { TillrClient } from '@tillr/shared/client';
import { BrowserController, emptyState, type BrowserState, type Choice } from './controller';
import { chromeDriver, type Driver } from './driver';

/**
 * Lets the agent of the shown chat use the browser. It lives in the panel page: closing the panel
 * or switching chat ends the control and drops the grants.
 */
export function useBrowser(client: TillrClient, sessionId: string | null, driver: Driver = chromeDriver) {
  const [state, setState] = useState<BrowserState>(emptyState);
  const controller = useRef<BrowserController | null>(null);
  const agentTabs = useRef(new Map<string, number>());

  useEffect(() => {
    if (!sessionId) return;
    const current = new BrowserController({
      driver,
      daemonHost: client.config.host,
      agentTab: {
        get: () => agentTabs.current.get(sessionId),
        set: (tabId) => void agentTabs.current.set(sessionId, tabId),
      },
      onChange: setState,
    });
    controller.current = current;
    const connection = client.connectBrowser(sessionId, {
      onFrame: (frame) => {
        if (frame.type === 'browser_cancel') return current.cancel(frame.requestId);
        if (frame.type !== 'browser_request') return;
        void current.handle(frame.requestId, frame.request).then((result) => {
          if (result) connection.send(result);
        });
      },
      onDisconnect: () => current.abortAll(),
    });
    // Closing the panel does not run React cleanups.
    const close = () => current.dispose();
    window.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', close);
      connection.close();
      current.dispose();
      controller.current = null;
      setState(emptyState);
    };
  }, [client, driver, sessionId]);

  const respond = useCallback((cardId: number, choice: Choice) => controller.current?.respond(cardId, choice), []);
  const share = useCallback(() => void controller.current?.prepareShare(), []);
  const revoke = useCallback(() => controller.current?.revokeShare(), []);
  const stop = useCallback(() => controller.current?.stop(), []);
  const abort = useCallback(() => controller.current?.abortAll(), []);

  return { state, respond, share, revoke, stop, abort };
}
