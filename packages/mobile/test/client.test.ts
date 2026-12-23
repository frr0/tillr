import { describe, it, expect, vi } from 'vitest';
import { TillrClient, isAllowedTailscaleHost } from '../src/api/client';

describe('isAllowedTailscaleHost', () => {
  it('allows localhost, Tailscale 100.64.0.0/10, and *.ts.net hosts and blocks authority injection', () => {
    expect(isAllowedTailscaleHost('127.0.0.1')).toBe(true);
    expect(isAllowedTailscaleHost('localhost')).toBe(true);
    expect(isAllowedTailscaleHost('::1')).toBe(true);
    expect(isAllowedTailscaleHost('[::1]')).toBe(true);
    expect(isAllowedTailscaleHost('100.64.0.1')).toBe(true);
    expect(isAllowedTailscaleHost('100.127.255.254')).toBe(true);
    expect(isAllowedTailscaleHost('my-pc.tail1234.ts.net')).toBe(true);
    expect(isAllowedTailscaleHost('example.com')).toBe(false);
    expect(isAllowedTailscaleHost('8.8.8.8')).toBe(false);
    expect(isAllowedTailscaleHost('evil.com#.ts.net')).toBe(false);
    expect(isAllowedTailscaleHost('100.64.0.1@evil.com?.ts.net')).toBe(false);
  });
});

