import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { BrowserConfirm, BrowserPage, SessionBrowserStatus, StreamEventPayload } from '@tillr/shared';
import { BrowserBridge } from '../src/browserBridge.js';
import { parseConfirm } from '../src/browserFrames.js';
import { BrowserGrantStore } from '../src/browserGrants.js';
import { TillrMcpHost } from '../src/tillrMcp/host.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { buildServer } from '../src/server.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';

const page: BrowserPage = { url: 'https://example.com/', title: 'Ex', text: 'hello', offset: 0, totalChars: 5, elements: [] };
const confirm: BrowserConfirm = {
  verb: 'click', site: 'github.com', role: 'button', name: 'Submit', destination: 'https://github.com/x',
  submit: true, grantable: true,
};
const CLIENT = 'chrome-0001';

type Frame = Record<string, any>;

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Frame[] = [];
  closed: number | undefined;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code?: number) { this.closed = code; this.readyState = 3; this.emit('close'); }
  say(frame: Frame) { this.emit('message', Buffer.from(JSON.stringify(frame)), false); }
  of(type: string) { return this.sent.filter((f) => f.type === type); }
  last(type: string) { return this.of(type).at(-1)!; }
  answer() { this.say({ type: 'browser_result', requestId: this.last('browser_request').requestId, ok: true, page }); }
}

class Proc implements AgentProcess {
  killed = false;
  private events = new Set<(ev: StreamEventPayload) => void>();
  private exits: Array<(code: number | null, signal: null, synthetic: boolean) => void> = [];
  sendUserMessage() {}
  cancel() {}
  kill() { this.killed = true; }
  onEvent(cb: (ev: StreamEventPayload) => void) { this.events.add(cb); }
  onExit(cb: (code: number | null, signal: null, synthetic: boolean) => void) { this.exits.push(cb); }
  emit(ev: StreamEventPayload) { for (const cb of this.events) cb(ev); }
  exit() { for (const cb of this.exits) cb(0, null, false); }
}

class Adapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  spawns: SpawnOptions[] = [];
  procs: Proc[] = [];
  buildArgs() { return []; }
  spawn(opts: SpawnOptions): AgentProcess {
    this.spawns.push(opts);
    const proc = new Proc();
    this.procs.push(proc);
    return proc;
  }
}

let dir: string;
let file: string;
let adapter: Adapter;
let bridge: BrowserBridge;
let store: BrowserGrantStore;
let manager: SessionManager;

