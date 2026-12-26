// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserAction } from '@tillr/shared';
import { startBrowserHost, CHAT_PREFIX, CLIENT_ID_KEY, LINK_ALARM } from '../src/browser/linkHost';
import { PANEL_PORT, type PanelMessage, type PanelState } from '../src/browser/port';
import { ALWAYS_KEY, SitePermissions, TEMPORARY_KEY } from '../src/browser/sites';
import { sitePatterns } from '../src/browser/urlRules';
import { element, fakeBrowser } from './browserFakes';
import { EXTENSION_ID, fakeChrome, fakeDaemon, PANEL_URL, type FakeSocket } from './fakes';

afterEach(() => vi.unstubAllGlobals());

const connection = { host: '100.100.1.2', port: 7890, token: 'super-secret' };
const link = element({ name: 'Docs', href: 'https://example.com/docs' });
const send = element({ tag: 'button', type: 'button', role: 'button', name: 'Send' });
const daemonOrigin = 'http://100.100.1.2/*';
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

interface Previous {
  data: Record<string, unknown>;
  session: Record<string, unknown>;
  granted: Set<string>;
}

/** One run of the service worker; `previous` is what Chrome kept from the run before. */
async function worker(previous?: Previous) {
  const fake = fakeChrome(previous?.data ?? { 'tillr.connection': connection });
  if (previous) {
    Object.assign(fake.session, structuredClone(previous.session));
    for (const origin of previous.granted) fake.granted.add(origin);
  }
  const daemon = fakeDaemon();
  const browser = fakeBrowser({ link, send });
  startBrowserHost({ driver: browser.driver, clientOptions: daemon.options });

  const socket = async (n = 1) => {
    await vi.waitFor(() => expect(daemon.browserSockets).toHaveLength(n));
    const s = daemon.browserSockets[n - 1]!;
    s.onopen?.();
    return s;
  };
  const frame = (s: FakeSocket, value: unknown) => s.onmessage?.({ data: JSON.stringify(value) });
  const sent = (s: FakeSocket, type: string) => s.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === type);
  const request = (s: FakeSocket, requestId: string, action: BrowserAction, sessionId = 's1') =>
    frame(s, { type: 'browser_request', requestId, sessionId, request: action });

  const panel = () => {
    const port = fake.chrome.runtime.connect({ name: PANEL_PORT });
    let state: PanelState | undefined;
    port.onMessage.addListener((m) => (state = (m as { state: PanelState }).state));
    const post = (message: PanelMessage) => port.postMessage(message);
    const card = () =>
      vi.waitFor(() => {
        expect(state?.card).toBeTruthy();
        return state!.card!;
      });
    /** What the panel does on a click that needs Chrome. */
    const allow = async (choice: 'site' | 'always' = 'site') => {
      const { sessionId, card: shown } = await card();
      if (shown.kind === 'action') throw new Error('not a site card');
      await chrome.permissions.request({ origins: sitePatterns(shown.site) });
      post({ type: 'respond', sessionId, cardId: shown.id, choice, site: shown.site });
      return shown;
    };
    return { port, post, card, allow, state: () => state };
  };

  const open = async (s: FakeSocket, p: ReturnType<typeof panel>, choice: 'site' | 'always' = 'site', sessionId = 's1') => {
    const n = sent(s, 'browser_result').length;
    request(s, `open-${sessionId}-${n}`, { action: 'open', url: 'https://example.com/' }, sessionId);
    await p.allow(choice);
    await vi.waitFor(() => expect(sent(s, 'browser_result')).toHaveLength(n + 1));
  };
  const badge = () => fake.chrome.action.setBadgeText.mock.lastCall?.[0].text;

  return { ...fake, daemon, browser, socket, frame, sent, request, panel, open, badge };
}

/** A connected worker with the chats listed in `hello`, and a panel. */
async function connected(previous?: Previous, sessions = ['s1', 's2']) {
  const t = await worker(previous);
  const s = await t.socket();
  t.frame(s, { type: 'browser_hello', sessions });
  return { ...t, s, p: t.panel() };
}

const example = sitePatterns('example.com');