describe('TillrClient', () => {
  it('sends Bearer authorization header and parses JSON responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, version: '0.1.0', projectsRoot: '/home/francesco/Progetti' }),
    });

    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://100.64.0.12:7890/api/health',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tok-xyz' }),
      }),
    );
  });

  it('lists checkpoints and posts a rewind request to the session endpoints', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ checkpoints: [{ seq: 4, createdAt: '2026-12-01' }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ restoredFiles: ['src/a.ts'], conversationRewound: true, prompt: 'fix it', safetyRef: 'safety' }) });
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    await client.listCheckpoints('session / one');
    await client.rewindSession('session / one', 4);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://100.64.0.12:7890/api/sessions/session%20%2F%20one/checkpoints',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer tok-xyz' }) }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://100.64.0.12:7890/api/sessions/session%20%2F%20one/rewind',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ seq: 4 }) }),
    );
  });

  it('calls the verification and supervisor endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    const checks = [{ command: 'npm test', enabled: true }];
    await client.getProjectVerify('/p/a b');
    await client.putProjectVerify('/p/a b', { checks, defaultEnabled: true });
    await client.getSupervisor('s / 1');
    await client.patchSupervisor('s / 1', { enabled: true });
    await client.runSupervisor('s / 1');
    await client.cancelSupervisor('s / 1');
    const base = 'http://100.64.0.12:7890';
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method])).toEqual([
      [`${base}/api/projects/verify?path=%2Fp%2Fa%20b`, undefined],
      [`${base}/api/projects/verify?path=%2Fp%2Fa%20b`, 'PUT'],
      [`${base}/api/sessions/s%20%2F%201/supervisor`, undefined],
      [`${base}/api/sessions/s%20%2F%201/supervisor`, 'PATCH'],
      [`${base}/api/sessions/s%20%2F%201/supervisor/run`, 'POST'],
      [`${base}/api/sessions/s%20%2F%201/supervisor/cancel`, 'POST'],
    ]);
    expect(fetchMock.mock.calls[1][1].body).toBe(JSON.stringify({ checks, defaultEnabled: true }));
    expect(fetchMock.mock.calls[3][1].body).toBe(JSON.stringify({ enabled: true }));
  });

  it('calls the native config and billing-mode model endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    await client.getNativeConfig();
    await client.updateNativeConfig({ billingMode: 'local', localModel: null });
    await client.listModels('native', { billingMode: 'local' });
    await client.listModels('claude');
    const base = 'http://100.64.0.12:7890';
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method])).toEqual([
      [`${base}/api/native/config`, undefined],
      [`${base}/api/native/config`, 'PUT'],
      [`${base}/api/models?agent=native&billingMode=local`, undefined],
      [`${base}/api/models?agent=claude`, undefined],
    ]);
    expect(fetchMock.mock.calls[1][1].body).toBe(JSON.stringify({ billingMode: 'local', localModel: null }));
  });

  it('posts an MCP request resolution to the session request endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    await client.resolveMcpRequest('session / one', 'request?1', { decision: 'approve_session' });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://100.64.0.12:7890/api/sessions/session%20%2F%20one/mcp-requests/request%3F1',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision: 'approve_session' }) }),
    );
  });

  it('reconnects WebSocket with updated sinceSeq and deduplicates repeated seq events', async () => {
    const sockets: FakeWs[] = [];
    class FakeWs {
      url: string;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      close() {
        this.closed = true;
      }
    }

    let ticketCounter = 0;
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({ ticket: `tkt-${++ticketCounter}`, expiresInMs: 30_000 }),
    }));

    const receivedSeqs: number[] = [];
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        wsFactory: (url) => new FakeWs(url) as unknown as WebSocket,
        reconnectDelayMs: 5,
      },
    );

    const conn = client.connectStream('sess-1', 0, {
      onEvent: (ev) => receivedSeqs.push(ev.seq),
      onStatus: () => {},
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toContain('sinceSeq=0');
    expect(sockets[0].url).toContain('ticket=tkt-1');
    expect(sockets[0].url).not.toContain('tok-xyz');
    sockets[0].onmessage?.({
      data: JSON.stringify({ seq: 1, timestamp: '2026-12-14T10:00:00Z', event: { type: 'text_delta', text: 'a' } }),
    });
    sockets[0].onclose?.();

    await new Promise((r) => setTimeout(r, 25));
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url).toContain('sinceSeq=1');
    expect(sockets[1].url).toContain('ticket=tkt-2');

    // Duplicate seq=1 should be ignored, seq=2 accepted
    sockets[1].onmessage?.({
      data: JSON.stringify({ seq: 1, timestamp: '2026-12-14T10:00:00Z', event: { type: 'text_delta', text: 'a' } }),
    });
    sockets[1].onmessage?.({
      data: JSON.stringify({ seq: 2, timestamp: '2026-12-14T10:00:01Z', event: { type: 'text_delta', text: 'b' } }),
    });

    expect(receivedSeqs).toEqual([1, 2]);
    conn.close();
  });

  it('stops reconnecting and fires onSessionLost on WebSocket close code 1008', async () => {
    const sockets: { onclose: ((e?: { code?: number }) => void) | null; close: () => void }[] = [];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: 'tkt-1', expiresInMs: 30_000 }),
    });

    const statuses: string[] = [];
    const onSessionLost = vi.fn();
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok-xyz' },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        wsFactory: () => {
          const ws = { onopen: null, onmessage: null, onclose: null, onerror: null, close: vi.fn() };
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        reconnectDelayMs: 5,
      },
    );

    client.connectStream('sess-gone', 0, {
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
      onSessionLost,
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(sockets).toHaveLength(1);
    sockets[0].onclose?.({ code: 1008 });

    await new Promise((r) => setTimeout(r, 25));
    expect(sockets).toHaveLength(1);
    expect(onSessionLost).toHaveBeenCalledTimes(1);
    expect(statuses[statuses.length - 1]).toBe('closed');
  });

  it('gets and sets managed MCP servers and surfaces the daemon validation error', async () => {
    const cfg = { common: { pw: { type: 'stdio' as const, command: 'npx' } } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => cfg })
      .mockResolvedValueOnce({ ok: true, json: async () => cfg })
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Reserved id' }) });
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(await client.getMcpServers()).toEqual(cfg);
    expect(await client.setMcpServers(cfg)).toEqual(cfg);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://100.64.0.12:7890/api/mcp/servers',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify(cfg) }),
    );
    await expect(client.setMcpServers(cfg)).rejects.toThrow('Reserved id');
  });
});