function makeManager(options: ConstructorParameters<typeof SessionManager>[1] = {}) {
  const made = new SessionManager({ claude: adapter, native: adapter, codex: adapter } as never, {
    projectsRoot: dir, browserStore: store, permissions: { preset: 'bypass' }, ...options,
  });
  made.attachBrowser(bridge);
  return made;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-link-'));
  file = path.join(dir, 'state', 'browser-chats.json');
  adapter = new Adapter();
  bridge = new BrowserBridge();
  store = new BrowserGrantStore(file);
  manager = makeManager();
});
afterEach(async () => {
  manager.shutdownAll();
  bridge.close();
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

const create = async (extra: Partial<Parameters<SessionManager['createSession']>[0]> = {}) =>
  (await manager.createSession({ agent: 'claude', cwd: dir, ...extra })).sessionId;
const granted = () => create({ browserTools: true });
const link = (clientId = CLIENT, takeover = false) => {
  const socket = new FakeSocket();
  bridge.attachLink(socket, clientId, takeover);
  return socket;
};
const back = (id: string, signal?: AbortSignal) => {
  const p = bridge.request(id, { action: 'back' }, signal);
  p.catch(() => {});
  return p;
};
const events = (id: string) => {
  const seen: StreamEventPayload[] = [];
  manager.subscribe(id, 0, (e) => seen.push(e.event));
  return seen;
};
const statuses = (seen: StreamEventPayload[]) =>
  seen.flatMap((e) => (e.type === 'browser_status' ? [e.browser] : []));
const spawned = () => adapter.spawns.at(-1)!;

describe('BrowserGrantStore', () => {
  it('writes a private file, never clears used and evicts the oldest', async () => {
    await store.set('claude', 'a', { enabled: true, used: true });
    await store.set('claude', 'a', { enabled: false, used: false });
    expect(await store.get('claude', 'a')).toEqual({ enabled: false, used: true });
    expect(await store.get('native', 'a')).toBeUndefined();
    expect((await fs.stat(file)).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    for (let i = 0; i < 500; i++) await store.set('claude', `c${i}`, { enabled: true, used: false });
    expect(await store.get('claude', 'a')).toBeUndefined();
    expect(await store.get('claude', 'c499')).toBeDefined();
  });

  it('rejects a file it cannot understand', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const raw of ['{', '{}', '{"chats":[{"key":"claude:a"}]}']) {
      await fs.writeFile(file, raw);
      await expect(store.get('claude', 'a')).rejects.toThrow();
      await expect(store.set('claude', 'a', { enabled: true, used: false })).rejects.toThrow();
    }
  });
});

describe('browser grant', () => {
  it('is off by default, ignored for other engines and refused there', async () => {
    expect(manager.hasBrowserTools(await create())).toBe(false);
    const codex = await manager.createSession({ agent: 'codex', cwd: dir, browserTools: true });
    expect(codex.browser).toMatchObject({ available: false, enabled: false, approvalsRequired: false });
    expect(codex.browser?.unavailableReason).toBeTruthy();
    await expect(manager.setBrowserGrant(codex.sessionId, true)).rejects.toThrow(/approval/);
    const response = await manager.createSession({ agent: 'claude', cwd: dir, browserTools: true });
    expect(response.browser).toMatchObject({ available: true, enabled: true, connected: false, approvalsRequired: true });
  });

  it('restricts while on, gives bypass back if unused and not after use', async () => {
    const id = await create();
    const socket = link();
    await manager.setBrowserGrant(id, true);
    manager.sendMessage(id, 'one');
    expect(spawned().permissionPolicy?.preset).toBe('standard');
    adapter.procs.at(-1)!.emit({ type: 'turn_complete' });
    await manager.setBrowserGrant(id, false);
    expect(adapter.procs.at(-1)!.killed).toBe(true);
    manager.sendMessage(id, 'two');
    expect(spawned().permissionPolicy?.preset).toBe('bypass');
    adapter.procs.at(-1)!.emit({ type: 'turn_complete' });

    await manager.setBrowserGrant(id, true);
    manager.sendMessage(id, 'three');
    const done = back(id);
    socket.answer();
    await done;
    adapter.procs.at(-1)!.emit({ type: 'turn_complete' });
    const status = await manager.setBrowserGrant(id, false);
    expect(status).toMatchObject({ enabled: false, approvalsRequired: true });
    manager.sendMessage(id, 'four');
    expect(spawned().permissionPolicy?.preset).toBe('standard');
    expect(manager.getSessionPermissions(id, 'claude')?.permissionPolicy.preset).toBe('standard');
    expect(manager.getHandoffInfo(id)).toMatchObject({ requireApprovals: true });
    const next = await create({ handoffFromSessionId: id });
    expect(manager.getBrowserStatus(next)).toMatchObject({ enabled: false, approvalsRequired: true });
  });

  it('refuses calls from a process spawned without the restriction', async () => {
    const id = await create();
    link();
    manager.sendMessage(id, 'hi');
    await manager.setBrowserGrant(id, true);
    await expect(back(id)).rejects.toMatchObject({ code: 'no_grant' });
    expect(() => manager.sendMessage(id, 'now')).toThrow(/Wait for the current turn/);
    adapter.procs.at(-1)!.emit({ type: 'turn_complete' });
    manager.sendMessage(id, 'next');
    expect(spawned().permissionPolicy?.preset).toBe('standard');
  });

  it('revokes at once: fails calls, releases the chat and closes the side panel', async () => {
    const id = await granted();
    const panel = new FakeSocket();
    bridge.attach(id, panel);
    const legacy = back(id);
    const socket = link();
    const queued = back(id);
    const revoke = manager.setBrowserGrant(id, false);
    await expect(legacy).rejects.toMatchObject({ code: 'cancelled' });
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    expect(panel.closed).toBe(1008);
    expect(panel.of('browser_cancel')).toHaveLength(1);
    expect(socket.last('browser_release')).toEqual({ type: 'browser_release', sessionId: id });
    await revoke;
    await expect(back(id)).rejects.toMatchObject({ code: 'no_grant' });
  });

  it('turns off on browser_stop', async () => {
    const id = await granted();
    const socket = link();
    const pending = back(id);
    socket.say({ type: 'browser_stop', sessionId: id });
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(manager.hasBrowserTools(id)).toBe(false);
  });

  it('survives a restart for every conversation id, and revoke clears them all', async () => {
    const id = await granted();
    manager.sendMessage(id, 'hi');
    const proc = adapter.procs.at(-1)!;
    proc.emit({ type: 'session_started', conversationId: 'first' });
    proc.emit({ type: 'turn_complete', conversationId: 'second' });
    await vi.waitFor(async () => expect(await store.get('claude', 'second')).toEqual({ enabled: true, used: false }));
    manager.shutdownAll();

    manager = makeManager();
    const resumed = await create({ conversationId: 'second' });
    expect(manager.getBrowserStatus(resumed)).toMatchObject({ enabled: true, approvalsRequired: true });
    const other = await create({ conversationId: 'unknown', browserTools: true });
    expect(manager.hasBrowserTools(other)).toBe(false);
    manager.shutdownAll();

    manager = makeManager();
    const again = await create();
    await manager.setBrowserGrant(again, true);
    manager.sendMessage(again, 'hi');
    adapter.procs.at(-1)!.emit({ type: 'session_started', conversationId: 'third' });
    adapter.procs.at(-1)!.emit({ type: 'turn_complete', conversationId: 'fourth' });
    await manager.setBrowserGrant(again, false);
    expect(await store.get('claude', 'third')).toBeUndefined();
    expect(await store.get('claude', 'fourth')).toBeUndefined();
  });

  it('fails closed when the store cannot be read or written', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'junk');
    const id = await create({ conversationId: 'c' });
    expect(manager.getBrowserStatus(id)).toMatchObject({ enabled: false, approvalsRequired: true });
    await expect(manager.setBrowserGrant(id, true)).rejects.toThrow(/stays off/);
    expect(manager.hasBrowserTools(id)).toBe(false);
    const other = await granted();
    manager.sendMessage(other, 'hi');
    adapter.procs.at(-1)!.emit({ type: 'session_started', conversationId: 'd' });
    await expect(manager.setBrowserGrant(other, false)).rejects.toThrow(/is off/);
    expect(manager.hasBrowserTools(other)).toBe(false);
  });

  it('never lets a slow enable override a later revoke', async () => {
    const id = await create({ conversationId: 'c' });
    const on = manager.setBrowserGrant(id, true);
    const off = manager.setBrowserGrant(id, false);
    await Promise.all([on, off]);
    expect(manager.hasBrowserTools(id)).toBe(false);
    expect(await store.get('claude', 'c')).toBeUndefined();
  });

  it('emits status changes once, keeping only the latest for replay', async () => {
    const id = await create();
    const seen = events(id);
    await manager.setBrowserGrant(id, true);
    await manager.setBrowserGrant(id, true);
    expect(statuses(seen)).toHaveLength(1);
    const socket = link();
    const pending = back(id);
    const requestId = socket.last('browser_request').requestId;
    socket.say({ type: 'browser_control', sessionId: id, site: `a\nb${'x'.repeat(300)}` });
    socket.say({ type: 'browser_site_access', requestId: 'other', site: 'no.example' });
    socket.say({ type: 'browser_site_access', requestId, site: 'new.example' });
    let latest: SessionBrowserStatus = statuses(seen).at(-1)!;
    expect(latest).toMatchObject({ connected: true, waitingForSite: 'new.example' });
    expect(latest.active?.site).toHaveLength(253);
    expect(latest.active?.site?.startsWith('a b')).toBe(true);
    socket.answer();
    await pending;
    latest = statuses(seen).at(-1)!;
    expect(latest.active).toBeUndefined();
    expect(latest.waitingForSite).toBeUndefined();
    expect(statuses(events(id))).toEqual([latest]);
  });
});