describe('link lifecycle', () => {
  it('connects with a stored random client id, pings by alarm and reports the state', async () => {
    const t = await connected();
    const id = t.data[CLIENT_ID_KEY] as string;
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(t.s.url).toContain(`clientId=${id}`);
    expect(t.s.url).not.toContain('takeover');
    expect(t.daemon.requests.map((r) => r.body)).toContainEqual({ purpose: 'browser' });
    expect(t.chrome.alarms.create).toHaveBeenCalledWith(LINK_ALARM, { periodInMinutes: 1 });
    await vi.waitFor(() => expect(t.p.state()?.status).toBe('connected'));
  });

  it('never opens a second link from the same worker', async () => {
    const t = await connected();
    t.events.startup.emit();
    t.events.installed.emit();
    t.events.alarm.emit({ name: LINK_ALARM });
    await settle();
    expect(t.daemon.browserSockets).toHaveLength(1);
  });

  it('does nothing while unpaired, and follows pairing, changes and unpairing', async () => {
    const t = await worker({ data: {}, session: {}, granted: new Set() });
    const p = t.panel();
    await vi.waitFor(() => expect(p.state()?.status).toBe('unpaired'));
    expect(t.daemon.browserSockets).toHaveLength(0);

    await chrome.storage.local.set({ 'tillr.connection': connection });
    const first = await t.socket(1);
    const id = t.data[CLIENT_ID_KEY];
    await chrome.storage.local.set({ 'tillr.connection': { ...connection, port: 7891 } });
    const second = await t.socket(2);
    expect(second.url).toContain(':7891/');
    expect(t.data[CLIENT_ID_KEY]).toBe(id);
    // The closed link is not listened to.
    t.request(first, 'old', { action: 'read' });
    await settle();
    expect(t.sent(first, 'browser_result')).toEqual([]);

    await chrome.storage.local.remove('tillr.connection');
    await vi.waitFor(() => expect(p.state()?.status).toBe('unpaired'));
    expect(t.chrome.alarms.clear).toHaveBeenCalledWith(LINK_ALARM);
    expect(t.data[CLIENT_ID_KEY]).toBe(id);
  });

  it.each([
    [4009, 'in_use'],
    [4000, 'replaced'],
  ])('stops everything on close %s and retries only on demand', async (closeCode, status) => {
    const t = await connected();
    await t.open(t.s, t.p);
    t.s.onclose?.({ code: closeCode });
    await vi.waitFor(() => expect(t.p.state()).toMatchObject({ status, controlled: [], card: null }));
    expect(t.granted.size).toBe(0);
    t.events.alarm.emit({ name: LINK_ALARM });
    await settle();
    expect(t.daemon.browserSockets).toHaveLength(1);
    t.p.post({ type: 'takeover' });
    expect((await t.socket(2)).url).toContain('takeover=1');
  });

  it('drops cards but keeps grants when the link drops', async () => {
    const t = await connected();
    await t.open(t.s, t.p);
    t.request(t.s, 'r2', { action: 'open', url: 'https://other.test/' });
    await t.p.card();
    t.s.onclose?.({ code: 1006 });
    await vi.waitFor(() => expect(t.p.state()?.card).toBeNull());
    const next = await t.socket(2);
    t.frame(next, { type: 'browser_hello', sessions: ['s1'] });
    expect(t.sent(next, 'browser_control')).toEqual([{ type: 'browser_control', sessionId: 's1', site: 'example.com' }]);
    t.request(next, 'r3', { action: 'read' });
    await vi.waitFor(() => expect(t.sent(next, 'browser_result')).toMatchObject([{ requestId: 'r3', ok: true }]));
  });
});

describe('restart', () => {
  it('restores grants and the agent tab, and checks them again', async () => {
    const first = await connected();
    await first.open(first.s, first.p);
    await vi.waitFor(() => expect(first.session[`${CHAT_PREFIX}s1`]).toMatchObject({ sites: ['example.com'], active: true }));
    const t = await connected(first);
    t.browser.tabs.set(100, { id: 100, url: 'https://example.com/', title: 'x' });
    t.request(t.s, 'r1', { action: 'read' });
    await vi.waitFor(() => expect(t.sent(t.s, 'browser_result')).toMatchObject([{ ok: true }]));
    expect(t.granted.has(example[0]!)).toBe(true);
    t.browser.tabs.set(100, { id: 100, url: 'http://192.168.0.1/', title: 'x' });
    t.request(t.s, 'r2', { action: 'read' });
    await vi.waitFor(() => expect(t.sent(t.s, 'browser_result')[1]).toMatchObject({ code: 'blocked_url' }));
  });

  it('removes temporary access that no live grant backs, never the daemon or always-allowed sites', async () => {
    const granted = new Set([daemonOrigin, ...example, ...sitePatterns('kept.test'), ...sitePatterns('stale.test')]);
    const t = await worker({
      data: { 'tillr.connection': connection, [TEMPORARY_KEY]: ['example.com', 'stale.test'], [ALWAYS_KEY]: ['kept.test'] },
      session: { [`${CHAT_PREFIX}s1`]: { daemon: '100.100.1.2:7890', sites: ['example.com'], active: false } },
      granted,
    });
    await t.socket();
    expect([...t.granted].sort()).toEqual([daemonOrigin, ...example, ...sitePatterns('kept.test')].sort());
    expect(t.data[TEMPORARY_KEY]).toEqual(['example.com']);
  });

  it('records a site before Chrome can be asked for it', async () => {
    const t = await connected();
    t.request(t.s, 'r1', { action: 'open', url: 'https://example.com/' });
    await t.p.card();
    expect(t.data[TEMPORARY_KEY]).toEqual(['example.com']);
    expect(t.chrome.permissions.request).not.toHaveBeenCalled();
  });
});

