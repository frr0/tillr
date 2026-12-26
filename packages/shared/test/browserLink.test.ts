import { afterEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_PING_INTERVAL_MS } from '../src/browser.js';
import { TillrClient } from '../src/client.js';

class Socket {
  readyState = 1;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  onerror?: () => void;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(data); }
  close() {}
}

describe('browser client', () => {
  afterEach(() => vi.useRealTimers());

  const make = () => {
    const sockets: Socket[] = [];
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new TillrClient({ host: '127.0.0.1', port: 1, token: 'token' }, {
      reconnectDelayMs: 10,
      wsFactory: (url) => {
        const socket = new Socket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      fetchImpl: (async (url: string, init?: RequestInit) => {
        requests.push({ url, method: init?.method, body: init?.body as string | undefined });
        return new Response(JSON.stringify({ ticket: 't', expiresInMs: 1 }), { status: 200 });
      }) as typeof fetch,
    });
    return { client, sockets, requests };
  };

  it('reads and sets the grant', async () => {
    const { client, requests } = make();
    await client.getSessionBrowser('a/b');
    await client.setSessionBrowser('a/b', true);
    expect(requests[0].url).toContain('/api/sessions/a%2Fb/browser');
    expect(requests[1]).toMatchObject({ method: 'PUT', body: '{"enabled":true}' });
  });

  it('pings, reconnects without taking over again and stops when told to', async () => {
    vi.useFakeTimers();
    const { client, sockets, requests } = make();
    const onFrame = vi.fn();
    const onStop = vi.fn();
    const connection = client.connectBrowserLink({ clientId: 'chrome-0001', takeover: true }, { onFrame, onStop });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests[0].body).toBe('{"purpose":"browser"}');
    const first = sockets[0];
    expect(first.url).toContain('/api/browser/stream?ticket=t&clientId=chrome-0001&takeover=1');
    first.onopen!();
    first.onmessage!({ data: JSON.stringify({ type: 'browser_hello', sessions: [] }) });
    first.onmessage!({ data: JSON.stringify({ type: 'browser_pong' }) });
    expect(onFrame).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BROWSER_PING_INTERVAL_MS);
    expect(first.sent).toEqual(['{"type":"browser_ping"}']);
    first.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(20);
    expect(sockets[1].url).not.toContain('takeover');
    sockets[1].onclose!({ code: 4009 });
    expect(onStop).toHaveBeenLastCalledWith('in_use');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets).toHaveLength(2);
    connection.close();

    for (const [code, reason] of [[4000, 'replaced'], [1008, 'refused']] as const) {
      client.connectBrowserLink({ clientId: 'chrome-0001' }, { onFrame, onStop });
      await vi.advanceTimersByTimeAsync(0);
      sockets.at(-1)!.onclose!({ code });
      expect(onStop).toHaveBeenLastCalledWith(reason);
    }
  });
});