describe('browser link', () => {
  it('greets with the granted chats and answers pings', async () => {
    const id = await granted();
    await create();
    const socket = link();
    expect(socket.sent[0]).toEqual({ type: 'browser_hello', sessions: [id] });
    socket.say({ type: 'browser_ping' });
    expect(socket.last('browser_pong')).toBeDefined();
    const pending = back(id);
    expect(socket.last('browser_request')).toMatchObject({ sessionId: id, request: { action: 'back' } });
    socket.say({ type: 'browser_result', requestId: 'nope', ok: true, page });
    socket.emit('message', Buffer.from('{'), false);
    socket.say({ type: 'unknown' });
    socket.say({ type: 'browser_result', requestId: socket.last('browser_request').requestId, ok: 'yes' });
    await expect(pending).rejects.toMatchObject({ code: 'page_error' });
  });

  it('keeps one link: same Chrome replaces, another needs takeover, silence drops it', async () => {
    const first = link();
    const same = link();
    expect(first.closed).toBe(4000);
    expect(link('chrome-0002').closed).toBe(4009);
    expect(same.closed).toBeUndefined();
    expect(link('chrome-0002', true).closed).toBeUndefined();
    expect(same.closed).toBe(4000);
    expect(link('short').closed).toBe(1008);

    vi.useFakeTimers();
    bridge = new BrowserBridge(undefined, 1000);
    manager.attachBrowser(bridge);
    const id = await granted();
    const socket = link();
    const pending = back(id);
    vi.advanceTimersByTime(900);
    socket.say({ type: 'browser_ping' });
    vi.advanceTimersByTime(900);
    expect(socket.closed).toBeUndefined();
    vi.advanceTimersByTime(200);
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(socket.closed).toBeDefined();
    expect(manager.getBrowserStatus(id).active).toBeUndefined();
  });

  it('is preferred over the side panel, which keeps working without it', async () => {
    const id = await granted();
    const panel = new FakeSocket();
    bridge.attach(id, panel);
    const viaPanel = back(id);
    expect(panel.last('browser_request')).not.toHaveProperty('sessionId');
    panel.answer();
    await viaPanel;
    const socket = link();
    const viaLink = back(id);
    socket.answer();
    await viaLink;
    expect(panel.of('browser_request')).toHaveLength(1);
  });

  it('says when Chrome is not connected', async () => {
    await expect(back(await granted())).rejects.toThrow(/Chrome is not connected/);
  });
});

