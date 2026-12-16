import { describe, it, expect, vi } from 'vitest';
import { ShellGuiClient } from '../src/api/client';
import { applyCtrl } from '../src/components/QuickTerminalSheet';

class FakeWs {
  static last: FakeWs | null = null;
  readyState = 0;
  binaryType = '';
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWs.last = this;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('terminal client', () => {
  it('attaches with a terminal ticket, streams bytes and sends input/resize frames', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: 'tkt', expiresInMs: 30000 }),
    });
    const client = new ShellGuiClient(
      { host: '127.0.0.1', port: 7890, token: 't' },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        wsFactory: (url) => new FakeWs(url) as unknown as WebSocket,
      },
    );
    const data: string[] = [];
    const onReplay = vi.fn();
    const onExit = vi.fn();
    const conn = client.connectTerminal('abc', {
      onData: (b) => data.push(new TextDecoder().decode(b)),
      onReplay,
      onExit,
    });
    conn.resize(100, 30); // before open: remembered and sent on open
    await flush();

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ purpose: 'terminal', sessionId: 'abc' });
    const ws = FakeWs.last!;
    expect(ws.url).toBe('ws://127.0.0.1:7890/api/terminals/abc/stream?ticket=tkt');
    expect(ws.binaryType).toBe('arraybuffer');

    ws.open();
    expect(JSON.parse(ws.sent[0])).toEqual({ type: 'resize', cols: 100, rows: 30 });
    conn.write('ls\r');
    expect(JSON.parse(ws.sent[1])).toEqual({ type: 'input', data: 'ls\r' });

    ws.onmessage?.({ data: JSON.stringify({ type: 'replay' }) });
    ws.onmessage?.({ data: new TextEncoder().encode('hello').buffer });
    ws.onmessage?.({ data: JSON.stringify({ type: 'exit', code: 0 }) });
    expect(onReplay).toHaveBeenCalledTimes(1);
    expect(data).toEqual(['hello']);
    expect(onExit).toHaveBeenCalledWith(0);
    conn.close();
  });

  it('reports a lost terminal when the daemon rejects the socket', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: 'tkt', expiresInMs: 30000 }),
    });
    const client = new ShellGuiClient(
      { host: '127.0.0.1', port: 7890, token: 't' },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        wsFactory: (url) => new FakeWs(url) as unknown as WebSocket,
      },
    );
    const onLost = vi.fn();
    client.connectTerminal('gone', { onData: () => {}, onLost });
    await flush();
    FakeWs.last!.onclose?.({ code: 1008 });
    expect(onLost).toHaveBeenCalled();
  });
});

describe('applyCtrl', () => {
  it('maps letters and punctuation to control codes', () => {
    expect(applyCtrl('c')).toBe('\x03');
    expect(applyCtrl('R')).toBe('\x12');
    expect(applyCtrl('[')).toBe('\x1b');
    expect(applyCtrl('ab')).toBe('ab');
    expect(applyCtrl('1')).toBe('1');
  });
});