describe('hello and release', () => {
  it.each([
    ['browser_release', { type: 'browser_release', sessionId: 's1' }],
    ['a hello without the chat', { type: 'browser_hello', sessions: ['s2'] }],
  ])('%s stops the chat and gives its access back', async (_name, frame) => {
    const t = await connected();
    await t.open(t.s, t.p);
    expect(t.badge()).toBe('ON');
    t.frame(t.s, frame);
    await vi.waitFor(() => expect(t.p.state()?.controlled).toEqual([]));
    expect(t.granted.size).toBe(0);
    expect(t.session).not.toHaveProperty(`${CHAT_PREFIX}s1`);
    expect(t.data[TEMPORARY_KEY]).toEqual([]);
    expect(t.badge()).toBe('');
    t.request(t.s, 'again', { action: 'read' });
    await vi.waitFor(() => expect(t.sent(t.s, 'browser_result')[1]).toMatchObject({ code: 'no_tab' }));
  });

  it('keeps the access another chat still uses', async () => {
    const t = await connected();
    await t.open(t.s, t.p, 'site', 's1');
    await t.open(t.s, t.p, 'site', 's2');
    t.frame(t.s, { type: 'browser_release', sessionId: 's1' });
    await settle();
    expect(t.granted.has(example[0]!)).toBe(true);
  });

  it('cancels only the request named', async () => {
    const t = await connected();
    t.request(t.s, 'r1', { action: 'open', url: 'https://example.com/' });
    await t.p.card();
    t.frame(t.s, { type: 'browser_cancel', requestId: 'r1' });
    await vi.waitFor(() => expect(t.p.state()?.card).toBeNull());
    expect(t.sent(t.s, 'browser_result')).toEqual([]);
    expect(t.sent(t.s, 'browser_site_access')).toEqual([
      { type: 'browser_site_access', requestId: 'r1', site: 'example.com' },
      { type: 'browser_site_access', requestId: 'r1', site: null },
    ]);
  });
});