describe('browser lock', () => {
  let a: string;
  let b: string;
  let socket: FakeSocket;
  beforeEach(async () => {
    a = await granted();
    b = await granted();
    socket = link();
  });

  const held = async () => {
    manager.sendMessage(a, 'go');
    const first = back(a);
    socket.answer();
    await first;
    await expect(back(b)).rejects.toMatchObject({ code: 'busy' });
  };
  const free = async () => {
    const chrome = bridge.connected(b) ? socket : (socket = link());
    const next = back(b);
    chrome.answer();
    await expect(next).resolves.toEqual(page);
  };

  it('is released at the end of the turn', async () => {
    await held();
    adapter.procs[0].emit({ type: 'turn_complete' });
    await free();
  });

  it('is released when the agent turns idle without completing', async () => {
    await held();
    adapter.procs[0].emit({ type: 'status_change', status: 'idle' });
    await free();
  });

  it('is released on revoke', async () => {
    await held();
    await manager.setBrowserGrant(a, false);
    await free();
  });

  it('is released on turn cancel', async () => {
    await held();
    manager.cancelTurn(a);
    await free();
  });

  it('is released when the process dies', async () => {
    await held();
    adapter.procs[0].exit();
    await free();
  });

  it('is released when the link drops', async () => {
    await held();
    socket.close();
    await free();
  });

  it('stays held over the link when a side panel of the same chat closes', async () => {
    const id = await granted();
    const other = await granted();
    const socket = link();
    const panel = new FakeSocket();
    bridge.attach(id, panel);
    await manager.sendMessage(id, 'go');
    const call = back(id);
    socket.answer();
    await call;
    panel.close();
    await expect(back(other)).rejects.toMatchObject({ code: 'busy' });
  });

  it('keeps the site notice when a queued call is aborted', async () => {
    const id = await granted();
    const socket = link();
    back(id);
    const abort = new AbortController();
    const queued = back(id, abort.signal);
    socket.say({ type: 'browser_site_access', requestId: socket.last('browser_request').requestId, site: 'a.com' });
    abort.abort();
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    expect(bridge.control(id)?.waitingForSite).toBe('a.com');
  });

  it('is released when the session is removed', async () => {
    await held();
    adapter.procs[0].emit({ type: 'turn_complete' });
    const idle = back(a);
    adapter.procs[0].exit();
    await expect(idle).rejects.toMatchObject({ code: 'cancelled' });
    manager.pruneIdleSessions(Date.now() + 1e9);
    expect(manager.hasBrowserTools(a)).toBe(false);
    b = await granted();
    await free();
  });

  it('waits for the calls still in flight at the end of the turn, then frees itself', async () => {
    manager.sendMessage(a, 'go');
    const slow = back(a);
    adapter.procs[0].emit({ type: 'turn_complete' });
    await expect(back(b)).rejects.toMatchObject({ code: 'busy' });
    socket.answer();
    await slow;
    await free();
  });

  it('is released after a background call, an abort or a timeout', async () => {
    const first = back(a);
    socket.answer();
    await first;
    await free();
    const abort = new AbortController();
    const aborted = back(a, abort.signal);
    abort.abort();
    await expect(aborted).rejects.toMatchObject({ code: 'cancelled' });
    await free();
    vi.useFakeTimers();
    const late = back(a);
    vi.advanceTimersByTime(180_000);
    await expect(late).rejects.toMatchObject({ code: 'timeout' });
    await free();
  });
});

