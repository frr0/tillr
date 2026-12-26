import { vi } from 'vitest';
import type { SequencedEvent, StreamEventPayload } from '@tillr/shared';

export function fakeChrome(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  const session: Record<string, unknown> = {};
  const changed = new Set<(changes: Record<string, unknown>, area: string) => void>();
  const tab = { id: 1, windowId: 7, title: 'Docs', url: 'https://user:pw@example.com/a/b?token=1#frag' };
  const chrome = {
    windows: { getCurrent: vi.fn(async () => ({ id: tab.windowId })) },
    tabs: {
      query: vi.fn(async (_query: unknown) => [{ ...tab }]),
      captureVisibleTab: vi.fn(async () => `data:image/jpeg;base64,${btoa('jpeg')}`),
    },
    scripting: { executeScript: vi.fn(async (_injection: unknown) => [{ result: 'first line\nsecond line' }]) },
    storage: {
      onChanged: {
        addListener: (listener: (changes: Record<string, unknown>, area: string) => void) => void changed.add(listener),
        removeListener: (listener: (changes: Record<string, unknown>, area: string) => void) => void changed.delete(listener),
      },
      session: {
        get: vi.fn(async (_keys: null) => ({ ...session })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(session, items);
          const changes = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }]));
          for (const listener of changed) listener(changes, 'session');
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of [keys].flat()) delete session[k];
        }),
      },
      local: {
        get: vi.fn(async (key: string) => (key in data ? { [key]: data[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(data, items)),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of [keys].flat()) delete data[k];
        }),
      },
      sync: { set: vi.fn(), get: vi.fn() },
    },
    permissions: { contains: vi.fn(async () => false), request: vi.fn(async () => true), remove: vi.fn(async () => true) },
  };
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 600 })));
  return { chrome, data, session, tab };
}

export const seq = (n: number, event: StreamEventPayload): SequencedEvent => ({ seq: n, timestamp: '', event });

export class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {}
  emit(n: number, event: StreamEventPayload) {
    this.onmessage?.({ data: JSON.stringify(seq(n, event)) });
  }
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
}

/** A daemon behind fetch and WebSocket: records requests and hands out sessions and tickets. */
export function fakeDaemon() {
  const requests: { method: string; path: string; body?: any }[] = [];
  const sockets: FakeSocket[] = [];
  const browserSockets: FakeSocket[] = [];
  const state = { sessions: 0, tickets: 0, health: 200, browserTicketStatus: 200, resumeFromSeq: 0, down: false, historyStatus: 200, status: 'idle', history: [] as unknown[],
    projects: [] as { name: string; path: string }[], conversations: [] as unknown[], models: [] as unknown[],
    /** Responses for these paths wait for the promise. */
    hold: {} as Record<string, Promise<void>> };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, body });
    await state.hold[url.pathname];
    if (state.down) throw new TypeError('Failed to fetch');
    if (url.pathname === '/api/health') {
      return reply(state.health === 200 ? { ok: true, generalDir: '/general' } : { error: 'Unauthorized' }, state.health);
    }
    if (url.pathname === '/api/auth/ticket') {
      // Browser tickets are numbered apart, so that stream tickets stay predictable.
      if (body.purpose === 'browser' && state.browserTicketStatus !== 200) return reply({ error: 'No' }, state.browserTicketStatus);
      const ticket = body.purpose === 'browser' ? 'browser' : `t${++state.tickets}`;
      return reply({ ticket, expiresInMs: 1 });
    }
    if (url.pathname === '/api/sessions') {
      return reply({
        sessionId: `s${++state.sessions}`, agent: body.agent, cwd: body.cwd, status: state.status,
        latestSeq: state.resumeFromSeq, resumeFromSeq: state.resumeFromSeq,
      });
    }
    if (url.pathname === '/api/projects') return reply(state.projects);
    if (url.pathname === '/api/conversations') return reply(state.conversations);
    if (url.pathname === '/api/native/config') return reply({ billingMode: 'local' });
    if (url.pathname.endsWith('/events')) return reply({ events: [] });
    if (url.pathname === '/api/models') return reply({ models: state.models });
    if (url.pathname.startsWith('/api/conversations/')) return reply(state.historyStatus === 200 ? state.history : { error: 'No history' }, state.historyStatus);
    return reply({ ok: true });
  }) as unknown as typeof fetch;
  const wsFactory = (url: string) => {
    const socket = new FakeSocket(url);
    // Browser bridge sockets are kept apart from the chat streams.
    (url.includes('/api/browser/') ? browserSockets : sockets).push(socket);
    return socket as unknown as WebSocket;
  };
  return { requests, sockets, browserSockets, state, options: { fetchImpl, wsFactory, reconnectDelayMs: 1 } };
}
