import { vi } from 'vitest';
import type { SequencedEvent, StreamEventPayload } from '@tillr/shared';

export function fakeEvent<A extends unknown[] = []>() {
  const listeners = new Set<(...args: A) => void>();
  return {
    addListener: (listener: (...args: A) => void) => void listeners.add(listener),
    removeListener: (listener: (...args: A) => void) => void listeners.delete(listener),
    emit: (...args: A) => listeners.forEach((listener) => listener(...args)),
  };
}

export const EXTENSION_ID = 'extension-id';
export const PANEL_URL = `chrome-extension://${EXTENSION_ID}/sidepanel.html`;

type Sender = { id?: string; url?: string; tab?: unknown };

export function fakeChrome(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  const session: Record<string, unknown> = {};
  const changed = new Set<(changes: Record<string, unknown>, area: string) => void>();
  const tab = { id: 1, windowId: 7, title: 'Docs', url: 'https://user:pw@example.com/a/b?token=1#frag' };
  const granted = new Set<string>();
  const onConnect = fakeEvent<[chrome.runtime.Port]>();
  /** Both ends of a port; messages are cloned and delivered at once, as JSON would be. */
  const connect = ({ name }: { name: string }, sender: Sender = { id: EXTENSION_ID, url: PANEL_URL }) => {
    const toWorker = fakeEvent<[unknown]>();
    const toPage = fakeEvent<[unknown]>();
    const pageGone = fakeEvent();
    const workerGone = fakeEvent();
    let open = true;
    const post = (event: typeof toWorker) => (message: unknown) => {
      if (!open) throw new Error('Port disconnected');
      event.emit(JSON.parse(JSON.stringify(message)));
    };
    const close = (other: typeof pageGone) => () => {
      if (!open) return;
      open = false;
      other.emit();
    };
    const page = { name, postMessage: post(toWorker), disconnect: close(workerGone), onMessage: toPage, onDisconnect: pageGone };
    const worker = { name, sender, postMessage: post(toPage), disconnect: close(pageGone), onMessage: toWorker, onDisconnect: workerGone };
    onConnect.emit(worker);
    return page;
  };
  const events = {
    startup: fakeEvent(),
    installed: fakeEvent(),
    alarm: fakeEvent<[{ name: string }]>(),
    tabRemoved: fakeEvent<[number]>(),
  };
  const alarms = new Set<string>();
  const chrome = {
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path}`,
      connect: vi.fn(connect),
      onConnect,
      onStartup: events.startup,
      onInstalled: events.installed,
    },
    alarms: {
      get: vi.fn(async (name: string) => (alarms.has(name) ? { name } : undefined)),
      create: vi.fn((name: string, _info: { periodInMinutes: number }) => void alarms.add(name)),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
      onAlarm: events.alarm,
    },
    action: { setBadgeText: vi.fn(async (_details: { text: string }) => {}) },
    windows: { getCurrent: vi.fn(async () => ({ id: tab.windowId })) },
    tabs: {
      onRemoved: events.tabRemoved,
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
        get: vi.fn(async (_keys: null) => structuredClone(session)),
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
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(data, items);
          const changes = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }]));
          for (const listener of changed) listener(changes, 'local');
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          const gone = [keys].flat().filter((k) => k in data);
          for (const k of gone) delete data[k];
          const changes = Object.fromEntries(gone.map((k) => [k, {}]));
          if (gone.length) for (const listener of changed) listener(changes, 'local');
        }),
      },
      sync: { set: vi.fn(), get: vi.fn() },
    },
    // By default nothing is held until asked for; `granted` is what Chrome would have.
    permissions: {
      contains: vi.fn(async ({ origins }: { origins: string[] }) => origins.every((o) => granted.has(o))),
      request: vi.fn(async ({ origins }: { origins: string[] }) => {
        for (const origin of origins) granted.add(origin);
        return true;
      }),
      remove: vi.fn(async ({ origins }: { origins: string[] }) => {
        for (const origin of origins) granted.delete(origin);
        return true;
      }),
    },
  };
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 600 })));
  return { chrome, data, session, tab, granted, events };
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
  const state = { browser: { available: true, enabled: false, connected: true, approvalsRequired: false } as Record<string, unknown>,
    browserStatus: 200, sessions: 0, tickets: 0, health: 200, browserTicketStatus: 200, resumeFromSeq: 0, down: false, historyStatus: 200, status: 'idle', history: [] as unknown[],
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
    if (url.pathname.endsWith('/browser')) {
      if (state.browserStatus !== 200) return reply({ error: 'Not Found' }, state.browserStatus);
      if (method === 'PUT') state.browser = { ...state.browser, enabled: body.enabled };
      return reply(state.browser);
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