describe('browser confirmations', () => {
  let host: TillrMcpHost;
  let socket: FakeSocket;
  let id: string;
  let seen: StreamEventPayload[];
  let requestId: string;
  let pending: Promise<BrowserPage>;

  beforeEach(async () => {
    host = new TillrMcpHost({ emit: (sid, e) => manager.emitSessionEvent(sid, e) });
    bridge = host.browser;
    manager.attachBrowser(bridge);
    id = await granted();
    seen = events(id);
    socket = link();
    pending = back(id);
    requestId = socket.last('browser_request').requestId;
  });

  const ask = (confirmId: string, extra: Partial<BrowserConfirm> = {}, rid = requestId) =>
    socket.say({ type: 'browser_confirm', confirmId, requestId: rid, confirm: { ...confirm, ...extra } });
  const asked = () => seen.filter((e) => e.type === 'approval_requested').at(-1) as Extract<StreamEventPayload, { type: 'approval_requested' }>;
  const resolved = () => seen.filter((e) => e.type === 'mcp_request_resolved');
  const results = () => socket.of('browser_confirm_result').map((f) => [f.confirmId, f.decision]);
  const reply = (outcome: 'approved' | 'denied', scope?: 'once' | 'session') =>
    host.registry.resolve(id, asked().requestId, { outcome, ...(scope ? { scope } : {}) });

  it('asks in the chat, even under bypass, and maps the answer', async () => {
    ask('one', { name: 'Sub\nmit', text: 'a\nb' });
    expect(asked()).toMatchObject({ action: 'Press "Sub mit" on github.com', tool: 'browser_click', sessionGrantable: true });
    expect(asked().details).toBe('Destination: https://github.com/x\nText: a b\nSubmit: yes');
    expect(asked().requestId).not.toBe('one');
    expect(results()).toEqual([]);
    reply('approved', 'session');
    await vi.waitFor(() => expect(results()).toEqual([['one', 'site']]));
    ask('two', { verb: 'type', grantable: false });
    expect(asked().action).toBe('Type into "Submit" on github.com');
    reply('approved', 'session');
    await vi.waitFor(() => expect(results().at(-1)).toEqual(['two', 'once']));
    ask('three');
    reply('denied');
    await vi.waitFor(() => expect(results().at(-1)).toEqual(['three', 'deny']));
    socket.answer();
    await pending;
  });

  it('takes the first answer from Chrome and reports it once', async () => {
    ask('one', { grantable: false });
    socket.say({ type: 'browser_confirm_answer', confirmId: 'other', decision: 'once' });
    socket.say({ type: 'browser_confirm_answer', confirmId: 'one', decision: 'always' });
    expect(resolved()).toHaveLength(0);
    const chatId = asked().requestId;
    socket.say({ type: 'browser_confirm_answer', confirmId: 'one', decision: 'site' });
    socket.say({ type: 'browser_confirm_answer', confirmId: 'one', decision: 'deny' });
    expect(host.registry.resolve(id, chatId, { outcome: 'denied' })).toBe('unknown');
    await vi.waitFor(() => expect(results()).toEqual([['one', 'once']]));
    expect(resolved()).toMatchObject([{ outcome: 'approved', scope: 'once' }]);
  });

  it('denies what is not for the request in flight, or a second one at a time', async () => {
    ask('stray', {}, 'other');
    ask('one');
    ask('one');
    ask('two');
    socket.say({ type: 'browser_confirm', confirmId: 'bad', requestId, confirm: { ...confirm, extra: 1 } });
    expect(results()).toEqual([['stray', 'deny'], ['two', 'deny'], ['bad', 'deny']]);
    expect(seen.filter((e) => e.type === 'approval_requested')).toHaveLength(1);
  });

  it.each(['revoke', 'cancel', 'disconnect'] as const)('cancels the question on %s', async (how) => {
    ask('one');
    if (how === 'revoke') await manager.setBrowserGrant(id, false);
    else if (how === 'cancel') bridge.cancelSession(id);
    else socket.close();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    await vi.waitFor(() => expect(resolved()).toMatchObject([{ outcome: 'cancelled' }]));
    expect(results()).toEqual(how === 'disconnect' ? [] : [['one', 'deny']]);
  });

  it('rejects a confirmation without a site', () => {
    expect(parseConfirm(confirm)).toMatchObject({ site: 'github.com' });
    expect(parseConfirm({ ...confirm, site: ' \n ' })).toBeNull();
  });

  it('denies an approval that lands after the revoke', async () => {
    ask('one');
    reply('approved', 'once');
    await manager.setBrowserGrant(id, false);
    await vi.waitFor(() => expect(results()).toEqual([['one', 'deny']]));
  });
});