describe('site access', () => {
  it('confirms with Chrome itself before going on', async () => {
    const t = await connected();
    t.request(t.s, 'r1', { action: 'open', url: 'https://example.com/' });
    const { card } = await t.p.card();
    // Claimed, but Chrome holds nothing.
    t.p.post({ type: 'respond', sessionId: 's1', cardId: card.id, choice: 'site', site: 'example.com' });
    await vi.waitFor(() => expect(t.p.state()?.card?.card).toMatchObject({ error: 'Chrome did not grant access.' }));
    expect(t.browser.driver.create).not.toHaveBeenCalled();
    expect(t.badge()).toBe('!');
  });

  it('gives back access granted for a card that is gone', async () => {
    const t = await connected();
    t.request(t.s, 'r1', { action: 'open', url: 'https://example.com/' });
    const { card } = await t.p.card();
    t.p.post({ type: 'asking', sessionId: 's1', cardId: card.id });
    t.frame(t.s, { type: 'browser_cancel', requestId: 'r1' });
    await chrome.permissions.request({ origins: example });
    t.p.post({ type: 'respond', sessionId: 's1', cardId: card.id, choice: 'site', site: 'example.com' });
    await vi.waitFor(() => expect(t.granted.size).toBe(0));
  });

  it('asks nothing for an always-allowed site, but still confirms sensitive actions', async () => {
    const t = await connected();
    await t.open(t.s, t.p, 'always');
    expect(t.data[ALWAYS_KEY]).toEqual(['example.com']);
    expect(t.data[TEMPORARY_KEY]).toEqual([]);
    expect(t.p.state()?.always).toEqual(['example.com']);
    t.request(t.s, 'other', { action: 'open', url: 'https://example.com/' }, 's2');
    await vi.waitFor(() => expect(t.sent(t.s, 'browser_result')).toHaveLength(2));
    t.request(t.s, 'click', { action: 'click', ref: 'send' }, 's2');
    await vi.waitFor(() => expect(t.p.state()?.card?.card).toMatchObject({ kind: 'action', grantable: false }));
    // Releasing the chats leaves the access.
    t.frame(t.s, { type: 'browser_hello', sessions: [] });
    await settle();
    expect(t.granted.has(example[0]!)).toBe(true);
  });

  it('asks again once Chrome no longer holds it', async () => {
    const t = await connected();
    await t.open(t.s, t.p, 'always');
    t.granted.clear();
    t.request(t.s, 'r2', { action: 'read' });
    expect((await t.p.card()).card).toMatchObject({ kind: 'site' });
    expect(t.data[ALWAYS_KEY]).toEqual([]);
  });

  it('removing it revokes at once, also for the chat using it', async () => {
    const t = await connected();
    await t.open(t.s, t.p, 'always');
    t.p.post({ type: 'remove_site', site: 'example.com' });
    await vi.waitFor(() => expect(t.p.state()).toMatchObject({ always: [], controlled: [] }));
    expect(t.granted.size).toBe(0);
    expect(t.sent(t.s, 'browser_control').at(-1)).toMatchObject({ site: null });
  });

  it('removing it keeps the permission of a chat with its own grant', async () => {
    const t = await connected();
    await t.open(t.s, t.p, 'site', 's1');
    await t.open(t.s, t.p, 'always', 's2');
    t.p.post({ type: 'remove_site', site: 'example.com' });
    await vi.waitFor(() => expect(t.p.state()?.controlled).toEqual([{ sessionId: 's1', site: 'example.com' }]));
    expect(t.granted.has(example[0]!)).toBe(true);
    // Recorded again, so that a restart cannot leave it behind.
    await vi.waitFor(() => expect(t.data[TEMPORARY_KEY]).toEqual(['example.com']));
    t.p.post({ type: 'stop', sessionId: 's1' });
    await vi.waitFor(() => expect(t.granted.size).toBe(0));
  });

  it('clears the list and the permissions on unpair', async () => {
    const t = await connected();
    await t.open(t.s, t.p, 'always');
    await chrome.storage.local.remove('tillr.connection');
    await vi.waitFor(() => expect(t.data).not.toHaveProperty(ALWAYS_KEY));
    expect(t.granted.size).toBe(0);
  });

  it('removes a permission whose list entry is still being written on unpair', async () => {
    const fake = fakeChrome();
    const sites = new SitePermissions();
    for (const origin of sitePatterns('example.com')) fake.granted.add(origin);
    sites.allowAlways('example.com');
    await sites.wipe(connection.host);
    expect(fake.granted.size).toBe(0);
    expect(fake.data).not.toHaveProperty(ALWAYS_KEY);
  });
});

describe('confirmations', () => {
  const asked = async () => {
    const t = await connected();
    await t.open(t.s, t.p);
    t.request(t.s, 'click', { action: 'click', ref: 'send' });
    const { card } = await t.p.card();
    const confirm = t.sent(t.s, 'browser_confirm')[0];
    const acted = () => t.browser.commands.filter((c) => c.op === 'click');
    const answer = (choice: 'once' | 'deny') => t.p.post({ type: 'respond', sessionId: 's1', cardId: card.id, choice });
    const result = (decision: string, confirmId = confirm.confirmId) =>
      t.frame(t.s, { type: 'browser_confirm_result', confirmId, decision });
    return { ...t, card, confirm, acted, answer, result };
  };

  it('acts only on the result from the daemon', async () => {
    const t = await asked();
    expect(t.confirm).toMatchObject({ requestId: 'click', confirm: { verb: 'click', site: 'example.com', grantable: false } });
    expect(t.confirm.confirm).not.toHaveProperty('destination');
    t.answer('once');
    await vi.waitFor(() => expect(t.p.state()?.card?.card).toMatchObject({ answered: true }));
    expect(t.sent(t.s, 'browser_confirm_answer')).toEqual([
      { type: 'browser_confirm_answer', confirmId: t.confirm.confirmId, decision: 'once' },
    ]);
    t.result('once', 'someone-else');
    await settle();
    expect(t.acted()).toEqual([]);
    t.result('once');
    await vi.waitFor(() => expect(t.acted()).toHaveLength(1));
  });

  it('takes an answer from the chat, and ignores one that comes late', async () => {
    const t = await asked();
    t.result('deny');
    await vi.waitFor(() => expect(t.p.state()?.card).toBeNull());
    t.result('once');
    t.answer('once');
    await settle();
    expect(t.acted()).toEqual([]);
    expect(t.sent(t.s, 'browser_result')[1]).toMatchObject({ code: 'denied' });
  });

  it('does not wait for the daemon to deny', async () => {
    const t = await asked();
    t.answer('deny');
    await vi.waitFor(() => expect(t.sent(t.s, 'browser_result')[1]).toMatchObject({ code: 'denied' }));
  });

  it('counts a lost link as denied', async () => {
    const t = await asked();
    t.answer('once');
    t.s.onclose?.({ code: 1006 });
    await vi.waitFor(() => expect(t.p.state()?.card).toBeNull());
    t.result('once');
    await settle();
    expect(t.acted()).toEqual([]);
  });
});

describe('panel port', () => {
  it.each([
    ['another extension', { id: 'other', url: PANEL_URL }],
    ['a content script', { id: EXTENSION_ID, url: 'https://example.com/', tab: {} }],
    ['another extension page', { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/other.html` }],
    ['the panel page in a tab', { id: EXTENSION_ID, url: PANEL_URL, tab: {} }],
    ['no sender', {}],
  ])('rejects %s', async (_name, sender) => {
    const t = await connected();
    t.request(t.s, 'r1', { action: 'open', url: 'https://example.com/' });
    const { card } = await t.p.card();
    const port = t.chrome.runtime.connect({ name: PANEL_PORT }, sender);
    let messages = 0;
    port.onMessage.addListener(() => messages++);
    expect(() => port.postMessage({ type: 'respond', sessionId: 's1', cardId: card.id, choice: 'deny' })).toThrow();
    await settle();
    expect(messages).toBe(0);
    expect(t.p.state()?.card).toBeTruthy();
  });

  it('ignores messages of any other shape', async () => {
    const t = await connected();
    t.request(t.s, 'r1', { action: 'open', url: 'https://example.com/' });
    const { card } = await t.p.card();
    for (const message of [
      null,
      'stop',
      { type: 'toString' },
      { type: 'respond', sessionId: 's1', cardId: card.id, choice: 'yes' },
      { type: 'respond', sessionId: 's1', cardId: card.id, choice: 'deny', extra: 1 },
      { type: 'stop', sessionId: 5 },
    ]) {
      t.p.port.postMessage(message);
    }
    await settle();
    expect(t.p.state()?.card?.card.id).toBe(card.id);
    expect(t.sent(t.s, 'browser_stop')).toEqual([]);
  });
});

describe('stop, share and badge', () => {
  it('stops the chat at once and tells the daemon', async () => {
    const t = await connected();
    await t.open(t.s, t.p);
    t.p.post({ type: 'stop', sessionId: 's1' });
    await vi.waitFor(() => expect(t.sent(t.s, 'browser_stop')).toEqual([{ type: 'browser_stop', sessionId: 's1' }]));
    expect(t.granted.size).toBe(0);
    expect(t.p.state()?.controlled).toEqual([]);
    expect(t.badge()).toBe('');
  });

  it('shares the tab the panel names, only while the grant is on', async () => {
    const t = await connected();
    t.p.post({ type: 'share', sessionId: 's1', tabId: 1 });
    await settle();
    expect(t.p.state()?.card).toBeNull();
    t.daemon.state.browser.enabled = true;
    t.p.post({ type: 'share', sessionId: 's1', tabId: 1 });
    expect((await t.p.card()).card).toMatchObject({ kind: 'share', site: 'private.example.net' });
    await t.p.allow();
    await vi.waitFor(() => expect(t.p.state()?.shared).toEqual([{ sessionId: 's1', title: 'Inbox' }]));
  });

  it('does not share while another Chrome has the link', async () => {
    const t = await connected();
    t.daemon.state.browser.enabled = true;
    t.s.onclose?.({ code: 4009 });
    await vi.waitFor(() => expect(t.p.state()?.status).toBe('in_use'));
    t.p.post({ type: 'share', sessionId: 's1', tabId: 1 });
    await settle();
    expect(t.p.state()?.card).toBeNull();
  });

  it('ends control when the tab is closed', async () => {
    const t = await connected();
    await t.open(t.s, t.p);
    t.events.tabRemoved.emit(100);
    await vi.waitFor(() => expect(t.p.state()?.controlled).toEqual([]));
    expect(t.badge()).toBe('');
  });

  it('puts a waiting card before ON', async () => {
    const t = await connected();
    await t.open(t.s, t.p);
    t.request(t.s, 'r2', { action: 'click', ref: 'send' });
    await t.p.card();
    expect(t.badge()).toBe('!');
  });
});