describe('browser routes', () => {
  let app: ReturnType<typeof buildServer>;
  let base: string;
  const headers = { authorization: 'Bearer secret' };

  beforeEach(async () => {
    app = buildServer({
      config: { authToken: 'secret', port: 0, projectsRoot: dir } as never,
      sessionManager: manager,
      browserBridge: bridge,
    });
    base = (await app.listen({ port: 0, host: '127.0.0.1' })).replace('http', 'ws');
  });
  afterEach(() => app.close());

  const put = (id: string, payload: unknown) =>
    app.inject({ method: 'PUT', url: `/api/sessions/${id}/browser`, payload: payload as object, headers });
  const ticket = async (sessionId?: string) => (await app.inject({
    method: 'POST', url: '/api/auth/ticket', headers,
    payload: { purpose: 'browser', ...(sessionId ? { sessionId } : {}) },
  })).json().ticket as string;
  const open = (query: string, extra: Record<string, string> = {}) => new Promise<{ code: number; first?: Frame }>((done) => {
    const ws = new WebSocket(`${base}/api/browser/stream?${query}`, { headers: extra });
    ws.on('message', (raw) => done({ code: 0, first: JSON.parse(raw.toString()) }));
    ws.on('close', (code) => done({ code }));
    ws.on('unexpected-response', (_req, res) => done({ code: res.statusCode! }));
    ws.on('error', () => {});
  });

  it('reads and sets the grant', async () => {
    const id = await create();
    const get = (sid: string) => app.inject({ method: 'GET', url: `/api/sessions/${sid}/browser`, headers });
    expect((await get(id)).json()).toMatchObject({ available: true, enabled: false });
    expect((await get('missing')).statusCode).toBe(404);
    expect((await put('missing', { enabled: true })).statusCode).toBe(404);
    for (const body of [{}, { enabled: 'true' }, { enabled: true, x: 1 }, [true]]) {
      expect((await put(id, body)).statusCode).toBe(400);
    }
    expect((await put(id, { enabled: true })).json()).toMatchObject({ enabled: true, approvalsRequired: true });
    const codex = await create({ agent: 'codex' });
    expect((await put(codex, { enabled: true })).statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${id}/browser` })).statusCode).toBe(401);
  });

  it('opens the link only with a consumed ticket, and revoke voids session tickets', async () => {
    const id = await granted();
    expect((await open(`clientId=${CLIENT}`)).code).toBe(401);
    expect((await open(`clientId=${CLIENT}`, headers)).code).toBe(1008);
    expect((await open(`ticket=${await ticket()}`)).code).toBe(1008);
    const used = await ticket();
    expect((await open(`ticket=${used}&clientId=${CLIENT}`)).first).toEqual({ type: 'browser_hello', sessions: [id] });
    expect((await open(`ticket=${used}&clientId=${CLIENT}`)).code).toBe(401);
    expect((await open(`ticket=${await ticket()}&clientId=chrome-0002`)).code).toBe(4009);
    const old = await ticket(id);
    await put(id, { enabled: false });
    await put(id, { enabled: true });
    expect((await open(`ticket=${old}`)).code).toBe(401);
  });
});
